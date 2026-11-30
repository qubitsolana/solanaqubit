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
const schema = "test_pq_demo_" + randomBytes(5).toString("hex");
const db = new Database(
  "postgresql://zer0_candidate:local-test-only@127.0.0.1:55439/zer0_candidate",
  schema,
  [1, 2, 3],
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
let ticking = false;
const interval = setInterval(async () => {
  if (ticking) return;
  ticking = true;
  try {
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
