import { Connection } from "@solana/web3.js";

export function createQuantumRpcConnection(
  endpoint: string,
  shutdown: AbortSignal,
  { timeoutMs = 12_000, advisoryLockSignal }: {
    timeoutMs?: number;
    advisoryLockSignal?: () => AbortSignal | undefined;
  } = {},
): Connection {
  return new Connection(endpoint, {
    commitment: "finalized",
    disableRetryOnRateLimit: true,
    httpAgent: false,
    fetchMiddleware(info, init, fetch) {
      const signals = [shutdown, AbortSignal.timeout(timeoutMs)];
      if (init?.signal) signals.push(init.signal);
      const lock = advisoryLockSignal?.();
      if (lock) signals.push(lock);
      fetch(info, { ...init, signal: AbortSignal.any(signals) });
    },
  });
}
