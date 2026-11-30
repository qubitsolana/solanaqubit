import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, createPrivateKey, sign } from "node:crypto";
import { fileURLToPath } from "node:url";
import { address } from "@solana/kit";
import {
  Keypair,
  PublicKey,
  SystemProgram,
  TransactionInstruction,
} from "@solana/web3.js";
import { Database } from "../src/database.js";
import { Ledger } from "../src/ledger.js";
import { SettlementWorker } from "../src/settlement.js";
import {
  VaultClient,
  TOKEN_PROGRAM,
  ASSOCIATED_PROGRAM,
  tokenAddress,
  discriminator,
} from "../src/vault.js";
import { QuantumService } from "../src/quantum/service.js";
import { QuantumWorker } from "../src/quantum/worker.js";
import { RecoveryKey } from "../src/quantum/crypto.js";
import { quantumFixture } from "./quantum-fixture.js";

const DATABASE =
  "postgresql://zer0_candidate:local-test-only@127.0.0.1:55439/zer0_candidate";
const meta = (pubkey: PublicKey, isWritable = false, isSigner = false) => ({
  pubkey,
  isWritable,
  isSigner,
});

test(
  "opt-in rollout conserves synthetic funds across wallet withdrawal, new deposit, restart and recovery without reassigning legacy balances",
  { timeout: 180000 },
  async (t) => {
    const f = await quantumFixture();
    assert.equal(await f.connection.getGenesisHash(), "isolated-litesvm");
    const suffix = randomBytes(6).toString("hex"),
      oldSchema = `test_optin_old_${suffix}`,
      newSchema = `test_pq_optin_${suffix}`;
    let oldDb = new Database(DATABASE, oldSchema),
      newDb = new Database(DATABASE, newSchema, [1, 2, 3]);
    await oldDb.migrate();
    await newDb.migrate();
    const recoveryKey = RecoveryKey.generate();
    t.after(async () => {
      recoveryKey.destroy();
      f.user.destroy();
      f.operator.destroy();
      await oldDb.pool.query(`DROP SCHEMA ${oldSchema} CASCADE`);
      await newDb.pool.query(`DROP SCHEMA ${newSchema} CASCADE`);
      await oldDb.close();
      await newDb.close();
    });

    // This is the existing non-quantum candidate vault as a legacy-side stand-in,
    // not an import of production Private Channels state or customer balances.
    const oldProgram = new PublicKey(
      "B6cPFKXvUfofqHcjGQo3mfpw54RYwpyr2EdQUudKL8Ut",
    );
    f.bank.svm.addProgramFromFile(
      address(oldProgram.toBase58()),
      fileURLToPath(
        new URL("../../target/deploy/zer0_vault.so", import.meta.url),
      ),
    );
    const operator = Keypair.generate();
    await f.bank.requestAirdrop(operator.publicKey, 2_000_000_000);
    const oldConfig = PublicKey.findProgramAddressSync(
      [Buffer.from("config"), f.payer.publicKey.toBuffer()],
      oldProgram,
    )[0];
    await f.submit([
      new TransactionInstruction({
        programId: oldProgram,
        keys: [
          meta(f.payer.publicKey, true, true),
          meta(oldConfig, true),
          meta(SystemProgram.programId),
        ],
        data: Buffer.concat([
          discriminator("global", "initialize"),
          operator.publicKey.toBuffer(),
        ]),
      }),
    ]);
    const mint = Keypair.generate();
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
    const owner = f.wallet.publicKey.toBase58(),
      asset = mint.publicKey.toBase58();
    await f.submit([
      new TransactionInstruction({
        programId: ASSOCIATED_PROGRAM,
        keys: [
          meta(f.payer.publicKey, true, true),
          meta(tokenAddress(f.wallet.publicKey, mint.publicKey), true),
          meta(f.wallet.publicKey),
          meta(mint.publicKey),
          meta(SystemProgram.programId),
          meta(TOKEN_PROGRAM),
        ],
        data: Buffer.from([1]),
      }),
    ]);
    const supply = Buffer.alloc(9);
    supply[0] = 7;
    supply.writeBigUInt64LE(2_000_000n, 1);
    await f.submit([
      new TransactionInstruction({
        programId: TOKEN_PROGRAM,
        keys: [
          meta(mint.publicKey, true),
          meta(tokenAddress(f.wallet.publicKey, mint.publicKey), true),
          meta(f.payer.publicKey, false, true),
        ],
        data: supply,
      }),
    ]);
    const oldAsset = PublicKey.findProgramAddressSync(
      [Buffer.from("asset"), oldConfig.toBuffer(), mint.publicKey.toBuffer()],
      oldProgram,
    )[0];
    await f.submit([
      new TransactionInstruction({
        programId: oldProgram,
        keys: [
          meta(f.payer.publicKey, true, true),
          meta(oldConfig),
          meta(mint.publicKey),
          meta(oldAsset, true),
          meta(tokenAddress(oldConfig, mint.publicKey), true),
          meta(TOKEN_PROGRAM),
          meta(ASSOCIATED_PROGRAM),
          meta(SystemProgram.programId),
        ],
        data: Buffer.concat([
          discriminator("global", "set_asset"),
          Buffer.from([1]),
        ]),
      }),
    ]);
    const legacyVault = new VaultClient(
      f.connection,
      oldProgram.toBase58(),
      oldConfig.toBase58(),
    );
    let legacy = new Ledger(oldDb, f.payer.publicKey.toBase58());
    await legacy.addAsset(asset, "TEST", 6);
    const depositNonce = randomBytes(32);
    await f.submit(
      [legacyVault.depositInstruction(owner, asset, "1000000", depositNonce)],
      [f.wallet],
    );
    const oldReceipt = legacyVault
      .depositAddress(owner, depositNonce)
      .toBase58();
    await legacy.deposit(
      await legacyVault.verifiedDeposit(oldReceipt),
      oldReceipt,
    );
    const privateKey = createPrivateKey({
      format: "der",
      type: "pkcs8",
      key: Buffer.concat([
        Buffer.from("302e020100300506032b657004220420", "hex"),
        Buffer.from(operator.secretKey.subarray(0, 32)),
      ]),
    });
    const signer = {
      publicKey: operator.publicKey.toBase58(),
      async sign(message: Uint8Array) {
        return sign(null, message, privateKey);
      },
    };
    const walletAtoms = async () =>
      BigInt(
        (
          await f.connection.getTokenAccountBalance(
            tokenAddress(f.wallet.publicKey, mint.publicKey),
          )
        ).value.amount,
      );
    const legacyTotal = async () => {
      const b = await legacy.balance(owner, asset);
      return BigInt(b.privateAtoms) + BigInt(b.reservedAtoms);
    };
    const totalSupply = 2_000_000n,
      selected = 400_000n;
    assert.equal((await legacyTotal()) + (await walletAtoms()), totalSupply);

    await legacy.withdraw({
      id: "withdraw:opt-in-selected",
      owner,
      recipient: owner,
      mint: asset,
      amount: selected.toString(),
    });
    await new SettlementWorker(oldDb, legacy, legacyVault, signer).tick();
    assert.equal(await walletAtoms(), 1_400_000n);
    // Restart after the public payout landed, before the ledger saw its receipt.
    await oldDb.close();
    oldDb = new Database(DATABASE, oldSchema);
    await oldDb.migrate();
    legacy = new Ledger(oldDb, f.payer.publicKey.toBase58());
    const restartedWithdrawal = new SettlementWorker(
      oldDb,
      legacy,
      legacyVault,
      signer,
    );
    await restartedWithdrawal.tick();
    await restartedWithdrawal.tick();
    assert.deepEqual(await legacy.balance(owner, asset), {
      privateAtoms: "600000",
      reservedAtoms: "0",
    });
    assert.equal((await legacyTotal()) + (await walletAtoms()), totalSupply);
    assert.equal(
      (
        await oldDb.pool.query(
          "SELECT count(*)::int n FROM journal WHERE event_type='settle'",
        )
      ).rows[0].n,
      1,
    );

    let quantum = new QuantumService(
      newDb,
      f.vault,
      f.domain,
      [{ mint: asset, symbol: "TEST", decimals: 6 }],
      "localnet",
    );
    await quantum.initialize();
    await quantum.sync(f.policy);
    assert.deepEqual(await quantum.ledger.balance(f.policy, asset), {
      privateAtoms: "0",
      reservedAtoms: "0",
    });
    const newNonce = randomBytes(32),
      newReceipt = f.vault
        .receiptAddress(newNonce, "in", f.wallet.publicKey)
        .toBase58();
    const newDeposit = f.vault.depositInstruction(
      f.policy,
      asset,
      selected.toString(),
      newNonce,
      f.wallet.publicKey,
    );
    await f.submit([newDeposit], [f.wallet]);
    assert.equal(await walletAtoms(), 1_000_000n);
    assert.equal(
      (await legacyTotal()) + (await walletAtoms()) + selected,
      totalSupply,
      "unobserved deposit remains in the new vault, not in either spendable ledger",
    );
    // Restart after custody changed, before any private credit was created.
    await newDb.close();
    newDb = new Database(DATABASE, newSchema, [1, 2, 3]);
    await newDb.migrate();
    quantum = new QuantumService(
      newDb,
      f.vault,
      f.domain,
      [{ mint: asset, symbol: "TEST", decimals: 6 }],
      "localnet",
    );
    await quantum.initialize();
    await quantum.observeDeposit(newReceipt, f.policy);
    await quantum.observeDeposit(newReceipt, f.policy);
    const quantumWorker = new QuantumWorker(quantum, {
      publicKey: f.operator.publicKey,
      async sign(message) {
        return f.operator.sign(message);
      },
    });
    await quantumWorker.observe();
    assert.equal(
      (await quantum.ledger.balance(f.policy, asset)).privateAtoms,
      "400000",
    );
    assert.equal(
      (await legacyTotal()) +
        (await walletAtoms()) +
        BigInt((await quantum.ledger.balance(f.policy, asset)).privateAtoms),
      totalSupply,
    );
    assert.equal(
      (
        await newDb.pool.query(
          "SELECT count(*)::int n FROM operations WHERE kind='deposit'",
        )
      ).rows[0].n,
      1,
    );
    await assert.rejects(
      f.submit([newDeposit], [f.wallet]),
      "the same receipt cannot deposit a second time",
    );
    assert.equal(await walletAtoms(), 1_000_000n);
    assert.equal(
      (
        await oldDb.pool.query(
          "SELECT count(*)::int n FROM balances WHERE owner=$1",
          [f.policy],
        )
      ).rows[0].n,
      0,
    );
    assert.equal(
      (
        await newDb.pool.query(
          "SELECT count(*)::int n FROM balances WHERE owner=$1",
          [owner],
        )
      ).rows[0].n,
      0,
    );

    const freshWallet = Keypair.generate().publicKey.toBase58();
    const recovery = await quantum.prepareRecovery({
      policy: f.policy,
      newWallet: freshWallet,
      publicKey: Buffer.from(recoveryKey.publicKey).toString("base64"),
    });
    await quantum.completePlan(
      "recover",
      recovery.id,
      Buffer.from(
        f.user.sign(Buffer.from(recovery.message, "base64")),
      ).toString("base64"),
    );
    const challenge = await quantum.challenge(f.policy),
      session = await quantum.login(
        challenge.id,
        Buffer.from(
          recoveryKey.sign(Buffer.from(challenge.message, "base64")),
        ).toString("base64"),
      );
    const recovered = await quantum.account(session.token);
    assert.equal(recovered.wallet, freshWallet);
    assert.equal(recovered.policy, f.policy);
    assert.equal(recovered.balances[0]!.availableAtoms, "400000");
    assert.equal(
      (await legacyTotal()) +
        (await walletAtoms()) +
        BigInt(recovered.balances[0]!.availableAtoms),
      totalSupply,
    );
    assert.equal(
      (
        await f.connection.getTokenAccountBalance(
          tokenAddress(oldConfig, mint.publicKey),
        )
      ).value.amount,
      "600000",
    );
    assert.equal(
      (
        await f.connection.getTokenAccountBalance(
          tokenAddress(f.vault.config, mint.publicKey),
        )
      ).value.amount,
      "400000",
    );
    assert((await legacy.audit()).every((a) => a.balanced));
    assert((await quantum.ledger.audit()).every((a) => a.balanced));
  },
);
