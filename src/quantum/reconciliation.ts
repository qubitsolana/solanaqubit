import { setTimeout as delay } from "node:timers/promises";

type Lane = "deposit" | "payout";

export function startQuantumReconciliation(
  worker: { observe(): Promise<void>; tick(): Promise<boolean> },
  onError: (lane: Lane) => void,
  intervalMs = 1500,
): { stop(): Promise<void> } {
  const controller = new AbortController();
  const { signal } = controller;
  async function run(lane: Lane, work: () => Promise<unknown>): Promise<void> {
    while (!signal.aborted) {
      try {
        await work();
      } catch {
        if (!signal.aborted) onError(lane);
      }
      if (signal.aborted) break;
      await delay(intervalMs, undefined, { signal }).catch((error: unknown) => {
        if (!signal.aborted) throw error;
      });
    }
  }
  const drained = Promise.all([
    run("deposit", () => worker.observe()),
    run("payout", () => worker.tick()),
  ]).then(() => undefined);
  return {
    stop() {
      controller.abort();
      return drained;
    },
  };
}
