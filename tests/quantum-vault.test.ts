import { test } from "node:test";
import assert from "node:assert/strict";
import {
  randomBytes,
  createPrivateKey,
  sign as signEd25519,
} from "node:crypto";
import {
  Connection,
  Keypair,
  PublicKey,
  Transaction,
  SystemProgram,
  SYSVAR_CLOCK_PUBKEY,
  TransactionInstruction,
  type AccountInfo,
} from "@solana/web3.js";
import { quantumFixture } from "./quantum-fixture.js";
import { QuantumVault } from "../src/quantum/vault.js";
import { RecoveryKey, keyFingerprint } from "../src/quantum/crypto.js";
import { ml_dsa44 } from "@noble/post-quantum/ml-dsa.js";
import { address } from "@solana/kit";
import {
  WITHDRAW,
  RECOVER,
  SOL_ASSET,
  quantumMessage,
  encodeCommand,
  type QuantumCommand,
} from "../src/quantum/messages.js";
import {
  tokenAddress,
  TOKEN_PROGRAM,
  ASSOCIATED_PROGRAM,
  discriminator,
} from "../src/vault.js";

test("receipt absence requires the requested finalized slot and an uninitialized account", async (t) => {
  const connection = new Connection("http://127.0.0.1:8899");
  let slot: number | null = 119;
  let value: AccountInfo<Buffer> | null = null;
  const read = t.mock.method(connection, "getAccountInfoAndContext", async () => ({
    context: slot === null ? null as unknown as { slot: number } : { slot },
    value,
  }));
  const identity = () => Keypair.generate().publicKey.toBase58();
  const vault = new QuantumVault(connection, identity(), identity(), identity(), async () => {
    throw new Error("Receipt lookup cannot submit a transaction.");
  });
  const nonce = randomBytes(32);
  const address = vault.receiptAddress(nonce, "out");
  await assert.rejects(vault.findReceipt(address.toBase58(), 120), /stale finalized slot/);
  slot = 120;
  assert.equal(await vault.findReceipt(address.toBase58(), 120), null);
  const uninitialized: AccountInfo<Buffer> = {
    data: Buffer.alloc(0), executable: false, lamports: 890_880, owner: SystemProgram.programId,
  };
  value = uninitialized;
  slot = 119;
  await assert.rejects(vault.findReceipt(address.toBase58(), 120), /stale finalized slot/);
  slot = 120;
  assert.equal(await vault.findReceipt(address.toBase58(), 120), null);
  for (const invalid of [
    { ...uninitialized, data: Buffer.alloc(1) },
    { ...uninitialized, owner: TOKEN_PROGRAM },
    { ...uninitialized, executable: true },
  ]) {
    value = invalid;
    await assert.rejects(vault.findReceipt(address.toBase58(), 120), /No finalized quantum vault receipt exists/);
  }
  const receiptData = Buffer.alloc(177);
  discriminator("account", "Receipt").copy(receiptData);
  vault.config.toBuffer().copy(receiptData, 8);
  nonce.copy(receiptData, 72);
  receiptData.writeBigUInt64LE(1n, 168);
  receiptData[176] = 1;
  value = { ...uninitialized, owner: vault.program, data: receiptData };
  assert.equal((await vault.findReceipt(address.toBase58(), 120))?.amount, "1");
  value = { ...value, executable: true };
  await assert.rejects(vault.findReceipt(address.toBase58(), 120), /No finalized quantum vault receipt exists/);
  value = null;
  for (const invalidSlot of [null, NaN, 120.5, Number.MAX_SAFE_INTEGER + 1]) {
    slot = invalidSlot;
    await assert.rejects(vault.findReceipt(address.toBase58(), 120), /stale finalized slot/);
  }
  const reads = read.mock.callCount();
  await assert.rejects(vault.findReceipt(address.toBase58(), -1), /Invalid minimum finalized receipt slot/);
  assert.equal(read.mock.callCount(), reads);
  for (const call of read.mock.calls)
    assert.deepEqual(call.arguments, [address, { commitment: "finalized", minContextSlot: 120 }]);
});

