import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { Keypair } from "@solana/web3.js";
import { Database } from "../src/database.js";
import { QuantumService, loadCommand } from "../src/quantum/service.js";
import { QuantumWorker } from "../src/quantum/worker.js";
import { RecoveryKey } from "../src/quantum/crypto.js";
import { SOL_ASSET } from "../src/quantum/messages.js";
import { quantumFixture } from "./quantum-fixture.js";

test(
  "real quantum vault and service preserve a private balance through wallet recovery and new-wallet payout",
  { timeout: 180000 },
  async (t) => {
    const f = await quantumFixture();
    const schema = `test_pq_chain_${randomBytes(6).toString("hex")}`;
    const db = new Database(
      "postgresql://zer0_candidate:local-test-only@127.0.0.1:55439/zer0_candidate",
      schema,
      [1, 2, 3, 21],
    );
    await db.migrate();
    t.after(async () => {
      await db.pool.query(`DROP SCHEMA ${schema} CASCADE`);
      await db.close();
      f.user.destroy();
      f.operator.destroy();
    });
    const service = new QuantumService(
      db,
      f.vault,
      f.domain,
      [{ mint: SOL_ASSET, symbol: "SOL", decimals: 9 }],
      "localnet",
    );
    await service.initialize();
    const login = async (key: RecoveryKey, policy: string) => {
      const challenge = await service.challenge(policy);
      return service.login(
        challenge.id,
        Buffer.from(
          key.sign(Buffer.from(challenge.message, "base64")),
        ).toString("base64"),
      );
    };
    const session = await login(f.user, f.policy);
    const recipient = RecoveryKey.generate(),
      recipientWallet = Keypair.generate().publicKey.toBase58();
    t.after(() => recipient.destroy());
    const enrollment = await service.prepareEnrollment({
      wallet: recipientWallet,
      publicKey: Buffer.from(recipient.publicKey).toString("base64"),
    });
    await service.completePlan(
      "enroll",
      enrollment.id,
      Buffer.from(
        recipient.sign(Buffer.from(enrollment.message, "base64")),
      ).toString("base64"),
    );
    const depositNonce = randomBytes(32);
    await f.submit([
      f.vault.depositInstruction(f.policy, SOL_ASSET, "10000000", depositNonce),
    ]);
    await service.observeDeposit(
      f.vault.receiptAddress(depositNonce, "in").toBase58(),
      f.policy,
    );
    const send = await service.prepareIntent(session.token, {
      action: "send",
      recipient: enrollment.policy,
      asset: SOL_ASSET,
      amountAtoms: "2000000",
    });
    await service.executeIntent(
      session.token,
      send.id,
      Buffer.from(f.user.sign(Buffer.from(send.message, "base64"))).toString(
        "base64",
      ),
    );
    const oldWithdrawal = await service.prepareIntent(session.token, {
      action: "withdraw",
      recipient: f.wallet.publicKey.toBase58(),
      asset: SOL_ASSET,
      amountAtoms: "500000",
    });
    const oldSignature = f.user.sign(
      Buffer.from(oldWithdrawal.message, "base64"),
    );
    await service.executeIntent(
      session.token,
      oldWithdrawal.id,
      Buffer.from(oldSignature).toString("base64"),
    );
    const oldCommand = loadCommand(oldWithdrawal.command);
    await f.vault.proof(f.keyRecord, oldCommand, oldSignature);
    await f.vault.proof(
      f.operatorRecord,
      oldCommand,
      f.operator.sign(Buffer.from(oldWithdrawal.message, "base64")),
    );
    const next = RecoveryKey.generate(),
      nextWallet = Keypair.generate().publicKey.toBase58();
    t.after(() => next.destroy());
    const recovery = await service.prepareRecovery({
      policy: f.policy,
      newWallet: nextWallet,
      publicKey: Buffer.from(next.publicKey).toString("base64"),
    });
    await service.completePlan(
      "recover",
      recovery.id,
      Buffer.from(
        f.user.sign(Buffer.from(recovery.message, "base64")),
      ).toString("base64"),
    );
    await assert.rejects(service.account(session.token));
    const worker = new QuantumWorker(service, {
      publicKey: f.operator.publicKey,
      async sign(message) {
        return f.operator.sign(message);
      },
    });
    await worker.tick();
    assert.equal(
      (await service.ledger.operations(f.policy)).find(
        (o) => o.id === oldWithdrawal.id,
      )?.status,
      "refunded",
    );
    const fresh = await login(next, f.policy);
    assert.equal(
      (await service.account(fresh.token)).balances[0]!.availableAtoms,
      "8000000",
    );
    const withdrawal = await service.prepareIntent(fresh.token, {
      action: "withdraw",
      recipient: nextWallet,
      asset: SOL_ASSET,
      amountAtoms: "1000000",
    });
    await service.executeIntent(
      fresh.token,
      withdrawal.id,
      Buffer.from(
        next.sign(Buffer.from(withdrawal.message, "base64")),
      ).toString("base64"),
    );
    await worker.tick();
    const final = await service.account(fresh.token);
    assert.equal(final.balances[0]!.availableAtoms, "7000000");
    assert.equal(final.balances[0]!.reservedAtoms, "0");
    assert.equal(
      (
        await f.connection.getAccountInfo(
          new (await import("@solana/web3.js")).PublicKey(nextWallet),
        )
      )?.lamports,
      1000000,
    );
    assert(
      final.operations.some(
        (o) => o.type === "withdraw" && o.status === "released",
      ),
    );
    assert((await service.ledger.audit()).every((a) => a.balanced));
  },
);
