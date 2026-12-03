import { test } from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { Keypair } from "@solana/web3.js";
import { serviceFixture } from "./quantum-service-support.js";
import { RecoveryKey } from "../src/quantum/crypto.js";
import { SOL_ASSET, WITHDRAW } from "../src/quantum/messages.js";
import { QuantumWorker } from "../src/quantum/worker.js";
import { loadCommand, storeCommand } from "../src/quantum/service.js";
import { quantumMessage } from "../src/quantum/messages.js";

function gate() {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => { open = resolve; });
  return { promise, open };
}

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

test("recovery completes during an operator wait and reconciles the invalidated payout once", async (t) => {
  for (const paid of [false, true]) {
    await t.test(paid ? "matching finalized receipt settles" : "finalized absence refunds", async (subtest) => {
      const f = await serviceFixture();
      subtest.after(() => f.close());
      const account = await f.enroll(), replacement = RecoveryKey.generate();
      subtest.after(() => {
        account.key.destroy();
        replacement.destroy();
      });
      await f.credit(account.policy, "1000");
      const payout = await f.service.prepareIntent(account.token, {
        action: "withdraw", recipient: account.wallet, asset: SOL_ASSET, amountAtoms: "100",
      });
      await f.service.executeIntent(
        account.token, payout.id, Buffer.from(account.key.sign(Buffer.from(payout.message, "base64"))).toString("base64"),
      );
      const command = loadCommand(payout.command);
      const address = f.rail.receiptAddress(command.nonce, "out").toBase58();
      const newWallet = Keypair.generate().publicKey.toBase58();
      const recovery = await f.service.prepareRecovery({
        policy: account.policy, newWallet, publicKey: Buffer.from(replacement.publicKey).toString("base64"),
      });
      const recoverySignature = Buffer.from(account.key.sign(Buffer.from(recovery.message, "base64"))).toString("base64");

      let recoverySlot: number | undefined;
      const receiptReads: (number | undefined)[] = [];
      const findReceipt = f.rail.findReceipt.bind(f.rail);
      subtest.mock.method(f.rail, "findReceipt", async (lookup: string, minContextSlot?: number) => {
        assert.equal(lookup, address);
        receiptReads.push(minContextSlot);
        if (recoverySlot !== undefined) assert.equal(minContextSlot, recoverySlot);
        return findReceipt(lookup, minContextSlot);
      });
      const clock = f.rail.clockWithContext.bind(f.rail);
      let clockReadsAfterRecovery = 0;
      subtest.mock.method(f.rail, "clockWithContext", async () => {
        if (recoverySlot !== undefined) {
          clockReadsAfterRecovery++;
          throw new Error("Clock RPC unavailable after recovery");
        }
        return clock();
      });
      const proofs = subtest.mock.method(f.rail, "proof");
      const submissions = subtest.mock.method(f.rail, "submit");
      const signerEntered = gate(), resumeSigner = gate();
      const competingClaim = gate();
      const lock = f.service.lock.bind(f.service);
      let payoutClaims = 0;
      subtest.mock.method(f.service, "lock", <T>(
        policy: string,
        work: () => Promise<T>,
        scope?: "account" | "payout",
      ) => {
        if (scope === "payout" && ++payoutClaims === 2) competingClaim.open();
        return lock(policy, work, scope);
      });
      let signatures = 0;
      const worker = new QuantumWorker(f.service, {
        publicKey: f.operator.publicKey,
        async sign(message) {
          signatures++;
          signerEntered.open();
          await resumeSigner.promise;
          return f.operator.sign(message);
        },
      });
      const workerTask = worker.tick();
      // The gates establish overlap. This deadline only breaks a deadlock if
      // recovery incorrectly waits for the paused payout worker.
      const deadline = new AbortController();
      const deadlock = delay(10_000, undefined, { signal: deadline.signal, ref: false }).then(() => {
        throw new Error("Recovery did not finish while the payout signer was paused.");
      });
      let recoveryTask: Promise<unknown> | undefined;
      let competingTick: Promise<boolean> | undefined;
      try {
        await Promise.race([signerEntered.promise, deadlock, workerTask.then(() => {
          throw new Error("The payout worker exited before calling the signer.");
        })]);
        competingTick = worker.tick();
        await Promise.race([competingClaim.promise, deadlock, competingTick.then(() => {
          throw new Error("A second worker exited before claiming the pending payout.");
        })]);
        const task = f.service.completePlan("recover", recovery.id, recoverySignature);
        recoveryTask = task;
        const result = await Promise.race([task, deadlock]);
        assert.equal(result.epoch, "1");
        assert.equal(result.wallet, newWallet);
        recoverySlot = (await f.rail.policyWithContext(account.policy)).slot;
        assert.deepEqual(await f.service.ledger.balance(account.policy, SOL_ASSET), { privateAtoms: "900", reservedAtoms: "100" });
        if (paid) f.receipts.set(address, {
          policy: account.policy, asset: SOL_ASSET, amount: "100",
          direction: 1, wallet: account.wallet, nonce: command.nonce,
        });
      } finally {
        deadline.abort();
        resumeSigner.open();
        await Promise.allSettled([workerTask, recoveryTask, competingTick]);
      }
      assert.equal(await workerTask, true);
      assert.equal(await competingTick, true);
      assert.ok(recoverySlot);
      assert.deepEqual(receiptReads, [undefined, recoverySlot]);
      assert.equal(clockReadsAfterRecovery, 0);
      assert.equal(proofs.mock.calls.filter((call) => call.arguments[1].kind === WITHDRAW).length, 0);
      assert.equal(submissions.mock.callCount(), 0);

      const readTerminalState = async () => {
        const { rows: journal } = await f.db.pool.query(
          "SELECT event_type FROM journal WHERE operation_id=$1 ORDER BY sequence", [payout.id],
        );
        const { rows: [job] } = await f.db.pool.query(
          "SELECT phase,reason FROM payout_jobs JOIN operations USING(id) WHERE id=$1", [payout.id],
        );
        return { job, journal, balance: await f.service.ledger.balance(account.policy, SOL_ASSET) };
      };
      const terminal = await readTerminalState();
      assert.deepEqual(terminal, {
        job: {
          phase: paid ? "released" : "refunded",
          reason: paid ? null : "This withdrawal was cancelled by account recovery. Funds remain in your quantum balance.",
        },
        journal: [{ event_type: "reserve" }, { event_type: paid ? "settle" : "refund" }],
        balance: { privateAtoms: paid ? "900" : "1000", reservedAtoms: "0" },
      });
      assert.equal(await worker.tick(), false);
      assert.deepEqual(await readTerminalState(), terminal);
      assert.equal(signatures, 1);
    });
  }
});
