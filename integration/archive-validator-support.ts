import assert from "node:assert/strict";
import { setTimeout } from "node:timers/promises";
import { Connection } from "@solana/web3.js";
import { assertSolanaGenesis } from "../src/network.js";

const rpc = "http://127.0.0.1:18991";
type Envelope<T> = { jsonrpc: "2.0"; id: string | number; result?: T; error?: { code: number; message: string } };

export async function archiveRequest<T>(id: string | number, method: string, params: readonly unknown[] = []) {
  const response = await fetch(rpc, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    signal: AbortSignal.timeout(5000),
  });
  assert.equal(response.ok, true);
  return await response.json() as Envelope<T>;
}

export async function archiveValidatorFixture() {
  const connection = new Connection(rpc, "finalized");
  const genesisResponse = await archiveRequest<string>("genesis", "getGenesisHash");
  const genesisHash = genesisResponse.result;
  assert(genesisHash, JSON.stringify(genesisResponse.error));
  assertSolanaGenesis("localnet", genesisHash);

  async function finalized(signature: string): Promise<number> {
    const deadline = Date.now() + 40000;
    while (Date.now() < deadline) {
      const status = (await connection.getSignatureStatuses([signature])).value[0];
      if (status?.err) throw new Error(`The isolated transaction failed: ${JSON.stringify(status.err)}`);
      if (status?.confirmationStatus === "finalized") return status.slot;
      await setTimeout(200);
    }
    throw new Error("The isolated archive fixture did not finalize.");
  }

  return { connection, genesisResponse, genesisHash, finalized };
}
