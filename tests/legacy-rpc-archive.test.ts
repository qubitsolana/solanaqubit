import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type LegacyArchiveScope,
  normalizeLegacyRpcArchives,
  rpcResult,
} from "../src/legacy-rpc-archive.js";

const hash = (digit: string) => "1".repeat(31) + digit;
const signature = (digit: string) => "1".repeat(63) + digit;
const scope: LegacyArchiveScope = {
  providers: ["archive-a", "archive-b"],
  genesisHash: hash("2"),
  lower: { slot: 10, blockhash: hash("3") },
  upper: { slot: 16, blockhash: hash("5") },
};

function transaction(digit: string, err: unknown = null) {
  return {
    version: "legacy",
    transaction: {
      signatures: [signature(digit)],
      message: { accountKeys: [hash("6")], instructions: [], recentBlockhash: scope.lower.blockhash,
        header: { numRequiredSignatures: 1, numReadonlySignedAccounts: 0, numReadonlyUnsignedAccounts: 0 },
      },
    },
    meta: { err, innerInstructions: [] },
  };
}

function response<Id extends string | number, Result>(id: Id, result: Result) {
  return { jsonrpc: "2.0", id, result };
}

function fixture() {
  const first = response(12, {
    blockhash: hash("4"), parentSlot: 10, previousBlockhash: scope.lower.blockhash,
    transactions: [transaction("2"), transaction("3", { InstructionError: [0, "InvalidArgument"] })],
  });
  const second = response(16, {
    blockhash: scope.upper.blockhash, parentSlot: 12, previousBlockhash: hash("4"), transactions: [],
  });
  return scope.providers.map((provider) => ({
    provider, genesis: response("genesis", scope.genesisHash), blocks: structuredClone([second, first]),
  }));
}

test("archive capture normalizes provider and block order while preserving full transaction records", () => {
  const captures = fixture().reverse();
  captures[0]!.blocks.reverse();
  const before = structuredClone(captures);
  const witnesses = normalizeLegacyRpcArchives(scope, captures);
  assert.deepEqual(witnesses, scope.providers.map((provider) => ({
    provider, genesisHash: scope.genesisHash,
    blocks: captures.find((capture) => capture.provider === provider)!.blocks.toSorted((a, b) => a.id - b.id)
      .map(({ id, result }) => ({ slot: id, ...result })),
  })));
  assert.deepEqual(captures, before);
});

test("the RPC parser requires a matching ID and one successful non-null result", () => {
  assert.deepEqual(rpcResult(response("genesis", "hash"), "genesis"), "hash");
  assert.throws(() => rpcResult(response("12", {}), 12), /response ID/);
  assert.throws(() => rpcResult({ ...response(12, {}), id: null }), /response ID/);
  assert.throws(() => rpcResult({ id: 12, result: {} }), /JSON-RPC 2.0/);
  assert.throws(() => rpcResult(response(12, null)), /non-null result/);
  assert.throws(() => rpcResult({ ...response(12, {}), error: {} }), /non-null result/);
  assert.throws(() => rpcResult({ jsonrpc: "2.0", id: 12, error: { code: -32_000 } }), /non-null result/);
});

test("archive capture rejects unrelated providers, chain roots and incomplete or divergent coverage", () => {
  const captures = fixture();
  const [first, second] = captures;
  assert.throws(() => normalizeLegacyRpcArchives(scope, [first]), /two raw archive captures/);
  assert.throws(() => normalizeLegacyRpcArchives(scope, [first, first]), /pinned provider/);
  assert.throws(() => normalizeLegacyRpcArchives(scope, [first, { ...second, provider: "unknown" }]), /pinned provider/);
  assert.throws(() => normalizeLegacyRpcArchives(scope, [first, {
    ...second, genesis: response("genesis", hash("7")),
  }]), /pinned provider or genesis/);
  assert.throws(() => normalizeLegacyRpcArchives({ ...scope, upper: { ...scope.upper, blockhash: hash("7") } }, captures),
    /upper anchor/);
  assert.throws(() => normalizeLegacyRpcArchives(scope, captures.map((capture) => ({
    ...capture, blocks: capture.blocks.slice(0, 1),
  }))), /finalized parent chain/);
  const [upperBlock, firstBlock] = second!.blocks;
  assert.throws(() => normalizeLegacyRpcArchives(scope, [first, {
    ...second, blocks: [upperBlock, { ...firstBlock, result: { ...firstBlock!.result, blockhash: hash("7") } }],
  }]), /disagree on finalized block headers/);
});

test("archive capture rejects wrong block IDs and missing or filtered transaction records", () => {
  const [first, second] = fixture();
  const [upperBlock, firstBlock] = second!.blocks;
  const replace = (block: unknown) => normalizeLegacyRpcArchives(scope, [first, { ...second, blocks: [upperBlock, block] }]);
  assert.throws(() => replace({ ...firstBlock, id: "12" }), /numeric slot/);
  assert.throws(() => replace({ ...firstBlock, id: 13 }), /finalized block headers/);
  assert.throws(() => replace({ ...firstBlock, result: { ...firstBlock!.result, slot: 13 } }), /getBlock header/);
  assert.throws(() => replace(response(12, null)), /non-null result/);
  const { transactions, ...header } = firstBlock!.result;
  assert.throws(() => replace(response(12, { ...header, signatures: [signature("2")] })), /full transactions/);
  assert.throws(() => replace(response(12, { ...header, transactions: [] })), /transaction sequence/);
  assert.throws(() => replace(response(12, {
    ...header, transactions: [{ ...transactions[0], meta: null }, transactions[1]],
  })), /full transactions and metadata/);
  assert.throws(() => replace(response(12, { ...header, transactions: transactions.toReversed() })), /transaction sequence/);
});
