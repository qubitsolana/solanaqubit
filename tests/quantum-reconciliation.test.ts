import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { startQuantumReconciliation } from "../src/quantum/reconciliation.js";

function gate() {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => { open = resolve; });
  return { promise, open };
}

test("reconciliation lanes run independently, never overlap themselves, and drain when stopped", { timeout: 5_000 }, async (t) => {
  const firstDepositEntered = gate(), releaseFirstDeposit = gate();
  const thirdDepositEntered = gate(), releaseThirdDeposit = gate();
  const secondPayoutEntered = gate(), releaseSecondPayout = gate();
  let depositCalls = 0, payoutCalls = 0;
  let depositInFlight = 0, payoutInFlight = 0;
  let maxDepositInFlight = 0, maxPayoutInFlight = 0;
  const errors: unknown[][] = [];
  const reconciliation = startQuantumReconciliation({
    async observe() {
      const call = ++depositCalls;
      maxDepositInFlight = Math.max(maxDepositInFlight, ++depositInFlight);
      try {
        if (call === 1) {
          firstDepositEntered.open();
          await releaseFirstDeposit.promise;
        }
        if (call === 3) {
          thirdDepositEntered.open();
          await releaseThirdDeposit.promise;
        }
      } finally {
        depositInFlight--;
      }
    },
    async tick() {
      const call = ++payoutCalls;
      maxPayoutInFlight = Math.max(maxPayoutInFlight, ++payoutInFlight);
      try {
        if (call === 2) {
          secondPayoutEntered.open();
          await releaseSecondPayout.promise;
        }
        return call === 1;
      } finally {
        payoutInFlight--;
      }
    },
  }, (...args: unknown[]) => { errors.push(args); }, 1);
  t.after(async () => {
    const drained = reconciliation.stop();
    releaseFirstDeposit.open();
    releaseThirdDeposit.open();
    releaseSecondPayout.open();
    await drained;
  });

  await firstDepositEntered.promise;
  await secondPayoutEntered.promise;
  assert.equal(depositCalls, 1);
  assert.equal(depositInFlight, 1);
  assert.equal(payoutCalls, 2);

  releaseFirstDeposit.open();
  await thirdDepositEntered.promise;
  assert.equal(depositCalls, 3);
  assert.equal(payoutCalls, 2);
  assert.equal(payoutInFlight, 1);
  assert.equal(maxDepositInFlight, 1);
  assert.equal(maxPayoutInFlight, 1);

  let resolvedStops = 0;
  const firstStop = reconciliation.stop().then(() => { resolvedStops++; });
  const secondStop = reconciliation.stop().then(() => { resolvedStops++; });
  await setImmediate();
  assert.equal(resolvedStops, 0);
  releaseThirdDeposit.open();
  await setImmediate();
  assert.equal(depositInFlight, 0);
  assert.equal(payoutInFlight, 1);
  assert.equal(resolvedStops, 0);
  releaseSecondPayout.open();
  await Promise.all([firstStop, secondStop]);
  assert.equal(resolvedStops, 2);
  assert.equal(payoutInFlight, 0);
  await reconciliation.stop();
  assert.deepEqual([depositCalls, payoutCalls], [3, 2]);
  assert.deepEqual(errors, []);
});

test("a failed iteration reports only its lane and both lanes can retry", { timeout: 5_000 }, async (t) => {
  const depositRetried = gate(), payoutRetried = gate(), finish = gate();
  const reports: unknown[][] = [];
  let deposits = 0, payouts = 0;
  const reconciliation = startQuantumReconciliation({
    async observe() {
      if (++deposits === 1) throw new Error("synthetic deposit detail");
      depositRetried.open();
      await finish.promise;
    },
    async tick() {
      if (++payouts === 1) throw new Error("synthetic payout detail");
      payoutRetried.open();
      await finish.promise;
      return false;
    },
  }, (...args: unknown[]) => { reports.push(args); }, 1);
  t.after(async () => {
    const drained = reconciliation.stop();
    finish.open();
    await drained;
  });

  await Promise.all([depositRetried.promise, payoutRetried.promise]);
  assert.equal(reports.length, 2);
  assert.ok(reports.some((entry) => entry.length === 1 && entry[0] === "deposit"));
  assert.ok(reports.some((entry) => entry.length === 1 && entry[0] === "payout"));
  const drained = reconciliation.stop();
  finish.open();
  await drained;
  assert.deepEqual([deposits, payouts], [2, 2]);
});

test("stopping cancels the payout delay while still waiting for an active deposit", { timeout: 5_000 }, async (t) => {
  const depositStarted = gate(), payoutDone = gate(), finishDeposit = gate();
  let depositCalls = 0, payoutCalls = 0;
  const reconciliation = startQuantumReconciliation({
    async observe() {
      depositCalls++;
      depositStarted.open();
      await finishDeposit.promise;
    },
    async tick() {
      payoutCalls++;
      payoutDone.open();
      return false;
    },
  }, () => assert.fail("Unexpected reconciliation error"), 60_000);
  t.after(async () => {
    const drained = reconciliation.stop();
    finishDeposit.open();
    await drained;
  });
  await Promise.all([depositStarted.promise, payoutDone.promise]);
  await setImmediate();
  let stopped = false;
  const drained = reconciliation.stop().then(() => { stopped = true; });
  await setImmediate();
  assert.equal(stopped, false);
  finishDeposit.open();
  await drained;
  assert.deepEqual([depositCalls, payoutCalls], [1, 1]);
});
