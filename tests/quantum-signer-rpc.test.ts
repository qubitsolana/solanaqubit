import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Keypair } from "@solana/web3.js";
import { createSignerConnection } from "../src/quantum/signer-rpc.js";
import { SOLANA_GENESIS } from "../src/network.js";

test("signer RPC performs real HTTP account reads without invoking global fetch", async (t) => {
  const oldFetch = globalThis.fetch;
  let globalFetchCalls = 0;
  globalThis.fetch = async () => {
    globalFetchCalls++;
    throw new Error("Global fetch must not be used by the signer.");
  };
  t.after(() => {
    globalThis.fetch = oldFetch;
  });
  const account = Keypair.generate().publicKey;
  const owner = Keypair.generate().publicKey;
  const requests: { method: string; params: unknown[] }[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString());
    requests.push({ method: body.method, params: body.params });
    res.setHeader("Content-Type", "application/json");
    res.end(
      JSON.stringify({
        jsonrpc: "2.0",
        id: body.id,
        result:
          body.method === "getGenesisHash"
            ? SOLANA_GENESIS["mainnet-beta"]
            : {
                context: { slot: 123 },
                value: {
                  data: [
                    Buffer.from("local test account").toString("base64"),
                    "base64",
                  ],
                  executable: false,
                  owner: owner.toBase58(),
                  lamports: 50,
                  rentEpoch: 0,
                },
              },
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const connection = createSignerConnection(
    `http://127.0.0.1:${(server.address() as AddressInfo).port}/?api-key=local-test-only`,
  );
  assert.equal(
    await connection.getGenesisHash(),
    SOLANA_GENESIS["mainnet-beta"],
  );
  const result = await connection.getAccountInfoAndContext(
    account,
    "finalized",
  );
  assert.equal(result.context.slot, 123);
  assert.equal(result.value?.data.toString(), "local test account");
  assert.ok(result.value?.owner.equals(owner));
  assert.deepEqual(
    requests.map((r) => r.method),
    ["getGenesisHash", "getAccountInfo"],
  );
  assert.equal(
    (requests[1]!.params[1] as { commitment: string }).commitment,
    "finalized",
  );
  assert.equal(globalFetchCalls, 0);
});

test("signer RPC rejects redirects and unsafe endpoints without exposing API credentials", async (t) => {
  for (const endpoint of [
    "http://untrusted.example.test",
    "https://user:secret@example.test",
    "https://example.test/#fragment",
    "not a URL",
  ]) {
    assert.throws(
      () => createSignerConnection(endpoint),
      /HTTPS or local loopback/,
    );
  }
  let redirected = 0;
  const sink = createServer((_req, res) => {
    redirected++;
    res.end();
  });
  await new Promise<void>((resolve) => sink.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => sink.close(() => resolve())));
  const server = createServer((_req, res) => {
    res.writeHead(307, {
      Location: `http://127.0.0.1:${(sink.address() as AddressInfo).port}/`,
    });
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const connection = createSignerConnection(
    `http://127.0.0.1:${(server.address() as AddressInfo).port}/?api-key=never-expose`,
  );
  await assert.rejects(connection.getGenesisHash(), (error: Error) => {
    assert.match(error.message, /Signer RPC request failed/);
    assert.ok(!error.message.includes("never-expose"));
    return true;
  });
  assert.equal(redirected, 0);
});
