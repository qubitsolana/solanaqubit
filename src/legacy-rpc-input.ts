import { readFile } from "node:fs/promises";

type ExactJsonParser = (text: string, reviver: (key: string, value: unknown, context?: { source?: string }) => unknown) => unknown;

/** Keep full-width Solana RPC integers intact when reading saved evidence. */
export async function readLegacyRpcJson<T>(path: string, exactField?: "lamports" | "priorityFee"): Promise<T> {
  try {
    const text = await readFile(path, "utf8");
    if (!exactField) return JSON.parse(text) as T;
    const parse = JSON.parse as ExactJsonParser;
    return parse(text, (key, value, context) => {
      if (key !== exactField || typeof value !== "number") return value;
      if (!context?.source || !/^(?:0|[1-9][0-9]*)$/.test(context.source))
        throw new Error("Receipt amounts must be exact unsigned integers.");
      return exactField === "lamports" || !Number.isSafeInteger(value) ? context.source : value;
    }) as T;
  } catch {
    throw new Error(exactField === "lamports" ? "Provide readable JSON receipt files with exact account lamports." :
      exactField === "priorityFee" ? "Provide readable JSON archives with exact transaction priority fees." :
        "Provide readable JSON review and checkpoint files.");
  }
}