test("the clock reader checks finalized context and the exact Clock sysvar", async (t) => {
  const connection = new Connection("http://127.0.0.1:8899");
  const identity = Keypair.generate().publicKey.toBase58();
  const vault = new QuantumVault(connection, identity, identity, identity, async () => {
    throw new Error("Clock lookup cannot submit a transaction.");
  });
  const data = Buffer.alloc(40);
  const clock = {
    data,
    executable: false,
    lamports: 1,
    owner: new PublicKey("Sysvar1111111111111111111111111111111111111"),
  };
  let slot = 120;
  let value: AccountInfo<Buffer> | null = clock;
  const unixTimestamp = 1_700_000_000;
  data.writeBigUInt64LE(BigInt(slot), 0);
  data.writeBigInt64LE(BigInt(unixTimestamp), 32);
  const read = t.mock.method(connection, "getAccountInfoAndContext", async () => ({
    context: { slot },
    value,
  }));
  assert.deepEqual(await vault.clockWithContext(), { slot, unixTimestamp });
  assert.deepEqual(read.mock.calls[0]?.arguments, [SYSVAR_CLOCK_PUBKEY, "finalized"]);
  slot = 121;
  await assert.rejects(vault.clockWithContext(), /clock/i);
  slot = -1;
  await assert.rejects(vault.clockWithContext(), /clock/i);
  slot = 120;
  for (const invalid of [
    null,
    { ...clock, owner: SystemProgram.programId },
    { ...clock, executable: true },
    { ...clock, data: Buffer.alloc(39) },
  ]) {
    value = invalid;
    await assert.rejects(vault.clockWithContext(), /clock/i);
  }
});

