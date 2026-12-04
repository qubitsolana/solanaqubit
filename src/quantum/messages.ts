import { ed25519 } from "@noble/curves/ed25519.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { PublicKey } from "@solana/web3.js";
import { Buffer } from "buffer";

export const REGISTER = 1;
export const WITHDRAW = 2;
export const RECOVER = 3;
export const ROTATE_OPERATOR = 4;
export const MIGRATE = 5;
export const SOL_ASSET = new PublicKey(new Uint8Array(32)).toBase58();
export const COMMAND_BYTES = 217;
export type QuantumCommand = {
  kind: number;
  policy: string;
  epoch: string;
  nonce: Uint8Array;
  asset: string;
  amount: string;
  destination: string;
  nextKey: string;
  nextKeyHash: Uint8Array;
  expiresAt: string;
};
export function writeU64(value: string): Buffer {
  if (!/^(0|[1-9][0-9]*)$/.test(value))
    throw new Error("Expected integer atoms.");
  let n = BigInt(value);
  if (n > 0xffffffffffffffffn) throw new Error("Integer exceeds u64.");
  const out = Buffer.alloc(8);
  for (let i = 0; i < 8; i++) {
    out[i] = Number(n & 255n);
    n >>= 8n;
  }
  return out;
}
export function encodeCommand(c: QuantumCommand): Buffer {
  if (
    ![REGISTER, WITHDRAW, RECOVER, ROTATE_OPERATOR, MIGRATE].includes(c.kind) ||
    c.nonce.length !== 32 ||
    c.nextKeyHash.length !== 32
  )
    throw new Error("Invalid quantum command.");
  if (BigInt(c.expiresAt) > 0x7fffffffffffffffn)
    throw new Error("Invalid expiry.");
  return Buffer.concat([
    Buffer.from([c.kind]),
    new PublicKey(c.policy).toBuffer(),
    writeU64(c.epoch),
    Buffer.from(c.nonce),
    new PublicKey(c.asset).toBuffer(),
    writeU64(c.amount),
    new PublicKey(c.destination).toBuffer(),
    new PublicKey(c.nextKey).toBuffer(),
    Buffer.from(c.nextKeyHash),
    writeU64(c.expiresAt),
  ]);
}

export function decodeCommand(bytes: Uint8Array): QuantumCommand {
  if (!(bytes instanceof Uint8Array) || bytes.length !== COMMAND_BYTES)
    throw new Error("Invalid quantum command byte length.");
  const data = Buffer.from(bytes);
  const command = {
    kind: data[0]!,
    policy: new PublicKey(data.subarray(1, 33)).toBase58(),
    epoch: data.readBigUInt64LE(33).toString(),
    nonce: data.subarray(41, 73),
    asset: new PublicKey(data.subarray(73, 105)).toBase58(),
    amount: data.readBigUInt64LE(105).toString(),
    destination: new PublicKey(data.subarray(113, 145)).toBase58(),
    nextKey: new PublicKey(data.subarray(145, 177)).toBase58(),
    nextKeyHash: data.subarray(177, 209),
    expiresAt: data.readBigUInt64LE(209).toString(),
  };
  if (!encodeCommand(command).equals(data))
    throw new Error("Noncanonical quantum command encoding.");
  return command;
}

export function toBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}
export function fromBase64(value: unknown, length?: number): Uint8Array {
  if (
    typeof value !== "string" ||
    !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(
      value,
    )
  )
    throw new Error("Invalid base64 value.");
  const bytes = Buffer.from(value, "base64");
  if (
    bytes.toString("base64") !== value ||
    (length !== undefined && bytes.length !== length)
  )
    throw new Error("Invalid encoded byte length.");
  return Uint8Array.from(bytes);
}
export function commandJson(command: QuantumCommand): Record<string, unknown> {
  return {
    ...command,
    nonce: toBase64(command.nonce),
    nextKeyHash: toBase64(command.nextKeyHash),
  };
}
export function parseCommand(value: unknown): QuantumCommand {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid quantum command.");
  const c = value as Record<string, unknown>;
  const fields = [
    "kind",
    "policy",
    "epoch",
    "nonce",
    "asset",
    "amount",
    "destination",
    "nextKey",
    "nextKeyHash",
    "expiresAt",
  ].sort();
  if (Object.keys(c).sort().join() !== fields.join())
    throw new Error("Unknown quantum command fields.");
  for (const name of [
    "policy",
    "epoch",
    "asset",
    "amount",
    "destination",
    "nextKey",
    "expiresAt",
  ])
    if (typeof c[name] !== "string")
      throw new Error("Invalid quantum command field.");
  const command = {
    ...c,
    nonce: fromBase64(c.nonce, 32),
    nextKeyHash: fromBase64(c.nextKeyHash, 32),
  } as QuantumCommand;
  if (encodeCommand(command).length !== COMMAND_BYTES)
    throw new Error("Invalid command encoding.");
  return command;
}
export function quantumMessage(
  program: string,
  config: string,
  domain: Uint8Array,
  command: QuantumCommand,
): Buffer {
  if (domain.length !== 32) throw new Error("Invalid quantum domain.");
  return Buffer.concat([
    new PublicKey(program).toBuffer(),
    new PublicKey(config).toBuffer(),
    Buffer.from(domain),
    encodeCommand(command),
  ]);
}

export function destinationRecoveryMessage(
  planId: string,
  signedCommand: Uint8Array,
  destination: string,
): Uint8Array {
  const authorizationHash = Buffer.from(sha256(signedCommand)).toString("hex");
  return new TextEncoder().encode([
    "Solana Qubit recovery destination proof v1",
    `Wallet: ${destination}`,
    `Recovery request: ${planId}`,
    `Authorization SHA-256: ${authorizationHash}`,
  ].join("\n"));
}

export function destinationRecoveryWalletKey(destination: string): Uint8Array | undefined {
  try {
    const address = new PublicKey(destination);
    if (address.toBase58() !== destination) return;
    const key = address.toBytes();
    const point = ed25519.Point.fromBytes(key);
    if (!point.isSmallOrder() && point.isTorsionFree()) return key;
  } catch {
    // Invalid encodings cannot prove control of a Solana wallet.
  }
}

export function verifyDestinationRecoverySignature(
  signature: Uint8Array,
  message: Uint8Array,
  walletKey: Uint8Array,
): boolean {
  return ed25519.verify(signature, message, walletKey, { zip215: false });
}
