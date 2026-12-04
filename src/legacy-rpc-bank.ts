import { amount } from "./domain.js";
import type { LegacyBlockAnchor } from "./legacy-cutover-archive.js";
import type { LegacyEscrowBankAccount } from "./legacy-escrow-bank.js";
import { address, validSlot } from "./legacy-mint-gate.js";
import { rpcResult } from "./legacy-rpc-archive.js";

export type LegacyRpcBankScope = {
  genesisHash: string;
  tip: LegacyBlockAnchor;
  addresses: string[];
};

export type LegacyRpcBankCapture = {
  genesis: unknown;
  block: unknown;
  batches: { addresses: string[]; response: unknown }[];
};

const maxAccountsPerBatch = 100;
const maxAccountBytes = 10 * 1024 * 1024;
const maxBase64Length = 4 * Math.ceil(maxAccountBytes / 3);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function accountLamports(value: unknown): string {
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || value < 0 || Object.is(value, -0))
      throw new Error("Use exact unsigned lamports for finalized account receipts.");
    value = String(value);
  }
  return value === "0" ? value : amount(value).toString();
}

function accountRow(key: string, value: unknown): LegacyEscrowBankAccount {
  if (!isRecord(value) || typeof value.owner !== "string" || typeof value.executable !== "boolean" ||
      !Array.isArray(value.data) || value.data.length !== 2 || value.data[1] !== "base64" ||
      typeof value.data[0] !== "string" || value.data[0].length > maxBase64Length)
    throw new Error("Each reviewed account must have a raw base64 account receipt.");
  const data = Buffer.from(value.data[0], "base64");
  if (data.length > maxAccountBytes || data.toString("base64") !== value.data[0])
    throw new Error("Use canonical base64 for finalized account receipts.");
  if (Object.hasOwn(value, "space") && value.space !== data.length)
    throw new Error("A custody receipt must include the complete account data.");
  address(value.owner);
  return { address: key, owner: value.owner, lamports: accountLamports(value.lamports),
    executable: value.executable, data: value.data[0] };
}

/** Project saved receipts into a custody bank at the exact reviewed slot. */
export function normalizeLegacyRpcBank(
  scope: LegacyRpcBankScope,
  capture: LegacyRpcBankCapture,
): { genesisHash: string; tip: LegacyBlockAnchor; accounts: LegacyEscrowBankAccount[] } {
  const { genesisHash, tip, addresses } = scope;
  if (typeof genesisHash !== "string" || !validSlot(tip?.slot) || typeof tip.blockhash !== "string" ||
      !Array.isArray(addresses) || addresses.length === 0 || new Set(addresses).size !== addresses.length)
    throw new Error("Pin a finalized bank and a unique ordered custody account scope.");
  address(genesisHash);
  address(tip.blockhash);
  for (const key of addresses) {
    if (typeof key !== "string") throw new Error("Pin canonical custody account addresses.");
    address(key);
  }

  if (rpcResult(capture.genesis, "genesis") !== genesisHash)
    throw new Error("The RPC receipt differs from the reviewed genesis.");
  const block = rpcResult(capture.block, tip.slot);
  if (!isRecord(block) || block.blockhash !== tip.blockhash ||
      (Object.hasOwn(block, "slot") && block.slot !== tip.slot))
    throw new Error("The RPC block receipt differs from the reviewed bank.");
  if (!Array.isArray(capture.batches) || capture.batches.length === 0 ||
      capture.batches.length > addresses.length)
    throw new Error("Supply account batches for the complete custody scope.");

  const accounts: LegacyEscrowBankAccount[] = [];
  for (const [index, batch] of capture.batches.entries()) {
    if (!batch || !Array.isArray(batch.addresses) || batch.addresses.length === 0 ||
        batch.addresses.length > maxAccountsPerBatch ||
        accounts.length + batch.addresses.length > addresses.length)
      throw new Error("Each custody batch must cover 1 to 100 reviewed accounts.");
    const result = rpcResult(batch.response, `accounts:${index}`);
    if (!isRecord(result) || !isRecord(result.context) || result.context.slot !== tip.slot)
      throw new Error("Each custody account receipt must come from the exact reviewed bank.");
    if (!Array.isArray(result.value) || result.value.length !== batch.addresses.length)
      throw new Error("A custody account receipt must cover its complete account batch.");

    for (const [position, key] of batch.addresses.entries()) {
      if (key !== addresses[accounts.length])
        throw new Error("The custody accounts differ from the ordered reviewed scope.");
      accounts.push(accountRow(key, result.value[position]));
    }
  }
  if (accounts.length !== addresses.length)
    throw new Error("The RPC receipts do not cover the complete custody scope.");
  return { genesisHash, tip: { slot: tip.slot, blockhash: tip.blockhash }, accounts };
}
