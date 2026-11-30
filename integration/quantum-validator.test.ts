import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { setTimeout } from "node:timers/promises";
import {
  Connection,
  Keypair,
  PublicKey,
  Transaction,
  type TransactionInstruction,
} from "@solana/web3.js";
import { QuantumVault, QUANTUM_PROGRAM } from "../src/quantum/vault.js";
import { RecoveryKey, keyFingerprint } from "../src/quantum/crypto.js";
import {
  REGISTER,
  RECOVER,
  WITHDRAW,
  SOL_ASSET,
  quantumMessage,
  type QuantumCommand,
} from "../src/quantum/messages.js";

test(
  "a real validator enforces post-quantum enrollment, recovery and a SOL payout to the replacement wallet",
  { timeout: 300000 },
  async (t) => {
    const connection = new Connection("http://127.0.0.1:18991", "confirmed");
    const genesis = await connection.getGenesisHash();
    assert.notEqual(genesis, "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp");
    assert.notEqual(genesis, "EtWTRABZaYq6iMfeYKouRu166VU2xqa1");
    const program = new PublicKey(QUANTUM_PROGRAM);
    assert.equal(
      (await connection.getAccountInfo(program, "confirmed"))?.executable,
      true,
    );
    const payer = Keypair.generate(),
      oldWallet = Keypair.generate(),
      newWallet = Keypair.generate();
    const operator = RecoveryKey.generate(),
      original = RecoveryKey.generate(),
      recovered = RecoveryKey.generate();
    t.after(() => {
      operator.destroy();
      original.destroy();
      recovered.destroy();
    });

    async function confirm(signature: string, finalized = false) {
      const deadline = Date.now() + 60000;
      while (Date.now() < deadline) {
        const status = (
          await connection.getSignatureStatuses([signature], {
            searchTransactionHistory: true,
          })
        ).value[0];
        if (status?.err)
          throw new Error(
            `Validator rejected transaction: ${JSON.stringify(status.err)}`,
          );
        if (
          status?.confirmationStatus === "finalized" ||
          (!finalized && status?.confirmationStatus === "confirmed")
        )
          return;
        await setTimeout(200);
      }
      throw new Error("Local transaction confirmation timed out");
    }
    await confirm(
      await connection.requestAirdrop(payer.publicKey, 3_000_000_000),
      true,
    );
    let latestSignature = "";
    const submit = async (
      instructions: TransactionInstruction[],
      extra: Keypair[] = [],
    ) => {
      const block = await connection.getLatestBlockhash("confirmed");
      const tx = new Transaction({
        feePayer: payer.publicKey,
        recentBlockhash: block.blockhash,
      }).add(...instructions);
      tx.sign(payer, ...extra);
      latestSignature = await connection.sendRawTransaction(tx.serialize(), {
        skipPreflight: false,
        preflightCommitment: "confirmed",
        maxRetries: 0,
      });
      await confirm(latestSignature);
      return latestSignature;
    };
    const config = PublicKey.findProgramAddressSync(
      [Buffer.from("config"), payer.publicKey.toBuffer()],
      program,
    )[0];
    const vault = new QuantumVault(
      connection,
      program.toBase58(),
      config.toBase58(),
      payer.publicKey.toBase58(),
      submit,
    );
    const operatorRecord = await vault.createKey(operator.publicKey);
    await confirm(latestSignature, true);
    const domain = randomBytes(32);
    await vault.initialize(operatorRecord, domain);
    const ownerRecord = await vault.createKey(original.publicKey);
    await confirm(latestSignature, true);
    assert.deepEqual(Buffer.from((await vault.configuration()).domain), domain);
    const nonce = randomBytes(32),
      policy = vault.policyAddress(nonce).toBase58();
    const expires = () => String(Math.floor(Date.now() / 1000) + 600);
    const sign = (key: RecoveryKey, command: QuantumCommand) =>
      key.sign(
        quantumMessage(QUANTUM_PROGRAM, config.toBase58(), domain, command),
      );
    const registration: QuantumCommand = {
      kind: REGISTER,
      policy,
      epoch: "0",
      nonce,
      asset: SOL_ASSET,
      amount: "0",
      destination: oldWallet.publicKey.toBase58(),
      nextKey: ownerRecord,
      nextKeyHash: keyFingerprint(original.publicKey),
      expiresAt: expires(),
    };
    const registrationProof = await vault.proof(
      ownerRecord,
      registration,
      sign(original, registration),
    );
    await vault.register(registrationProof, new PublicKey(policy));
    await confirm(latestSignature, true);
    assert.equal(
      (await vault.policy(policy)).wallet,
      oldWallet.publicKey.toBase58(),
    );

    const depositNonce = randomBytes(32);
    await submit([
      vault.depositInstruction(policy, SOL_ASSET, "10000000", depositNonce),
    ]);
    const nextRecord = await vault.createKey(recovered.publicKey);
    await confirm(latestSignature, true);
    assert.equal(
      (await vault.receipt(vault.receiptAddress(depositNonce, "in").toBase58()))
        .amount,
      "10000000",
    );
    const stale: QuantumCommand = {
      kind: WITHDRAW,
      policy,
      epoch: "0",
      nonce: randomBytes(32),
      asset: SOL_ASSET,
      amount: "1000000",
      destination: oldWallet.publicKey.toBase58(),
      nextKey: SOL_ASSET,
      nextKeyHash: new Uint8Array(32),
      expiresAt: expires(),
    };
    const staleOwner = await vault.proof(
      ownerRecord,
      stale,
      sign(original, stale),
    );
    const staleOperator = await vault.proof(
      operatorRecord,
      stale,
      sign(operator, stale),
    );
    const recovery: QuantumCommand = {
      kind: RECOVER,
      policy,
      epoch: "0",
      nonce: randomBytes(32),
      asset: SOL_ASSET,
      amount: "0",
      destination: newWallet.publicKey.toBase58(),
      nextKey: nextRecord,
      nextKeyHash: keyFingerprint(recovered.publicKey),
      expiresAt: expires(),
    };
    const recoveryProof = await vault.proof(
      ownerRecord,
      recovery,
      sign(original, recovery),
    );
    await vault.recover(recoveryProof, new PublicKey(policy), nextRecord);
    await confirm(latestSignature, true);
    const restored = await vault.policy(policy);
    assert.equal(restored.epoch, "1");
    assert.equal(restored.wallet, newWallet.publicKey.toBase58());
    assert.equal(restored.keyRecord, nextRecord);
    await assert.rejects(
      submit([vault.withdrawInstruction(stale, staleOwner, staleOperator)]),
    );

    const payout = {
      ...stale,
      epoch: "1",
      nonce: randomBytes(32),
      destination: newWallet.publicKey.toBase58(),
    };
    const ownerProof = await vault.proof(
      nextRecord,
      payout,
      sign(recovered, payout),
    );
    const operatorProof = await vault.proof(
      operatorRecord,
      payout,
      sign(operator, payout),
    );
    await submit([
      vault.withdrawInstruction(payout, ownerProof, operatorProof),
    ]);
    await confirm(latestSignature, true);
    assert.equal(
      (await connection.getAccountInfo(newWallet.publicKey, "finalized"))
        ?.lamports,
      1000000,
    );
    const paid = await vault.receipt(
      vault.receiptAddress(payout.nonce, "out").toBase58(),
    );
    assert.equal(paid.wallet, newWallet.publicKey.toBase58());
    assert.equal(paid.amount, "1000000");
    assert.equal(paid.direction, 1);
  },
);
