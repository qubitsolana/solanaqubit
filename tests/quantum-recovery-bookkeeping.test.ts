import assert from "node:assert/strict";
import { test } from "node:test";
import { Keypair } from "@solana/web3.js";
import { RecoveryKey } from "../src/quantum/crypto.js";
import { destinationRecoveryMessage } from "../src/quantum/messages.js";
import { QuantumService } from "../src/quantum/service.js";
import { QuantumSponsorBudget } from "../src/quantum/sponsor.js";
import { serviceFixture } from "./quantum-service-support.js";
import { signed } from "./support.js";

const signQuantum = (key: RecoveryKey, message: string) =>
  Buffer.from(key.sign(Buffer.from(message, "base64"))).toString("base64");

test("replacement-key sign-in finishes exact finalized recovery bookkeeping after interruption", async (t) => {
  for (const phase of ["after finalization", "during bookkeeping", "legacy partial completion"] as const) {
    await t.test(phase, async (subtest) => {
      const f = await serviceFixture([1, 2, 3, 4, 21]);
      subtest.after(() => f.close());
      const first = await f.enroll();
      const later = await f.enroll();
      const replacement = RecoveryKey.generate();
      const laterReplacement = RecoveryKey.generate();
      subtest.after(() => {
        for (const key of [first.key, later.key, replacement, laterReplacement]) key.destroy();
      });
      const budget = () => new QuantumSponsorBudget(
        f.db, 1n, { enroll: 10n, recover: 10n }, async () => 2n, 1n,
      );
      const createService = (sponsor: QuantumSponsorBudget) =>
        new QuantumService(f.db, f.rail, f.service.domain, f.service.assets, "localnet", sponsor);
      const activeSponsor = budget();
      const service = createService(activeSponsor);
      const wallet = Keypair.generate();
      const input = {
        policy: first.policy,
        newWallet: wallet.publicKey.toBase58(),
        publicKey: Buffer.from(replacement.publicKey).toString("base64"),
        requireDestinationProof: true,
      };
      const plan = await service.prepareRecovery(input);
      const differentPlan = await service.prepareRecovery(input);
      const laterPlan = await service.prepareRecovery({
        policy: later.policy,
        newWallet: Keypair.generate().publicKey.toBase58(),
        publicKey: Buffer.from(laterReplacement.publicKey).toString("base64"),
      });
      const approval = signQuantum(first.key, plan.message);
      const destinationSignature = signed(wallet, new TextDecoder().decode(
        destinationRecoveryMessage(plan.id, Buffer.from(plan.message, "base64"), input.newWallet),
      ));
      const laterApproval = signQuantum(later.key, laterPlan.message);
      const interrupted = new Error("Synthetic interruption in recovery");
      const recover = subtest.mock.method(f.rail, "recover");
      if (phase === "during bookkeeping") {
        subtest.mock.method(activeSponsor, "complete", async () => { throw interrupted; });
      } else {
        const read = f.rail.policyWithContext.bind(f.rail);
        let fail = true;
        subtest.mock.method(f.rail, "policyWithContext", async (policy: string) => {
          const observation = await read(policy);
          if (fail && observation.policy.keyRecord === plan.keyRecord) {
            fail = false;
            throw interrupted;
          }
          return observation;
        });
      }

      await assert.rejects(service.completePlan("recover", plan.id, approval, destinationSignature), interrupted);
      assert.equal(recover.mock.callCount(), 1);
      const load = async (id: string) => (await f.db.pool.query(
        `SELECT p.completed_at AS plan_completed_at,p.allocation_secret=decode(repeat('00',64),'hex') AS erased,
                s.completed_at AS sponsor_completed_at
           FROM quantum_plans p LEFT JOIN quantum_sponsor_plans s ON s.plan_id=p.id WHERE p.id=$1`,
        [id],
      )).rows[0];
      const incomplete = { plan_completed_at: null, erased: false, sponsor_completed_at: null };
      const before = await load(plan.id);
      assert.equal(before.sponsor_completed_at, null);
      if (phase === "legacy partial completion")
        await f.db.pool.query(
          "UPDATE quantum_plans SET completed_at=now(),allocation_secret=$2 WHERE id=$1",
          [plan.id, Buffer.alloc(64)],
        );
      if (phase === "during bookkeeping") {
        const challenge = await service.challenge(first.policy);
        const access = await service.login(challenge.id, signQuantum(replacement, challenge.message));
        assert.equal((await service.account(access.token)).epoch, "1");
        assert.deepEqual(await load(plan.id), incomplete);
      }

      const restarted = createService(budget());
      await assert.rejects(restarted.completePlan("recover", laterPlan.id, laterApproval), { code: "sponsor_reserve" });
      const challenge = await restarted.challenge(first.policy);
      await assert.rejects(restarted.login(challenge.id, signQuantum(first.key, challenge.message)), { code: "invalid_signature" });
      assert.equal((await load(plan.id)).sponsor_completed_at, null);
      const access = await restarted.login(challenge.id, signQuantum(replacement, challenge.message));
      assert.equal(access.wallet, input.newWallet);
      assert.equal(access.epoch, "1");
      const completed = await load(plan.id);
      assert.ok(completed.plan_completed_at);
      assert.equal(completed.erased, true);
      assert.ok(completed.sponsor_completed_at);
      assert.deepEqual(before, incomplete);
      assert.deepEqual(await load(differentPlan.id), incomplete);
      assert.equal(recover.mock.callCount(), 1);

      assert.deepEqual(await restarted.completePlan("recover", plan.id, approval, destinationSignature), {
        policy: first.policy, wallet: input.newWallet, epoch: "1",
      });
      assert.deepEqual(await load(plan.id), completed);
      assert.equal(recover.mock.callCount(), 1);
      await restarted.completePlan("recover", laterPlan.id, laterApproval);
      assert.equal(recover.mock.callCount(), 2);
    });
  }
});
