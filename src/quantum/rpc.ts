import { createRequire } from "node:module";
import { Connection, type FetchFn } from "@solana/web3.js";

// Node 24 global fetch can require WebAssembly, which the protected --jitless runtime disables.
export const nativeHttpFetch = createRequire(import.meta.url)("node-fetch") as FetchFn;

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
    fetch: nativeHttpFetch,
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
