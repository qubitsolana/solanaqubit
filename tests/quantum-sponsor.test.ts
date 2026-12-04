import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID, randomBytes } from "node:crypto";
import { Database } from "../src/database.js";
import { QuantumSponsorBudget } from "../src/quantum/sponsor.js";

test("sponsor budgets survive restart, bound concurrent costs, and preserve a recovery reserve", async t => {
  const db = new Database("postgresql://zer0_candidate:local-test-only@127.0.0.1:55439/zer0_candidate",`test_pq_${randomBytes(8).toString("hex")}`,[1,2,3,4]);
  await db.migrate();
  t.after(async () => { await db.pool.query(`DROP SCHEMA ${db.schema} CASCADE`); await db.close(); });
  async function plan() {
    const id=randomUUID();
    await db.pool.query("INSERT INTO quantum_plans(id,kind,policy,public_key,allocation_secret,command,message,expires_at) VALUES($1,'enroll','test',$2,$3,'{}',$4,now()+interval '10 minutes')",[id,Buffer.alloc(1312),Buffer.alloc(64),Buffer.alloc(1)]);
    return id;
  }
  const budget = () => new QuantumSponsorBudget(db,10n,{enroll:30n,recover:20n},async()=>100n,20n,()=>new Date("2026-11-30T12:00:00Z"));
  const ids=await Promise.all(Array.from({length:8},plan));
  const results=await Promise.allSettled(ids.map(id=>budget().reserve(id,"enroll")));
  assert.equal(results.filter(r=>r.status==="fulfilled").length,3);
  const accepted=ids[results.findIndex(r=>r.status==="fulfilled")]!;
  await budget().reserve(accepted,"enroll");
  assert.equal((await db.pool.query("SELECT reserved FROM quantum_sponsor_days WHERE kind='enroll'")).rows[0].reserved,"30");
  await budget().reserve(await plan(),"recover");
  await budget().reserve(await plan(),"recover");
  await assert.rejects(budget().reserve(await plan(),"recover"),/daily budget/);
  const low = new QuantumSponsorBudget(db,10n,{enroll:100n,recover:100n},async()=>70n,20n,()=>new Date("2026-12-01T12:00:00Z"));
  await assert.rejects(low.reserve(await plan(),"enroll"),/temporarily unavailable/);
  await db.atomic((tx) => budget().complete(accepted, tx));
  await low.reserve(await plan(),"enroll");
  // Completing a plan releases its outstanding storage reservation but never
  // resets the daily anti-abuse budget; repeated complete is harmless.
  await db.atomic((tx) => budget().complete(accepted, tx));
  assert.equal((await db.pool.query("SELECT reserved FROM quantum_sponsor_days WHERE day='2026-11-30' AND kind='enroll'")).rows[0].reserved,"30");
});