test(
  "ML-DSA vault survives a compromised wallet, invalidates pre-recovery approvals, and pays SOL/SPL to a new wallet",
  { timeout: 180000 },
  async (t) => {
    const f = await quantumFixture();
    const {
      vault,
      user,
      operator,
      operatorRecord,
      keyRecord,
      policy,
      sign,
      expiry,
    } = f;
    const nonce = randomBytes(32);
    f.bank.expireBlockhash();
    const tx = new Transaction({
      feePayer: f.wallet.publicKey,
      recentBlockhash: (await f.bank.getLatestBlockhash()).blockhash,
    }).add(
      vault.depositInstruction(
        policy,
        SOL_ASSET,
        "10000000",
        nonce,
        f.wallet.publicKey,
      ),
    );
    tx.sign(f.wallet);
    await f.bank.sendRawTransaction(tx.serialize());
    const receipt = await vault.receipt(
      vault.receiptAddress(nonce, "in", f.wallet.publicKey).toBase58(),
    );
    assert.equal(receipt.amount, "10000000");
    assert.equal(receipt.policy, policy);
    f.bank.expireBlockhash();
    const duplicateDeposit = new Transaction({
      feePayer: f.wallet.publicKey,
      recentBlockhash: (await f.bank.getLatestBlockhash()).blockhash,
    }).add(
      vault.depositInstruction(
        policy,
        SOL_ASSET,
        "10000000",
        nonce,
        f.wallet.publicKey,
      ),
    );
    duplicateDeposit.sign(f.wallet);
    await assert.rejects(
      f.bank.sendRawTransaction(duplicateDeposit.serialize()),
    );
    const fresh = Keypair.generate();
    const command: QuantumCommand = {
      kind: WITHDRAW,
      policy,
      epoch: "0",
      nonce: randomBytes(32),
      asset: SOL_ASSET,
      amount: "1000000",
      destination: fresh.publicKey.toBase58(),
      nextKey: SOL_ASSET,
      nextKeyHash: new Uint8Array(32),
      expiresAt: expiry(),
    };
    const squatter = Keypair.generate();
    await f.bank.requestAirdrop(squatter.publicKey, 100000000);
    const preemption = { ...command, nonce: randomBytes(32) };
    const rightfulProof = vault.proofAddress(keyRecord, preemption.nonce);
    const squatterProof = PublicKey.findProgramAddressSync(
      [
        Buffer.from("proof"),
        vault.config.toBuffer(),
        new PublicKey(keyRecord).toBuffer(),
        squatter.publicKey.toBuffer(),
        Buffer.from(preemption.nonce),
      ],
      vault.program,
    )[0];
    assert(!rightfulProof.equals(squatterProof));
    const squat = async (proofAddress: PublicKey) => {
      f.bank.expireBlockhash();
      const transaction = new Transaction({
        feePayer: squatter.publicKey,
        recentBlockhash: (await f.bank.getLatestBlockhash()).blockhash,
      }).add(
        new TransactionInstruction({
          programId: vault.program,
          keys: [
            { pubkey: squatter.publicKey, isSigner: true, isWritable: true },
            { pubkey: vault.config, isSigner: false, isWritable: false },
            {
              pubkey: new PublicKey(keyRecord),
              isSigner: false,
              isWritable: false,
            },
            { pubkey: proofAddress, isSigner: false, isWritable: true },
            {
              pubkey: SystemProgram.programId,
              isSigner: false,
              isWritable: false,
            },
          ],
          data: Buffer.concat([
            discriminator("global", "start_proof"),
            encodeCommand({
              ...preemption,
              destination: squatter.publicKey.toBase58(),
            }),
          ]),
        }),
      );
      transaction.sign(squatter);
      return f.bank.sendRawTransaction(transaction.serialize());
    };
    await assert.rejects(
      squat(rightfulProof),
      /ConstraintSeeds|seeds constraint/,
    );
    await squat(squatterProof);
    assert(
      (await vault.proof(keyRecord, preemption, sign(user, preemption))).equals(
        rightfulProof,
      ),
    );
    await assert.rejects(
      vault.proof(
        keyRecord,
        { ...command, nonce: randomBytes(32) },
        randomBytes(2420),
      ),
      /signature|Custom/,
    );
    const forgedCommand = { ...command, nonce: randomBytes(32) };
    const stolenWalletKey = createPrivateKey({
      key: Buffer.concat([
        Buffer.from("302e020100300506032b657004220420", "hex"),
        Buffer.from(f.wallet.secretKey.subarray(0, 32)),
      ]),
      format: "der",
      type: "pkcs8",
    });
    const forgedSignature = Buffer.alloc(2420);
    signEd25519(
      null,
      quantumMessage(
        vault.program.toBase58(),
        vault.config.toBase58(),
        f.domain,
        forgedCommand,
      ),
      stolenWalletKey,
    ).copy(forgedSignature);
    await assert.rejects(
      vault.proof(keyRecord, forgedCommand, forgedSignature),
      /signature|Custom/,
    );
    const crossKey = { ...command, nonce: randomBytes(32) };
    await assert.rejects(
      vault.proof(keyRecord, crossKey, sign(operator, crossKey)),
      /signature|Custom/,
    );
    const wrongContext = { ...command, nonce: randomBytes(32) };
    const testSeed = Buffer.from(user.export().split(":")[1]!, "base64url");
    const testKeys = ml_dsa44.keygen(testSeed);
    const wrongContextSignature = ml_dsa44.sign(
      quantumMessage(
        vault.program.toBase58(),
        vault.config.toBase58(),
        f.domain,
        wrongContext,
      ),
      testKeys.secretKey,
      { context: new TextEncoder().encode("different application") },
    );
    testKeys.secretKey.fill(0);
    testSeed.fill(0);
    await assert.rejects(
      vault.proof(keyRecord, wrongContext, wrongContextSignature),
      /signature|Custom/,
    );
    const malformed = { ...command, nonce: randomBytes(32) };
    const malformedSignature = Buffer.from(sign(user, malformed));
    // FIPS 204 ML-DSA-44 encodes 80 hint indices followed by four endpoints.
    // Repeated indices are non-canonical even if the rest of the signature is valid.
    let first = 0;
    let changed = false;
    for (let row = 0; row < 4; row++) {
      const end = malformedSignature[2416 + row]!;
      if (end - first >= 2) {
        malformedSignature[2336 + first + 1] =
          malformedSignature[2336 + first]!;
        changed = true;
        break;
      }
      first = end;
    }
    assert(changed, "Test signature needs a row with multiple hints");
    await assert.rejects(
      vault.proof(keyRecord, malformed, malformedSignature),
      /signature|Custom/,
    );
    const ownerProof = await vault.proof(
      keyRecord,
      command,
      sign(user, command),
    );
    const opProof = await vault.proof(
      operatorRecord,
      command,
      sign(operator, command),
    );
    await assert.rejects(
      f.submit([vault.withdrawInstruction(command, ownerProof, ownerProof)]),
      /key does not match|WrongKey/,
    );
    const redirected = vault.withdrawInstruction(command, ownerProof, opProof);
    redirected.keys[6]!.pubkey = Keypair.generate().publicKey;
    await assert.rejects(f.submit([redirected]), /does not match|WrongCommand/);
    const sealedWrite = new TransactionInstruction({
      programId: vault.program,
      keys: [
        { pubkey: f.payer.publicKey, isWritable: false, isSigner: true },
        { pubkey: ownerProof, isWritable: true, isSigner: false },
      ],
      data: Buffer.concat([
        discriminator("global", "write_proof"),
        Buffer.from([0, 0, 1, 0, 0, 0, 0]),
      ]),
    });
    await assert.rejects(f.submit([sealedWrite]), /immutable|Sealed/);
    sealedWrite.keys[1]!.pubkey = new PublicKey(keyRecord);
    sealedWrite.data = Buffer.concat([
      discriminator("global", "write_key"),
      Buffer.from([0, 0, 1, 0, 0, 0, 0]),
    ]);
    await assert.rejects(f.submit([sealedWrite]), /immutable|Sealed/);
    const next = RecoveryKey.generate(),
      nextRecord = await vault.createKey(next.publicKey);
    const recovery: QuantumCommand = {
      kind: RECOVER,
      policy,
      epoch: "0",
      nonce: randomBytes(32),
      asset: SOL_ASSET,
      amount: "0",
      destination: fresh.publicKey.toBase58(),
      nextKey: nextRecord,
      nextKeyHash: keyFingerprint(next.publicKey),
      expiresAt: expiry(),
    };
    const replacedKey = {
      ...recovery,
      nonce: randomBytes(32),
      nextKeyHash: randomBytes(32),
    };
    const replacedProof = await vault.proof(
      keyRecord,
      replacedKey,
      sign(user, replacedKey),
    );
    await assert.rejects(
      vault.recover(replacedProof, new PublicKey(policy), nextRecord),
      /key does not match|WrongKey/,
    );
    const recoveryProof = await vault.proof(
      keyRecord,
      recovery,
      sign(user, recovery),
    );
    await vault.recover(recoveryProof, new PublicKey(policy), nextRecord);
    await assert.rejects(
      vault.recover(recoveryProof, new PublicKey(policy), nextRecord),
      /Unverified|already been used/,
    );
    const recovered = await vault.policy(policy);
    assert.equal(recovered.wallet, fresh.publicKey.toBase58());
    assert.equal(recovered.epoch, "1");
    assert.equal(recovered.keyRecord, nextRecord);
    await assert.rejects(
      f.submit([vault.withdrawInstruction(command, ownerProof, opProof)]),
      /predates recovery|StalePolicy|WrongKey/,
    );
    const staleRecovery = {
      ...recovery,
      nonce: randomBytes(32),
      epoch: "1",
      destination: f.wallet.publicKey.toBase58(),
      nextKey: keyRecord,
      nextKeyHash: keyFingerprint(user.publicKey),
    };
    const staleProof = await vault.proof(
      keyRecord,
      staleRecovery,
      sign(user, staleRecovery),
    );
    await assert.rejects(
      vault.recover(staleProof, new PublicKey(policy), keyRecord),
      /key does not match|WrongKey/,
    );
    const payout = { ...command, epoch: "1", nonce: randomBytes(32) };
    const nextProof = await vault.proof(nextRecord, payout, sign(next, payout));
    const nextOp = await vault.proof(
      operatorRecord,
      payout,
      sign(operator, payout),
    );
    const payoutReceiptAddress = vault.receiptAddress(payout.nonce, "out");
    const prefundLamports = await f.connection.getMinimumBalanceForRentExemption(0);
    await f.submit([SystemProgram.transfer({
      fromPubkey: f.payer.publicKey, toPubkey: payoutReceiptAddress, lamports: prefundLamports,
    })]);
    const placeholder = await f.connection.getAccountInfo(payoutReceiptAddress, "finalized");
    assert.ok(placeholder && placeholder.owner.equals(SystemProgram.programId));
    assert.equal(placeholder.data.length, 0);
    assert.equal(placeholder.executable, false);
    assert.equal(placeholder.lamports, prefundLamports);
    assert.equal(await vault.findReceipt(payoutReceiptAddress.toBase58()), null);
    await f.submit([vault.withdrawInstruction(payout, nextProof, nextOp)]);
    const payoutReceipt = await vault.receipt(payoutReceiptAddress.toBase58());
    assert.equal(payoutReceipt.amount, payout.amount);
    assert.equal(payoutReceipt.wallet, fresh.publicKey.toBase58());
    assert.equal(payoutReceipt.direction, 1);
    assert.equal(
      (await f.connection.getAccountInfo(fresh.publicKey))?.lamports,
      1000000,
    );
    await assert.rejects(
      f.submit([vault.withdrawInstruction(payout, nextProof, nextOp)]),
    );

    // Even if a user keeps the same independent key, recovery advances the
    // policy epoch and invalidates already verified withdrawal approvals.
    const oldEpochPayout = { ...payout, nonce: randomBytes(32) };
    const oldEpochOwner = await vault.proof(
      nextRecord,
      oldEpochPayout,
      sign(next, oldEpochPayout),
    );
    const oldEpochOperator = await vault.proof(
      operatorRecord,
      oldEpochPayout,
      sign(operator, oldEpochPayout),
    );
    const sameKeyRecovery = {
      ...recovery,
      epoch: "1",
      nonce: randomBytes(32),
      nextKey: nextRecord,
      nextKeyHash: keyFingerprint(next.publicKey),
    };
    const sameKeyProof = await vault.proof(
      nextRecord,
      sameKeyRecovery,
      sign(next, sameKeyRecovery),
    );
    await vault.recover(sameKeyProof, new PublicKey(policy), nextRecord);
    assert.equal((await vault.policy(policy)).epoch, "2");
    await assert.rejects(
      f.submit([
        vault.withdrawInstruction(
          oldEpochPayout,
          oldEpochOwner,
          oldEpochOperator,
        ),
      ]),
      /StalePolicy/,
    );

    const mint = Keypair.generate();
    const meta = (pubkey: PublicKey, isWritable = false, isSigner = false) => ({
      pubkey,
      isWritable,
      isSigner,
    });
    await f.submit(
      [
        SystemProgram.createAccount({
          fromPubkey: f.payer.publicKey,
          newAccountPubkey: mint.publicKey,
          space: 82,
          lamports: await f.connection.getMinimumBalanceForRentExemption(82),
          programId: TOKEN_PROGRAM,
        }),
        new TransactionInstruction({
          programId: TOKEN_PROGRAM,
          keys: [meta(mint.publicKey, true)],
          data: Buffer.concat([
            Buffer.from([20, 6]),
            f.payer.publicKey.toBuffer(),
            Buffer.from([0]),
          ]),
        }),
      ],
      [mint],
    );
    const ata = (owner: PublicKey) =>
      new TransactionInstruction({
        programId: ASSOCIATED_PROGRAM,
        keys: [
          meta(f.payer.publicKey, true, true),
          meta(tokenAddress(owner, mint.publicKey), true),
          meta(owner),
          meta(mint.publicKey),
          meta(SystemProgram.programId),
          meta(TOKEN_PROGRAM),
        ],
        data: Buffer.from([1]),
      });
    await f.submit([ata(f.payer.publicKey), ata(fresh.publicKey)]);
    const supply = Buffer.alloc(9);
    supply[0] = 7;
    supply.writeBigUInt64LE(2000000n, 1);
    await f.submit([
      new TransactionInstruction({
        programId: TOKEN_PROGRAM,
        keys: [
          meta(mint.publicKey, true),
          meta(tokenAddress(f.payer.publicKey, mint.publicKey), true),
          meta(f.payer.publicKey, false, true),
        ],
        data: supply,
      }),
    ]);
    await f.submit([
      vault.depositInstruction(
        policy,
        mint.publicKey.toBase58(),
        "1000000",
        randomBytes(32),
      ),
    ]);
    const spl = {
      ...payout,
      epoch: "2",
      asset: mint.publicKey.toBase58(),
      amount: "250000",
      nonce: randomBytes(32),
    };
    const sp = await vault.proof(nextRecord, spl, sign(next, spl)),
      so = await vault.proof(operatorRecord, spl, sign(operator, spl));
    await f.submit([vault.withdrawInstruction(spl, sp, so)]);
    assert.equal(
      (
        await f.connection.getTokenAccountBalance(
          tokenAddress(fresh.publicKey, mint.publicKey),
        )
      ).value.amount,
      "250000",
    );
    const expiring = { ...payout, epoch: "2", nonce: randomBytes(32) };
    const expiringOwner = await vault.proof(
      nextRecord,
      expiring,
      sign(next, expiring),
    );
    const expiringOperator = await vault.proof(
      operatorRecord,
      expiring,
      sign(operator, expiring),
    );
    const clock = f.bank.svm.getClock();
    clock.unixTimestamp += 601n;
    f.bank.svm.setClock(clock);
    await assert.rejects(
      f.submit([
        vault.withdrawInstruction(expiring, expiringOwner, expiringOperator),
      ]),
      /Expired|expired/,
    );
    assert(f.bank.computeUnits.every((x) => x <= 1400000n));
    t.diagnostic(
      JSON.stringify({
        maximumComputeUnits: Number(
          f.bank.computeUnits.reduce((a, b) => (a > b ? a : b), 0n),
        ),
        keyPreparationComputeUnits: Number(f.bank.computeUnits[3]),
        signatureVerificationComputeUnits: Number(f.bank.computeUnits[14]),
        successfulTransactions: f.bank.computeUnits.length,
      }),
    );
    user.destroy();
    next.destroy();
    operator.destroy();
  },
);

