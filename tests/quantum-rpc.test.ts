import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";
import { createQuantumRpcConnection } from "../src/quantum/rpc.js";

async function localRpc(t: TestContext, handler: RequestListener): Promise<string> {
  const server = createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  }));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

test("the RPC deadline covers both response headers and body", { timeout: 5000 }, async (t) => {
  for (const sendHeaders of [false, true]) {
    await t.test(sendHeaders ? "stalled body" : "stalled headers", async (subtest) => {
      let requests = 0;
      const url = await localRpc(subtest, (req, res) => {
        requests++;
        req.resume();
        if (sendHeaders) {
          res.writeHead(200, { "content-type": "application/json" });
          res.write('{"jsonrpc":"2.0",');
        }
      });
      const rpc = createQuantumRpcConnection(url, new AbortController().signal, 400);
      await assert.rejects(rpc.getGenesisHash(), /abort|timed out/i);
      assert.equal(requests, 1);
    });
  }
});

test("a shutdown stops an active RPC and rate limits do not retry internally", { timeout: 5000 }, async (t) => {
  let requests = 0;
  let startBody!: () => void;
  const bodyStarted = new Promise<void>((resolve) => { startBody = resolve; });
  const url = await localRpc(t, (req, res) => {
    req.resume();
    if (++requests === 1) {
      res.writeHead(429);
      res.end("rate limited");
    } else {
      res.writeHead(200, { "content-type": "application/json" });
      res.write('{"jsonrpc":"2.0",');
      startBody();
    }
  });
  const shutdown = new AbortController();
  const rpc = createQuantumRpcConnection(url, shutdown.signal);
  await assert.rejects(rpc.getGenesisHash(), /429/);
  assert.equal(requests, 1);

  const pending = rpc.getGenesisHash();
  const aborted = assert.rejects(pending, /abort/i);
  await bodyStarted;
  shutdown.abort();
  await aborted;
  assert.equal(requests, 2);
});
