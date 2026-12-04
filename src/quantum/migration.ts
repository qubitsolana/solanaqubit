import { createHash } from "node:crypto";
import {
  PublicKey,
  SystemProgram,
  TransactionInstruction,
} from "@solana/web3.js";
import { MIGRATE, SOL_ASSET, type QuantumCommand } from "./messages.js";
import { type QuantumVault } from "./vault.js";
import { discriminator, TOKEN_PROGRAM, tokenAddress } from "../vault.js";

export type MigrationTarget = {
  program: string;
  config: string;
  policy: string;
  vault: string;
  codeHash: Uint8Array;
  stateHash: Uint8Array;
  keyFingerprint: Uint8Array;
  codeLength: number;
  protocolVersion: number;
  suiteId: number;
};
export const MIGRATION_TARGET_BYTES = 232;
const hash = (b: Uint8Array) => createHash("sha256").update(b).digest();
export function migrationStateHash(
  config: Uint8Array,
  policy: Uint8Array,
): Buffer {
  if (config.length > 65536 || policy.length > 65536)
    throw new Error("Migration state exceeds bounds");
  return hash(
    Buffer.concat([
      Buffer.from("Solana zer0 migration target state v1"),
      hash(config),
      hash(policy),
    ]),
  );
}
export function encodeMigrationTarget(target: MigrationTarget): Buffer {
  const n = Buffer.alloc(8);
  if (
    !Number.isInteger(target.codeLength) ||
    target.codeLength < 1 ||
    target.codeLength > 0xffffffff ||
    !Number.isInteger(target.protocolVersion) ||
    target.protocolVersion < 2 ||
    target.protocolVersion > 65535 ||
    !Number.isInteger(target.suiteId) ||
    target.suiteId < 1 ||
    target.suiteId > 65535
  )
    throw new Error("Invalid migration version or code length");
  for (const b of [target.codeHash, target.stateHash, target.keyFingerprint])
    if (b.length !== 32) throw new Error("Invalid migration fingerprint");
  if (target.keyFingerprint.every((x) => x === 0))
    throw new Error("Missing destination key fingerprint");
  n.writeUInt32LE(target.codeLength);
  n.writeUInt16LE(target.protocolVersion, 4);
  n.writeUInt16LE(target.suiteId, 6);
  return Buffer.concat([
    ...[target.program, target.config, target.policy, target.vault].map((x) =>
      new PublicKey(x).toBuffer(),
    ),
    Buffer.from(target.codeHash),
    Buffer.from(target.stateHash),
    Buffer.from(target.keyFingerprint),
    n,
  ]);
}
export function decodeMigrationTarget(bytes: Uint8Array): MigrationTarget {
  if (!(bytes instanceof Uint8Array) || bytes.length !== MIGRATION_TARGET_BYTES)
    throw new Error("Invalid migration target byte length.");
  const data = Buffer.from(bytes);
  const target = {
    program: new PublicKey(data.subarray(0, 32)).toBase58(),
    config: new PublicKey(data.subarray(32, 64)).toBase58(),
    policy: new PublicKey(data.subarray(64, 96)).toBase58(),
    vault: new PublicKey(data.subarray(96, 128)).toBase58(),
    codeHash: data.subarray(128, 160),
    stateHash: data.subarray(160, 192),
    keyFingerprint: data.subarray(192, 224),
    codeLength: data.readUInt32LE(224),
    protocolVersion: data.readUInt16LE(228),
    suiteId: data.readUInt16LE(230),
  };
  if (!encodeMigrationTarget(target).equals(data))
    throw new Error("Noncanonical migration target encoding.");
  return target;
}
export function migrationTargetHash(target: MigrationTarget): Buffer {
  return hash(encodeMigrationTarget(target));
}
export function migrationInstruction(
  vault: Pick<QuantumVault, "payer" | "program" | "config" | "solPool" | "receiptAddress">,
  command: QuantumCommand,
  ownerProof: PublicKey,
  operatorProof: PublicKey,
  target: MigrationTarget,
): TransactionInstruction {
  if (
    command.kind !== MIGRATE ||
    command.destination !== target.vault ||
    command.nextKey !== target.program ||
    !Buffer.from(command.nextKeyHash).equals(migrationTargetHash(target))
  )
    throw new Error("Migration target differs from the owner-approved command");
  const m = (pubkey: PublicKey, isWritable = false, isSigner = false) => ({
    pubkey,
    isWritable,
    isSigner,
  });
  const program = new PublicKey(target.program),
    config = new PublicKey(target.config),
    policy = new PublicKey(target.policy);
  const [programData] = PublicKey.findProgramAddressSync(
    [program.toBuffer()],
    new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111"),
  );
  const head = [
    m(vault.payer, true, true),
    m(vault.config),
    m(new PublicKey(command.policy)),
    m(ownerProof, true),
    m(operatorProof, true),
  ];
  const targetAccounts = [
    m(program),
    m(programData),
    m(config),
    m(policy),
    m(new PublicKey(target.vault), true),
    m(vault.receiptAddress(command.nonce, "out"), true),
  ];
  return new TransactionInstruction({
    programId: vault.program,
    keys:
      command.asset === SOL_ASSET
        ? [
            ...head,
            m(vault.solPool(), true),
            ...targetAccounts,
            m(SystemProgram.programId),
          ]
        : [
            ...head,
            m(new PublicKey(command.asset)),
            m(tokenAddress(vault.config, new PublicKey(command.asset)), true),
            ...targetAccounts,
            m(TOKEN_PROGRAM),
            m(SystemProgram.programId),
          ],
    data: Buffer.concat([
      discriminator(
        "global",
        command.asset === SOL_ASSET ? "migrate_sol" : "migrate_token",
      ),
      encodeMigrationTarget(target),
    ]),
  });
}