test("the recovery epoch cannot wrap and a failing recovery leaves its policy unchanged", async () => {
  const f = await quantumFixture();
  const stored = f.bank.svm.getAccount(address(f.policy));
  assert(stored.exists);
  const data = Buffer.from(stored.data);
  data.writeBigUInt64LE(0xffffffffffffffffn, 104);
  // Artificial boundary state: reaching u64::MAX through ordinary recovery
  // would require more operations than the chain can execute.
  f.bank.svm.setAccount({ ...stored, data });
  const command: QuantumCommand = {
    kind: RECOVER,
    policy: f.policy,
    epoch: "18446744073709551615",
    nonce: randomBytes(32),
    asset: SOL_ASSET,
    amount: "0",
    destination: Keypair.generate().publicKey.toBase58(),
    nextKey: f.keyRecord,
    nextKeyHash: keyFingerprint(f.user.publicKey),
    expiresAt: f.expiry(),
  };
  const proof = await f.vault.proof(
    f.keyRecord,
    command,
    f.sign(f.user, command),
  );
  await assert.rejects(
    f.vault.recover(proof, new PublicKey(f.policy), f.keyRecord),
    /Overflow|Integer overflow/,
  );
  const after = await f.vault.policy(f.policy);
  assert.equal(after.epoch, "18446744073709551615");
  assert.equal(after.keyRecord, f.keyRecord);
  assert.equal(after.wallet, f.wallet.publicKey.toBase58());
  f.user.destroy();
  f.operator.destroy();
});
