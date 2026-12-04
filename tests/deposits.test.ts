import { test } from "node:test";
import assert from "node:assert/strict";
import { DepositObserver, assertNoUnresolvedDeposits } from "../src/deposits.js";
import { Fault } from "../src/domain.js";
import { fixture } from "./support.js";

test("migration refuses submitted deposits until their verified receipts are credited", async (t) => {
  const f = await fixture();
  t.after(() => f.close());
  const owner = f.alice.publicKey.toBase58();
  for (const state of ["submitted", "failed", "expired"])
    await f.db.pool.query(
      "INSERT INTO pending_deposits(receipt,owner,mint,amount,signature,state) VALUES($1,$2,$3,'10',$1,$1)",
      [state, owner, f.mint],
    );
  await assert.rejects(f.db.atomic(assertNoUnresolvedDeposits), {
    code: "pending_deposits",
  });
  await f.ledger.deposit(
    {
      id: "deposit:submitted",
      owner,
      recipient: owner,
      mint: f.mint,
      amount: "10",
    },
    "submitted",
  );
  await f.db.atomic(assertNoUnresolvedDeposits);
  assert.equal((await f.ledger.balance(owner, f.mint)).privateAtoms, "10");
});

test("failed and expired public deposits show a reason without creating private credit", async (t) => {
  const f = await fixture();
  t.after(() => f.close());
  const owner = f.alice.publicKey.toBase58();
  for (const name of ["failed", "expired", "unknown"])
    await f.db.pool.query(
      "INSERT INTO pending_deposits(receipt,owner,mint,amount,signature,blockhash) VALUES($1,$2,$3,'10',$1,$1)",
      [name, owner, f.mint],
    );
  const observer = new DepositObserver(f.db, f.ledger, {
    async scanDeposits() {
      return [];
    },
    async verifiedDeposit(_receipt, slot) {
      assert.equal(slot, 150);
      throw new Fault("unfinalized_deposit", "No receipt", 409);
    },
    connection: {
      async getSignatureStatuses(signatures) {
        return {
          context: { slot: 150 },
          value: [
            signatures[0] === "failed"
              ? {
                  slot: 140,
                  confirmations: null,
                  confirmationStatus: "finalized" as const,
                  err: { InstructionError: [0, { Custom: 6001 }] },
                }
              : null,
          ],
        };
      },
      async isBlockhashValid(hash) {
        return { context: { slot: 150 }, value: hash !== "expired" };
      },
    },
  });
  await observer.tick();
  const operations = await f.ledger.operations(owner);
  assert.match(
    operations.find((x) => x.signature === "failed")!.error!,
    /6001/,
  );
  assert.equal(
    operations.find((x) => x.signature === "failed")!.status,
    "failed",
  );
  assert.match(
    operations.find((x) => x.signature === "expired")!.error!,
    /expired/,
  );
  assert.equal(
    operations.find((x) => x.signature === "unknown")!.status,
    "submitted",
  );
  assert.deepEqual(await f.ledger.balance(owner, f.mint), {
    privateAtoms: "0",
    reservedAtoms: "0",
  });
});

test("activity reads the deposit before or after credit without losing the row", async (t) => {
  const f = await fixture();
  t.after(() => f.close());
  const owner = f.alice.publicKey.toBase58();
  const receipt = "activity-snapshot-receipt";
  const signature = "activity-snapshot-signature";
  const command = {
    id: `deposit:${receipt}`, owner, recipient: owner, mint: f.mint, amount: "10",
  };
  await f.db.pool.query(
    "INSERT INTO pending_deposits(receipt,owner,mint,amount,signature) VALUES($1,$2,$3,$4,$5)",
    [receipt, owner, f.mint, command.amount, signature],
  );
  const originalQuery = f.db.pool.query;
  let creditCommitted = false;
  const activityRead = t.mock.method(f.db.pool, "query", async (...args: unknown[]) => {
    const result = await Reflect.apply(originalQuery, f.db.pool, args);
    if (!creditCommitted) {
      creditCommitted = true;
      await f.ledger.deposit(command, receipt);
    }
    return result;
  });

  const submitted = await f.ledger.operations(owner);
  activityRead.mock.restore();
  assert.equal(submitted.length, 1);
  assert.equal(submitted[0]?.signature, signature);
  assert.equal(submitted[0]?.status, "submitted");
  const credited = await f.ledger.operations(owner);
  assert.equal(credited.length, 1);
  assert.equal(credited[0]?.id, submitted[0]?.id);
  assert.equal(credited[0]?.signature, signature);
  assert.equal(credited[0]?.status, "credited");
});

test("a landed deposit is credited from a post-expiry receipt, even when the status cache is empty", async (t) => {
  const f = await fixture();
  t.after(() => f.close());
  const owner = f.alice.publicKey.toBase58();
  await f.db.pool.query(
    "INSERT INTO pending_deposits(receipt,owner,mint,amount,signature,blockhash) VALUES('landed',$1,$2,'10','deposit-signature','old-blockhash')",
    [owner, f.mint],
  );
  let reads = 0;
  const observer = new DepositObserver(f.db, f.ledger, {
    async scanDeposits() {
      return [];
    },
    async verifiedDeposit(receipt, slot) {
      assert.equal(slot, 150);
      reads++;
      return {
        id: `deposit:${receipt}`,
        mint: f.mint,
        owner,
        recipient: owner,
        amount: "10",
      };
    },
    connection: {
      async getSignatureStatuses() {
        return { context: { slot: 150 }, value: [null] };
      },
      async isBlockhashValid() {
        return { context: { slot: 150 }, value: false };
      },
    },
  });
  await observer.tick();
  await observer.tick();
  assert.equal(reads, 1);
  assert.equal((await f.ledger.balance(owner, f.mint)).privateAtoms, "10");
  assert.equal((await f.ledger.operations(owner))[0]?.status, "credited");
  assert.equal((await f.ledger.audit())[0]?.balanced, true);
});
