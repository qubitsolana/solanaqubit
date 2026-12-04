import assert from "node:assert/strict";
import { test } from "node:test";
import {
  legacyArchiveCaptureRequests,
  legacyBankCaptureRequests,
} from "../src/legacy-rpc-capture-requests.js";

const genesis = { jsonrpc: "2.0", id: "genesis", method: "getGenesisHash", params: [] };

test("archive requests start with a full finalized upper block and stop at the reviewed lower header", () => {
  const scope = {
    providers: ["witness-a", "witness-b"] as const,
    genesisHash: "test-genesis", lower: { slot: 138, blockhash: "lower" }, upper: { slot: 150, blockhash: "upper" },
  };
  const plan = legacyArchiveCaptureRequests(scope);
  assert.deepEqual(plan.scope, scope);
  assert.deepEqual(plan.genesis, genesis);
  assert.deepEqual(plan.upperBlock, {
    jsonrpc: "2.0", id: 150, method: "getBlock", params: [150, {
      commitment: "finalized", encoding: "json", transactionDetails: "full",
      maxSupportedTransactionVersion: 1, rewards: false,
    }],
  });
  assert.deepEqual(plan.lowerBlock, {
    jsonrpc: "2.0", id: 138, method: "getBlock", params: [138, {
      commitment: "finalized", encoding: "json", transactionDetails: "none",
      maxSupportedTransactionVersion: 1, rewards: false,
    }],
  });
  assert.deepEqual(plan.walk, { nextSlotField: "result.parentSlot", stopAtSlot: 138, includeLowerInCapture: false });
});

test("bank requests keep reviewed account order and identify the exact required receipt slot", () => {
  const addresses = Array.from({ length: 205 }, (_, i) => `fixture-account-${i}`);
  const scope = { genesisHash: "test-genesis", tip: { slot: 93, blockhash: "test-block" }, addresses };
  const plan = legacyBankCaptureRequests(scope);
  assert.deepEqual(plan.scope, scope);
  assert.deepEqual(plan.genesis, genesis);
  assert.deepEqual(plan.block, {
    jsonrpc: "2.0", id: 93, method: "getBlock", params: [93, {
      commitment: "finalized", encoding: "json", transactionDetails: "none",
      maxSupportedTransactionVersion: 1, rewards: false,
    }],
  });
  assert.equal(plan.requiredContextSlot, 93);
  assert.deepEqual(plan.batches.map(({ addresses: batch }) => batch.length), [100, 100, 5]);
  assert.deepEqual(plan.batches.flatMap(({ addresses: batch }) => batch), addresses);
  for (const [index, batch] of plan.batches.entries()) {
    assert.deepEqual(batch.request, {
      jsonrpc: "2.0", id: `accounts:${index}`, method: "getMultipleAccounts", params: [
        batch.addresses, { commitment: "finalized", encoding: "base64", minContextSlot: 93 },
      ],
    });
  }
});
