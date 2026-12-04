import assert from "node:assert/strict";
import { test } from "node:test";
import { PublicKey } from "@solana/web3.js";
import {
  decodeCommand,
  encodeCommand,
  MIGRATE,
  type QuantumCommand,
} from "../src/quantum/messages.js";
import {
  decodeMigrationTarget,
  encodeMigrationTarget,
  migrationTargetHash,
  type MigrationTarget,
} from "../src/quantum/migration.js";

const key = (byte: number) => new PublicKey(Buffer.alloc(32, byte)).toBase58();
const target: MigrationTarget = {
  program: key(1),
  config: key(2),
  policy: key(3),
  vault: key(4),
  codeHash: Buffer.alloc(32, 5),
  stateHash: Buffer.alloc(32, 6),
  keyFingerprint: Buffer.alloc(32, 7),
  codeLength: 0xffffffff,
  protocolVersion: 0xffff,
  suiteId: 0xffff,
};
const command: QuantumCommand = {
  kind: MIGRATE,
  policy: key(8),
  epoch: "18446744073709551615",
  nonce: Buffer.alloc(32, 9),
  asset: key(10),
  amount: "18446744073709551615",
  destination: target.vault,
  nextKey: target.program,
  nextKeyHash: migrationTargetHash(target),
  expiresAt: "9223372036854775807",
};

test("the reviewed command decoder preserves exact u64 atoms and signed-clock expiry", () => {
  const encoded = encodeCommand(command);
  const decoded = decodeCommand(encoded);
  assert.deepEqual(decoded, command);
  assert.deepEqual(encodeCommand(decoded), encoded);
  encoded.fill(0);
  assert.deepEqual(decoded, command);
});

test("the reviewed command decoder rejects invalid wire length, kind and expiry", () => {
  const encoded = encodeCommand(command);
  assert.throws(() => decodeCommand(encoded.subarray(1)), /byte length/);
  assert.throws(() => decodeCommand(Buffer.concat([encoded, Buffer.alloc(1)])), /byte length/);
  const invalidKind = Buffer.from(encoded);
  invalidKind[0] = 255;
  assert.throws(() => decodeCommand(invalidKind), /Invalid quantum command/);
  encoded.writeBigUInt64LE(0x8000000000000000n, 209);
  assert.throws(() => decodeCommand(encoded), /Invalid expiry/);
});

test("the reviewed target decoder preserves the commitment and maximum field widths", () => {
  const encoded = encodeMigrationTarget(target);
  const decoded = decodeMigrationTarget(encoded);
  assert.deepEqual(decoded, target);
  assert.deepEqual(encodeMigrationTarget(decoded), encoded);
  assert.deepEqual(migrationTargetHash(decoded), command.nextKeyHash);
  encoded.fill(0);
  assert.deepEqual(decoded, target);
});

test("the reviewed target decoder rejects invalid wire lengths and missing commitments", () => {
  const encoded = encodeMigrationTarget(target);
  assert.throws(() => decodeMigrationTarget(encoded.subarray(1)), /byte length/);
  assert.throws(() => decodeMigrationTarget(Buffer.concat([encoded, Buffer.alloc(1)])), /byte length/);
  for (const [start, end] of [[224, 228], [228, 230], [230, 232]]) {
    const invalidSize = Buffer.from(encoded).fill(0, start, end);
    assert.throws(() => decodeMigrationTarget(invalidSize), /Invalid migration version or code length/);
  }
  encoded.fill(0, 192, 224);
  assert.throws(() => decodeMigrationTarget(encoded), /Missing destination key fingerprint/);
});
