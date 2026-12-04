import assert from "node:assert/strict";
import { test } from "node:test";
import { PublicKey } from "@solana/web3.js";
import { MAX_AMOUNT } from "../src/domain.js";
import { normalizeLegacyRpcBank } from "../src/legacy-rpc-bank.js";

const key = (n: number) => new PublicKey(Buffer.alloc(32, n)).toBase58();
const receipt = <T>(id: string | number, result: T) => ({ jsonrpc: "2.0", id, result });

function fixture(count = 2) {
  const tip = { slot: 73, blockhash: key(241) };
  const addresses = Array.from({ length: count }, (_, index) => key(index + 1));
  const scope = { genesisHash: key(242), tip, addresses };
  const genesis = receipt("genesis", scope.genesisHash);
  const block = receipt(tip.slot, { blockhash: tip.blockhash });
  const row = { owner: key(243), data: ["AP8=", "base64"], lamports: 10 as unknown, executable: false };
  const batches = [];
  for (let offset = 0; offset < count; offset += 100) {
    const batch = addresses.slice(offset, offset + 100);
    batches.push({
      addresses: batch,
      response: receipt(`accounts:${batches.length}`, {
        context: { slot: tip.slot },
        value: batch.map(() => ({ ...row, data: [...row.data] })),
      }),
    });
  }
  return { scope, capture: { genesis, block, batches } };
}

test("packs every reviewed account from saved batches in reviewed order with exact u64 lamports", () => {
  const { scope, capture } = fixture(101);
  const first = capture.batches[0]!.response.result.value[0]!;
  const last = capture.batches[1]!.response.result.value[0]!;
  first.lamports = MAX_AMOUNT.toString();
  last.lamports = 0;
  last.data = ["", "base64"];
  const actual = normalizeLegacyRpcBank(scope, capture);
  assert.deepEqual(actual.tip, scope.tip);
  assert.equal(actual.genesisHash, scope.genesisHash);
  assert.deepEqual(actual.accounts.map((account) => account.address), scope.addresses);
  assert.deepEqual(actual.accounts[0], {
    address: scope.addresses[0], owner: first.owner, data: "AP8=", lamports: MAX_AMOUNT.toString(),
    executable: false,
  });
  assert.equal(actual.accounts.at(-1)?.lamports, "0");
  assert.equal(actual.accounts.at(-1)?.data, "");
  assert.equal(actual.accounts[1]?.lamports, "10");
});

test("requires matching request IDs, genesis, blockhash and exact slot for every account receipt", () => {
  const { scope, capture } = fixture();
  const batch = capture.batches[0]!;
  assert.throws(() => normalizeLegacyRpcBank(scope, { ...capture, genesis: receipt("genesis", key(244)) }), /genesis/);
  assert.throws(() => normalizeLegacyRpcBank(scope, { ...capture, genesis: receipt("other", scope.genesisHash) }));
  assert.throws(() => normalizeLegacyRpcBank(scope, { ...capture, block: receipt(scope.tip.slot, { blockhash: key(244) }) }),
    /reviewed bank/);
  assert.throws(() => normalizeLegacyRpcBank(scope, { ...capture, block: receipt(String(scope.tip.slot), capture.block.result) }));
  assert.throws(() => normalizeLegacyRpcBank(scope, {
    ...capture, block: receipt(scope.tip.slot, { ...capture.block.result, slot: scope.tip.slot + 1 }),
  }), /reviewed bank/);
  assert.throws(() => normalizeLegacyRpcBank(scope, {
    ...capture, batches: [{ ...batch, response: receipt("accounts:1", batch.response.result) }],
  }));
  for (const slot of [scope.tip.slot - 1, scope.tip.slot + 1, String(scope.tip.slot)]) {
    assert.throws(() => normalizeLegacyRpcBank(scope, {
      ...capture, batches: [{ ...batch, response: receipt("accounts:0", { ...batch.response.result, context: { slot } }) }],
    }), /exact reviewed bank/);
  }
});

test("rejects duplicated, reordered, extra, absent and oversized custody scopes", () => {
  const { scope, capture } = fixture();
  const [first, second] = scope.addresses as [string, string];
  const batch = capture.batches[0]!;
  const result = batch.response.result;
  assert.throws(() => normalizeLegacyRpcBank({ ...scope, addresses: [first, first] }, capture), /unique/);
  for (const addresses of [[second, first], [first, first], [first, key(244)]]) {
    assert.throws(() => normalizeLegacyRpcBank(scope, { ...capture, batches: [{ ...batch, addresses }] }), /ordered/);
  }
  assert.throws(() => normalizeLegacyRpcBank(scope, {
    ...capture, batches: [{ addresses: [first], response: receipt("accounts:0", { ...result, value: result.value.slice(0, 1) }) }],
  }), /complete custody scope/);
  for (const value of [[], [...result.value, result.value[0]], [result.value[0], null]]) {
    assert.throws(() => normalizeLegacyRpcBank(scope, {
      ...capture, batches: [{ ...batch, response: receipt("accounts:0", { ...result, value }) }],
    }));
  }
  const large = fixture(101);
  assert.throws(() => normalizeLegacyRpcBank(large.scope, {
    ...large.capture, batches: [{ addresses: large.scope.addresses, response: {} }],
  }), /1 to 100/);
});

test("accepts only canonical account data, owner and unsigned lamports", () => {
  const { scope, capture } = fixture();
  const batch = capture.batches[0]!;
  const entry = batch.response.result.value[0]!;
  for (const invalid of [
    { lamports: Number.MAX_SAFE_INTEGER + 1 }, { lamports: -0 }, { lamports: -1 }, { lamports: 1.5 },
    { lamports: "01" }, { lamports: "1e2" }, { lamports: "-1" }, { lamports: (MAX_AMOUNT + 1n).toString() },
    { data: ["AP8", "base64"] }, { data: ["AP9=", "base64"] }, { data: ["AP8=", "base64+zstd"] },
    { executable: 0 }, { owner: "invalid" }, { space: 3 },
  ]) {
    assert.throws(() => normalizeLegacyRpcBank(scope, {
      ...capture, batches: [{ ...batch, response: receipt("accounts:0", {
        ...batch.response.result, value: [{ ...entry, ...invalid }, batch.response.result.value[1]],
      }) }],
    }));
  }
});
