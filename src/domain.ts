import { createHash } from "node:crypto";
import { PublicKey } from "@solana/web3.js";

export const MAX_AMOUNT = 18446744073709551615n;
export class Fault extends Error {
  constructor(
    public code: string,
    message: string,
    public status = 400,
  ) {
    super(message);
  }
}
export function amount(value: unknown): bigint {
  if (typeof value !== "string" || !/^[1-9][0-9]{0,19}$/.test(value))
    throw new Fault(
      "invalid_amount",
      "Use a positive integer amount in base units.",
    );
  const n = BigInt(value);
  if (n > MAX_AMOUNT)
    throw new Fault("invalid_amount", "Amount exceeds the supported range.");
  return n;
}
export function wallet(value: unknown): string {
  if (typeof value !== "string")
    throw new Fault("invalid_wallet", "Invalid wallet address.");
  try {
    const key = new PublicKey(value);
    if (!PublicKey.isOnCurve(key.toBytes()) || key.toBase58() !== value)
      throw new Error();
    return value;
  } catch {
    throw new Fault("invalid_wallet", "Use a regular Solana wallet address.");
  }
}
export function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}
export function identifier(value: unknown): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9:_-]{8,128}$/.test(value))
    throw new Fault("invalid_id", "Invalid operation identifier.");
  return value;
}
export type Command = {
  id: string;
  mint: string;
  owner: string;
  recipient: string;
  amount: string;
  fee?: string;
};
export type Operation = {
  id: string;
  type: "deposit" | "send" | "withdraw";
  mint: string;
  signature: string;
  owner: string;
  recipient: string;
  amountAtoms: string;
  status: string;
  createdAt: string;
  settlementSignature: string | null;
  error: string | null;
};
export type Entry = {
  owner: string;
  bucket: "available" | "reserved" | "custody";
  delta: string;
};
export function balanced(entries: Entry[]): void {
  if (entries.reduce((sum, entry) => sum + BigInt(entry.delta), 0n) !== 0n)
    throw new Error("Unbalanced journal event");
}
