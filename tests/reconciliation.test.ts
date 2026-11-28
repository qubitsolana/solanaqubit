import { test } from "node:test";
import assert from "node:assert/strict";
import { reconcileCustody } from "../src/reconciliation.js";
import { fixture } from "./support.js";

test("unsolicited vault funds neither create customer credit nor disable a fully backed ledger", async (t) => {
  const f = await fixture();
  t.after(() => f.close());
  const owner = f.alice.publicKey.toBase58();
  await f.ledger.deposit(
    {
      id: "deposit:backing",
      mint: f.mint,
      owner,
      recipient: owner,
      amount: "100",
    },
    "receipt-backing",
  );
  await f.ledger.withdraw({
    id: "withdraw:backing",
    mint: f.mint,
    owner,
    recipient: owner,
    amount: "40",
  });
  assert.equal(await reconcileCustody(f.ledger, async () => "150"), true);
  assert.deepEqual(await f.ledger.balance(owner, f.mint), {
    privateAtoms: "60",
    reservedAtoms: "40",
  });
  assert.equal(await reconcileCustody(f.ledger, async () => "100"), true);
  assert.equal(await reconcileCustody(f.ledger, async () => "99"), false);
});
