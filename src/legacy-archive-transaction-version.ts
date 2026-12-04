export type LegacyArchiveTransactionVersion = "legacy" | 0 | 1 | undefined;

const u32ConfigFields = ["computeUnitLimit", "heapSize", "loadedAccountsDataSizeLimit"] as const;
const maxU64 = 0xffff_ffff_ffff_ffffn;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function configInteger(value: unknown, limit: number): boolean {
  return value === null || (typeof value === "number" && Number.isSafeInteger(value) &&
    value >= 0 && value <= limit && !Object.is(value, -0));
}

function exactPriorityFee(value: unknown): boolean {
  if (typeof value !== "string") return configInteger(value, Number.MAX_SAFE_INTEGER);
  // The offline JSON reader preserves otherwise lossy u64 literals as decimal strings.
  return /^(0|[1-9][0-9]{0,19})$/.test(value) && BigInt(value) <= maxU64;
}

/** Read the compiled RPC message version without letting v1 introduce lookup-loaded accounts. */
export function readLegacyArchiveTransactionVersion(
  version: unknown,
  message: Record<string, unknown>,
  meta: Record<string, unknown>,
): LegacyArchiveTransactionVersion {
  if (version !== "legacy" && version !== undefined && version !== 0 && version !== 1)
    throw new Error("Unsupported legacy archive transaction version.");
  if (version !== 1) {
    if ("transactionConfig" in message)
      throw new Error("The inline transaction config is only valid on v1 archive messages.");
    return version;
  }

  const config = message.transactionConfig;
  if (!Object.hasOwn(message, "transactionConfig") || !isRecord(config) ||
      Object.keys(config).length !== u32ConfigFields.length + 1 ||
      u32ConfigFields.some((key) => !Object.hasOwn(config, key) || !configInteger(config[key], 0xffff_ffff)) ||
      !Object.hasOwn(config, "priorityFee") || !exactPriorityFee(config.priorityFee))
    throw new Error("Expected the complete v1 inline transaction config with exact unsigned integers or null.");
  if ("addressTableLookups" in message)
    throw new Error("A v1 archive message must omit address table lookups.");
  const loaded = meta.loadedAddresses;
  if (loaded !== undefined && (!isRecord(loaded) || !Array.isArray(loaded.writable) || loaded.writable.length !== 0 ||
      !Array.isArray(loaded.readonly) || loaded.readonly.length !== 0))
    throw new Error("A v1 archive message cannot have loaded addresses.");
  return version;
}
