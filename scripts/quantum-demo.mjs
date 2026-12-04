// Development only: fresh keys, fake local SOL and the real compiled program.
import { writeFile, mkdir } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { quantumFixture } from "../build/tests/quantum-fixture.js";
import { Database } from "../build/src/database.js";
import { QuantumService } from "../build/src/quantum/service.js";
import { QuantumWorker } from "../build/src/quantum/worker.js";
import { createQuantumApplication } from "../build/src/quantum/server.js";
import { SOL_ASSET } from "../build/src/quantum/messages.js";

const fixture = await quantumFixture();
// The in-memory development bank does not advance its clock automatically.
// Keep only this demo's bank aligned with the browser's authorization expiry.
function alignDemoClock() {
  const clock = fixture.bank.svm.getClock();
  clock.unixTimestamp = BigInt(Math.floor(Date.now() / 1000));
  fixture.bank.svm.setClock(clock);
}
const originalSubmit = fixture.vault.submit;
fixture.vault.submit = async (...args) => {
  alignDemoClock();
  return originalSubmit(...args);
};
const schema = "test_pq_demo_" + randomBytes(5).toString("hex");
const db = new Database(
  "postgresql://zer0_candidate:local-test-only@127.0.0.1:55439/zer0_candidate",
  schema,
  [1, 2, 3, 21],
);
await db.migrate();
const service = new QuantumService(
  db,
  fixture.vault,
  fixture.domain,
  [{ mint: SOL_ASSET, symbol: "SOL", decimals: 9 }],
  "localnet",
);
await service.initialize();
const worker = new QuantumWorker(service, {
  publicKey: fixture.operator.publicKey,
  async sign(m) {
    return fixture.operator.sign(m);
  },
});
const origin = process.env.QUANTUM_DEMO_ORIGIN ?? "http://localhost:3000";
const app = createQuantumApplication(service, origin);
// This route exists only in the in-memory demo, never in the runtime server.
// It funds an already-enrolled test policy using the fixture's fake SOL.
const applicationHandler = app.listeners("request")[0];
app.removeAllListeners("request");
let demoFunding = 0n;
app.on("request", async (request, response) => {
  if (request.url !== "/demo/fund") {
    return applicationHandler.call(app, request, response);
  }
  try {
    if (
      request.method !== "POST" ||
      request.headers.origin ||
      !["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(
        request.socket.remoteAddress,
      ) ||
      service.network !== "localnet" ||
      (await fixture.connection.getGenesisHash()) !== "isolated-litesvm"
    )
      throw new Error("Demo funding is restricted to local test tooling.");
    const chunks = [];
    let size = 0;
    for await (const chunk of request) {
      size += chunk.length;
      if (size > 4096) throw new Error("Demo request is too large.");
      chunks.push(chunk);
    }
    const input = JSON.parse(Buffer.concat(chunks).toString());
    if (
      typeof input.policy !== "string" ||
      typeof input.amountAtoms !== "string" ||
      !/^[1-9][0-9]{0,8}$/.test(input.amountAtoms)
    )
      throw new Error(
        "Use an enrolled test policy and positive integer lamports.",
      );
    const amount = BigInt(input.amountAtoms);
    if (amount > 100_000_000n || demoFunding + amount > 1_000_000_000n)
      throw new Error("Demo funding limit reached.");
    await service.sync(input.policy);
    const nonce = randomBytes(32);
    await fixture.vault.submit([
      fixture.vault.depositInstruction(
        input.policy,
        SOL_ASSET,
        input.amountAtoms,
        nonce,
      ),
    ]);
    const receipt = fixture.vault.receiptAddress(nonce, "in").toBase58();
    await service.observeDeposit(receipt, input.policy);
    demoFunding += amount;
    response.writeHead(200, {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    });
    response.end(
      JSON.stringify({
        policy: input.policy,
        amountAtoms: input.amountAtoms,
        balance: await service.ledger.balance(input.policy, SOL_ASSET),
      }),
    );
  } catch (error) {
    response.writeHead(400, {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    });
    response.end(
      JSON.stringify({
        error: error instanceof Error ? error.message : "Demo funding failed.",
      }),
    );
  }
});
let ticking = false;
const interval = setInterval(async () => {
  if (ticking) return;
  ticking = true;
  try {
    alignDemoClock();
    await worker.observe();
    await worker.tick();
  } catch {
    console.error("Local quantum demo will retry reconciliation.");
  } finally {
    ticking = false;
  }
}, 1000);
await mkdir(".private", { recursive: true });
app.listen(4401, "127.0.0.1", async () => {
  await writeFile(
    ".private/quantum-demo-state.json",
    JSON.stringify(
      {
        url: "http://127.0.0.1:4401",
        config: service.configuration(),
        testWallet: fixture.wallet.publicKey.toBase58(),
        testPolicy: fixture.policy,
        schema,
      },
      null,
      2,
    ),
    { mode: 0o600 },
  );
  console.log("Isolated quantum demo ready at http://127.0.0.1:4401/v3/config");
});
for (const signal of ["SIGINT", "SIGTERM"])
  process.on(signal, () => {
    clearInterval(interval);
    app.close(async () => {
      fixture.user.destroy();
      fixture.operator.destroy();
      await db.pool.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE");
      await db.close();
      process.exit(0);
    });
  });
