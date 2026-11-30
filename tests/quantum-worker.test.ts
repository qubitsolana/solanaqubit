import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair } from "@solana/web3.js";
import { serviceFixture } from "./quantum-service-support.js";
import { RecoveryKey } from "../src/quantum/crypto.js";
import { SOL_ASSET } from "../src/quantum/messages.js";
import { QuantumWorker } from "../src/quantum/worker.js";
import { loadCommand, storeCommand } from "../src/quantum/service.js";
import { quantumMessage } from "../src/quantum/messages.js";

test("a lower RPC epoch cannot refund a live post-recovery payout", async (t) => {
  const f = await serviceFixture();
  t.after(() => f.close());
  const account = await f.enroll(),
    next = RecoveryKey.generate();
  t.after(() => {
    account.key.destroy();
    next.destroy();
  });
  await f.credit(account.policy, "1000");
  const wallet = Keypair.generate().publicKey.toBase58();
  const recovery = await f.service.prepareRecovery({
    policy: account.policy,
    newWallet: wallet,
    publicKey: Buffer.from(next.publicKey).toString("base64"),
  });
  await f.service.completePlan(
    "recover",
    recovery.id,
    Buffer.from(
      account.key.sign(Buffer.from(recovery.message, "base64")),
    ).toString("base64"),
  );
  const challenge = await f.service.challenge(account.policy);
  const session = await f.service.login(
    challenge.id,
    Buffer.from(next.sign(Buffer.from(challenge.message, "base64"))).toString(
      "base64",
    ),
  );
  const intent = await f.service.prepareIntent(session.token, {
    action: "withdraw",
    recipient: wallet,
    asset: SOL_ASSET,
    amountAtoms: "100",
  });
  await f.service.executeIntent(
    session.token,
    intent.id,
    Buffer.from(next.sign(Buffer.from(intent.message, "base64"))).toString(
      "base64",
    ),
  );
  const latest = f.policies.get(account.policy)!;
  f.policies.set(account.policy, { ...latest, epoch: "0" });
  const worker = new QuantumWorker(f.service, {
    publicKey: f.operator.publicKey,
    async sign(message) {
      return f.operator.sign(message);
    },
  });
  await worker.tick();
  assert.deepEqual(await f.service.ledger.balance(account.policy, SOL_ASSET), {
    privateAtoms: "900",
    reservedAtoms: "100",
  });
  assert.equal(
    (
      await f.db.pool.query("SELECT phase FROM payout_jobs WHERE id=$1", [
        intent.id,
      ])
    ).rows[0].phase,
    "reserved",
  );
  assert.equal(
    [...f.receipts.values()].filter((r) => r.direction === 1).length,
    0,
  );
  f.policies.set(account.policy, latest);
  await worker.tick();
  assert.deepEqual(await f.service.ledger.balance(account.policy, SOL_ASSET), {
    privateAtoms: "900",
    reservedAtoms: "0",
  });
  assert.equal(
    [...f.receipts.values()].filter((r) => r.direction === 1).length,
    1,
  );
});

test("an otherwise valid signed payout cannot exceed its ledger reservation", async (t) => {
  const f = await serviceFixture();
  t.after(() => f.close());
  const account = await f.enroll();
  t.after(() => account.key.destroy());
  await f.credit(account.policy, "1000");
  const recipient = Keypair.generate().publicKey.toBase58();
  const intent = await f.service.prepareIntent(account.token, {
    action: "withdraw",
    recipient,
    asset: SOL_ASSET,
    amountAtoms: "100",
  });
  await f.service.executeIntent(
    account.token,
    intent.id,
    Buffer.from(
      account.key.sign(Buffer.from(intent.message, "base64")),
    ).toString("base64"),
  );
  const row = (
    await f.db.pool.query("SELECT command FROM quantum_payouts WHERE id=$1", [
      intent.id,
    ])
  ).rows[0];
  const different = { ...loadCommand(row.command), amount: "200" };
  const signature = account.key.sign(
    quantumMessage(
      f.rail.program.toBase58(),
      f.rail.config.toBase58(),
      f.service.domain,
      different,
    ),
  );
  await f.db.pool.query(
    "UPDATE quantum_payouts SET command=$2,owner_signature=$3 WHERE id=$1",
    [intent.id, storeCommand(different), Buffer.from(signature)],
  );
  let signatures = 0;
  await new QuantumWorker(f.service, {
    publicKey: f.operator.publicKey,
    async sign(message) {
      signatures++;
      return f.operator.sign(message);
    },
  }).tick();
  assert.equal(signatures, 0);
  assert.equal(
    [...f.receipts.values()].filter((r) => r.direction === 1).length,
    0,
  );
  assert.deepEqual(await f.service.ledger.balance(account.policy, SOL_ASSET), {
    privateAtoms: "900",
    reservedAtoms: "100",
  });
});
