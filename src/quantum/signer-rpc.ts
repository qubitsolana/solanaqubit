import { createRequire } from "node:module";
import { Agent as HttpsAgent } from "node:https";
import { Connection, type FetchFn } from "@solana/web3.js";

// Pin the same native-HTTP implementation web3 uses as its Node fallback.
// Global fetch uses undici and can require WebAssembly on Node 24 --jitless.
const nodeFetch = createRequire(import.meta.url)("node-fetch") as FetchFn;

export function createSignerConnection(rpc: string): Connection {
  let endpoint: URL;
  try {
    endpoint = new URL(rpc);
  } catch {
    throw new Error("Signer RPC requires HTTPS or local loopback.");
  }
  if (
    endpoint.username ||
    endpoint.password ||
    endpoint.hash ||
    (endpoint.protocol !== "https:" &&
      !(
        endpoint.protocol === "http:" &&
        ["127.0.0.1", "localhost", "[::1]"].includes(endpoint.hostname)
      ))
  )
    throw new Error("Signer RPC requires HTTPS or local loopback.");
  const agent =
    endpoint.protocol === "https:"
      ? new HttpsAgent({ keepAlive: false, rejectUnauthorized: true })
      : false;
  const fetch: FetchFn = async (input, init) => {
    if (input !== rpc) throw new Error("Signer RPC endpoint does not match.");
    try {
      const options = {
        ...init,
        agent,
        redirect: "error" as const,
        signal: AbortSignal.timeout(10000),
        size: 8 * 1024 * 1024,
      };
      const response = await nodeFetch(input, options);
      // web3 consumes text after fetch resolves; redact errors at that boundary too.
      const originalText = response.text.bind(response);
      response.text = async () => {
        try {
          return await originalText();
        } catch {
          throw new Error("Signer RPC response could not be read.");
        }
      };
      return response;
    } catch {
      throw new Error("Signer RPC request failed.");
    }
  };
  return new Connection(rpc, {
    commitment: "finalized",
    fetch,
    httpAgent: false,
    disableRetryOnRateLimit: true,
  });
}
