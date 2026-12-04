import type { LegacyArchiveScope } from "./legacy-rpc-archive.js";
import type { LegacyRpcBankScope } from "./legacy-rpc-bank.js";

const maxAccountsPerBatch = 100;

function genesisRequest() {
  return { jsonrpc: "2.0", id: "genesis", method: "getGenesisHash", params: [] } as const;
}

function getBlockRequest(slot: number, transactionDetails: "full" | "none") {
  return {
    jsonrpc: "2.0", id: slot, method: "getBlock",
    params: [slot, {
      commitment: "finalized", encoding: "json", transactionDetails,
      // The compiled escrow and custody transfer decoders support legacy and v0 only.
      maxSupportedTransactionVersion: 0, rewards: false,
    }],
  } as const;
}

/** Use the upper request for every parent in (lower, upper], then confirm the lower header. */
export function legacyArchiveCaptureRequests(scope: LegacyArchiveScope) {
  return {
    scope,
    genesis: genesisRequest(),
    upperBlock: getBlockRequest(scope.upper.slot, "full"),
    lowerBlock: getBlockRequest(scope.lower.slot, "none"),
    walk: { nextSlotField: "result.parentSlot", stopAtSlot: scope.lower.slot, includeLowerInCapture: false } as const,
  };
}

/** Request ordered account batches and identify the one context slot accepted for all receipts. */
export function legacyBankCaptureRequests(scope: LegacyRpcBankScope) {
  const { addresses, tip } = scope;
  const batches = Array.from({ length: Math.ceil(addresses.length / maxAccountsPerBatch) }, (_, index) => {
    const start = index * maxAccountsPerBatch;
    const batchAddresses = addresses.slice(start, start + maxAccountsPerBatch);
    return {
      addresses: batchAddresses,
      request: {
        jsonrpc: "2.0", id: `accounts:${index}`, method: "getMultipleAccounts",
        params: [batchAddresses, { commitment: "finalized", encoding: "base64", minContextSlot: tip.slot }],
      },
    } as const;
  });
  return { scope, genesis: genesisRequest(), block: getBlockRequest(tip.slot, "none"), requiredContextSlot: tip.slot, batches };
}
