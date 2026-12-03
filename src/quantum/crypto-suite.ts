import { ml_dsa44 } from "@noble/post-quantum/ml-dsa.js";
import { slh_dsa_sha2_256s } from "@noble/post-quantum/slh-dsa.js";
import { sha256, sha512 } from "@noble/hashes/sha2.js";
import { PublicKey } from "@solana/web3.js";
import { Buffer } from "buffer";

/** Candidate-only format. No deployed vault accepts these envelopes. */
export const SUITE_VERSION = 2 as const;
export const ML_DSA_44_SUITE = "ML-DSA-44" as const;
export const HYBRID_256S_SUITE = "ML-DSA-44+SLH-DSA-SHA2-256s" as const;
export type QuantumSuiteId = typeof ML_DSA_44_SUITE | typeof HYBRID_256S_SUITE;
const CONTEXT = "Solana zer0 quantum suite v2";
const contextBytes = new TextEncoder().encode(CONTEXT);
const magic = new TextEncoder().encode("Solana zer0 signing transcript\0");
const BACKUP_PREFIX = "zer0-suite-v2";
const MAX_MESSAGE_BYTES = 1024 * 1024;

export type SuiteBinding = Readonly<{
  programId: string;
  configId: string;
  /** Canonical padded base64 of the deployment's 32-byte domain. */
  domain: string;
}>;
export type SuiteVerificationPolicy = Readonly<{
  suite: QuantumSuiteId;
  binding: SuiteBinding;
}>;
type PublicEnvelope = {
  version: 2;
  suite: QuantumSuiteId;
  context: typeof CONTEXT;
  binding: SuiteBinding;
  mlDsa44: string;
  slhDsaSha2_256s?: string;
};
type SignatureEnvelope = {
  version: 2;
  suite: QuantumSuiteId;
  keyId: string;
  mlDsa44: string;
  slhDsaSha2_256s?: string;
};
type BackupEnvelope = {
  version: 2;
  suite: QuantumSuiteId;
  context: typeof CONTEXT;
  binding: SuiteBinding;
  mlDsa44Seed: string;
  slhDsaSha2_256sSeed?: string;
  publicKey: PublicEnvelope;
};

function demand(
  value: unknown,
  message = "Invalid quantum suite envelope.",
): asserts value {
  if (!value) throw new Error(message);
}
function record(value: unknown): Record<string, unknown> {
  demand(value !== null && typeof value === "object" && !Array.isArray(value));
  const proto = Object.getPrototypeOf(value);
  demand(proto === Object.prototype || proto === null);
  return value as Record<string, unknown>;
}
function exactKeys(
  value: Record<string, unknown>,
  keys: readonly string[],
): void {
  demand(
    Object.keys(value).length === keys.length &&
      keys.every((key) => Object.hasOwn(value, key)),
  );
}
function suite(value: unknown): QuantumSuiteId {
  demand(
    value === ML_DSA_44_SUITE || value === HYBRID_256S_SUITE,
    "Unsupported quantum signing suite.",
  );
  return value;
}
function b64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}
function b64u(bytes: Uint8Array): string {
  const copy = Buffer.from(bytes);
  try {
    return copy
      .toString("base64")
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
  } finally {
    copy.fill(0);
  }
}
function fromBase64url(value: string): Buffer {
  const base64 = value.replace(/-/g, "+").replace(/_/g, "/");
  return Buffer.from(
    base64 + "=".repeat((4 - (base64.length % 4)) % 4),
    "base64",
  );
}
function decode(value: unknown, bytes: number, url = false): Uint8Array {
  demand(typeof value === "string");
  const decoded = url ? fromBase64url(value) : Buffer.from(value, "base64");
  try {
    demand(
      decoded.length === bytes &&
        (url ? b64u(decoded) : b64(decoded)) === value,
      "Noncanonical quantum key or signature encoding.",
    );
    return Uint8Array.from(decoded);
  } finally {
    decoded.fill(0);
  }
}
function binding(value: unknown): SuiteBinding {
  const input = record(value);
  exactKeys(input, ["programId", "configId", "domain"]);
  demand(
    typeof input.programId === "string" && typeof input.configId === "string",
  );
  demand(
    new PublicKey(input.programId).toBase58() === input.programId &&
      new PublicKey(input.configId).toBase58() === input.configId,
  );
  decode(input.domain, 32);
  return Object.freeze({
    programId: input.programId,
    configId: input.configId,
    domain: input.domain as string,
  });
}
function sameBinding(a: SuiteBinding, b: SuiteBinding): boolean {
  return (
    a.programId === b.programId &&
    a.configId === b.configId &&
    a.domain === b.domain
  );
}
function checkedPublic(value: unknown): PublicEnvelope {
  const p = record(value),
    id = suite(p.suite),
    hybrid = id === HYBRID_256S_SUITE;
  exactKeys(p, [
    "version",
    "suite",
    "context",
    "binding",
    "mlDsa44",
    ...(hybrid ? ["slhDsaSha2_256s"] : []),
  ]);
  demand(p.version === SUITE_VERSION && p.context === CONTEXT);
  decode(p.mlDsa44, 1312);
  if (hybrid) decode(p.slhDsaSha2_256s, 64);
  return {
    version: SUITE_VERSION,
    suite: id,
    context: CONTEXT,
    binding: binding(p.binding),
    mlDsa44: p.mlDsa44 as string,
    ...(hybrid ? { slhDsaSha2_256s: p.slhDsaSha2_256s as string } : {}),
  };
}
function publicEnvelope(value: string): PublicEnvelope {
  demand(typeof value === "string" && value.length <= 4096);
  const parsed = checkedPublic(JSON.parse(value));
  demand(
    JSON.stringify(parsed) === value,
    "Public key envelope must use canonical encoding.",
  );
  return parsed;
}
function fingerprint(publicKey: PublicEnvelope): string {
  return b64u(sha512(new TextEncoder().encode(JSON.stringify(publicKey))));
}
function framed(bytes: Uint8Array): Uint8Array {
  const out = new Uint8Array(4 + bytes.length);
  new DataView(out.buffer).setUint32(0, bytes.length, false);
  out.set(bytes, 4);
  return out;
}
function concat(parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}
function transcript(p: PublicEnvelope, message: Uint8Array): Uint8Array {
  demand(
    message instanceof Uint8Array && message.length <= MAX_MESSAGE_BYTES,
    "Invalid quantum signing message.",
  );
  return concat([
    magic,
    new Uint8Array([0, SUITE_VERSION]),
    framed(contextBytes),
    framed(new TextEncoder().encode(p.suite)),
    new PublicKey(p.binding.programId).toBytes(),
    new PublicKey(p.binding.configId).toBytes(),
    decode(p.binding.domain, 32),
    framed(decode(p.mlDsa44, 1312)),
    framed(
      p.slhDsaSha2_256s ? decode(p.slhDsaSha2_256s, 64) : new Uint8Array(),
    ),
    framed(message),
  ]);
}

/** A strict verifier must pin the required suite and deployment, never negotiate down. */
export function verifySuite(
  publicKey: string,
  message: Uint8Array,
  signature: string,
  expected: SuiteVerificationPolicy,
): boolean {
  try {
    const p = publicEnvelope(publicKey);
    demand(
      p.suite === suite(expected.suite) &&
        sameBinding(p.binding, binding(expected.binding)),
    );
    demand(typeof signature === "string" && signature.length <= 46000);
    const s = record(JSON.parse(signature)),
      hybrid = p.suite === HYBRID_256S_SUITE;
    exactKeys(s, [
      "version",
      "suite",
      "keyId",
      "mlDsa44",
      ...(hybrid ? ["slhDsaSha2_256s"] : []),
    ]);
    demand(
      s.version === SUITE_VERSION &&
        s.suite === p.suite &&
        s.keyId === fingerprint(p),
    );
    const ml = decode(s.mlDsa44, 2420);
    const slh = hybrid ? decode(s.slhDsaSha2_256s, 29792) : undefined;
    const canonical: SignatureEnvelope = {
      version: SUITE_VERSION,
      suite: p.suite,
      keyId: s.keyId as string,
      mlDsa44: s.mlDsa44 as string,
      ...(hybrid ? { slhDsaSha2_256s: s.slhDsaSha2_256s as string } : {}),
    };
    demand(
      JSON.stringify(canonical) === signature,
      "Signature envelope must use canonical encoding.",
    );
    const bytes = transcript(p, message);
    const mlValid = ml_dsa44.verify(ml, bytes, decode(p.mlDsa44, 1312), {
      context: contextBytes,
    });
    // Hybrid means AND. Missing/invalid components never select the old suite.
    const slhValid =
      !hybrid ||
      slh_dsa_sha2_256s.verify(slh!, bytes, decode(p.slhDsaSha2_256s, 64), {
        context: contextBytes,
      });
    return mlValid && slhValid;
  } catch {
    return false;
  }
}

export function suitePublicKeyId(publicKey: string): string {
  return fingerprint(publicEnvelope(publicKey));
}

/** Secret backup material stays on the caller's device, never in an API. */
export class SuiteRecoveryKey {
  #mlSeed: Uint8Array;
  #mlSecret: Uint8Array = new Uint8Array();
  #slhSeed?: Uint8Array;
  #slhSecret?: Uint8Array;
  #public!: PublicEnvelope;
  #destroyed = false;

  private constructor(
    id: QuantumSuiteId,
    deployment: SuiteBinding,
    mlSeed: Uint8Array,
    slhSeed?: Uint8Array,
  ) {
    this.#mlSeed = Uint8Array.from(mlSeed);
    this.#slhSeed = slhSeed && Uint8Array.from(slhSeed);
    try {
      const ml = ml_dsa44.keygen(this.#mlSeed);
      this.#mlSecret = ml.secretKey;
      const slh =
        id === HYBRID_256S_SUITE
          ? slh_dsa_sha2_256s.keygen(this.#slhSeed!)
          : undefined;
      this.#slhSecret = slh?.secretKey;
      this.#public = {
        version: SUITE_VERSION,
        suite: id,
        context: CONTEXT,
        binding: deployment,
        mlDsa44: b64(ml.publicKey),
        ...(slh ? { slhDsaSha2_256s: b64(slh.publicKey) } : {}),
      };
    } catch (error) {
      this.destroy();
      throw error;
    }
  }

  static generate(
    deployment: SuiteBinding,
    id: QuantumSuiteId = HYBRID_256S_SUITE,
  ): SuiteRecoveryKey {
    const checked = binding(deployment),
      checkedSuite = suite(id);
    // Separate CSPRNG draws, no shared master seed/KDF between algorithm families.
    const mlSeed = globalThis.crypto.getRandomValues(new Uint8Array(32));
    let slhSeed: Uint8Array | undefined;
    try {
      if (checkedSuite === HYBRID_256S_SUITE)
        slhSeed = globalThis.crypto.getRandomValues(new Uint8Array(96));
      return new SuiteRecoveryKey(checkedSuite, checked, mlSeed, slhSeed);
    } finally {
      mlSeed.fill(0);
      slhSeed?.fill(0);
    }
  }

  /** Explicit legacy import only; this does not upgrade or alter an existing policy. */
  static importLegacy(
    recovery: string,
    deployment: SuiteBinding,
  ): SuiteRecoveryKey {
    demand(typeof recovery === "string" && recovery.length <= 128);
    const parts = recovery.split(":");
    demand(
      parts.length === 3 &&
        parts[0] === "zer0-pq-v1" &&
        /^[a-f0-9]{16}$/.test(parts[2]!),
      "Invalid legacy recovery backup.",
    );
    const seed = decode(parts[1], 32, true);
    try {
      demand(
        Buffer.from(sha256(seed).subarray(0, 8)).toString("hex") === parts[2],
        "Legacy recovery checksum differs.",
      );
      return new SuiteRecoveryKey(ML_DSA_44_SUITE, binding(deployment), seed);
    } finally {
      seed.fill(0);
    }
  }

  static import(
    recovery: string,
    expected: SuiteVerificationPolicy,
  ): SuiteRecoveryKey {
    demand(typeof recovery === "string" && recovery.length <= 8192);
    const parts = recovery.split(":");
    demand(
      parts.length === 3 &&
        parts[0] === BACKUP_PREFIX &&
        /^[A-Za-z0-9_-]+$/.test(parts[1]!) &&
        /^[a-f0-9]{32}$/.test(parts[2]!),
      "Invalid quantum suite backup.",
    );
    const raw = fromBase64url(parts[1]!);
    let mlSeed: Uint8Array | undefined,
      slhSeed: Uint8Array | undefined,
      key: SuiteRecoveryKey | undefined;
    try {
      demand(
        b64u(raw) === parts[1] &&
          Buffer.from(sha512(raw).subarray(0, 16)).toString("hex") === parts[2],
        "Quantum suite backup checksum differs.",
      );
      const input = record(JSON.parse(raw.toString("utf8"))),
        id = suite(input.suite),
        hybrid = id === HYBRID_256S_SUITE;
      exactKeys(input, [
        "version",
        "suite",
        "context",
        "binding",
        "mlDsa44Seed",
        ...(hybrid ? ["slhDsaSha2_256sSeed"] : []),
        "publicKey",
      ]);
      demand(input.version === SUITE_VERSION && input.context === CONTEXT);
      const deployment = binding(input.binding);
      demand(
        id === suite(expected.suite) &&
          sameBinding(deployment, binding(expected.binding)),
        "Backup belongs to a different suite or deployment.",
      );
      mlSeed = decode(input.mlDsa44Seed, 32, true);
      slhSeed = hybrid
        ? decode(input.slhDsaSha2_256sSeed, 96, true)
        : undefined;
      const pub = checkedPublic(input.publicKey);
      const canonical: BackupEnvelope = {
        version: SUITE_VERSION,
        suite: id,
        context: CONTEXT,
        binding: deployment,
        mlDsa44Seed: input.mlDsa44Seed as string,
        ...(hybrid
          ? { slhDsaSha2_256sSeed: input.slhDsaSha2_256sSeed as string }
          : {}),
        publicKey: pub,
      };
      demand(
        JSON.stringify(canonical) === raw.toString("utf8"),
        "Backup must use canonical encoding.",
      );
      key = new SuiteRecoveryKey(id, deployment, mlSeed, slhSeed);
      demand(
        key.publicKey === JSON.stringify(pub),
        "Backup public key differs from its recovery seeds.",
      );
      return key;
    } catch (error) {
      key?.destroy();
      throw error;
    } finally {
      raw.fill(0);
      mlSeed?.fill(0);
      slhSeed?.fill(0);
    }
  }

  get publicKey(): string {
    return JSON.stringify(this.#public);
  }
  get suite(): QuantumSuiteId {
    return this.#public.suite;
  }

  export(): string {
    this.assertOpen();
    const envelope: BackupEnvelope = {
      version: SUITE_VERSION,
      suite: this.suite,
      context: CONTEXT,
      binding: this.#public.binding,
      mlDsa44Seed: b64u(this.#mlSeed),
      ...(this.#slhSeed ? { slhDsaSha2_256sSeed: b64u(this.#slhSeed) } : {}),
      publicKey: this.#public,
    };
    const raw = Buffer.from(JSON.stringify(envelope));
    try {
      return `${BACKUP_PREFIX}:${b64u(raw)}:${Buffer.from(sha512(raw).subarray(0, 16)).toString("hex")}`;
    } finally {
      raw.fill(0);
    }
  }

  sign(message: Uint8Array): string {
    this.assertOpen();
    const bytes = transcript(this.#public, message);
    const ml = ml_dsa44.sign(bytes, this.#mlSecret, { context: contextBytes });
    const slh = this.#slhSecret
      ? slh_dsa_sha2_256s.sign(bytes, this.#slhSecret, {
          context: contextBytes,
        })
      : undefined;
    const envelope: SignatureEnvelope = {
      version: SUITE_VERSION,
      suite: this.suite,
      keyId: fingerprint(this.#public),
      mlDsa44: b64(ml),
      ...(slh ? { slhDsaSha2_256s: b64(slh) } : {}),
    };
    return JSON.stringify(envelope);
  }

  destroy(): void {
    this.#mlSeed.fill(0);
    this.#mlSecret.fill(0);
    this.#slhSeed?.fill(0);
    this.#slhSecret?.fill(0);
    this.#destroyed = true;
  }
  private assertOpen(): void {
    demand(!this.#destroyed, "The quantum suite key has been locked.");
  }
}

export function suiteSizes(id: QuantumSuiteId) {
  const hybrid = suite(id) === HYBRID_256S_SUITE;
  return Object.freeze({
    mlDsa44: Object.freeze({
      seed: 32,
      publicKey: 1312,
      secretKey: 2560,
      signature: 2420,
    }),
    slhDsaSha2_256s: hybrid
      ? Object.freeze({
          seed: 96,
          publicKey: 64,
          secretKey: 128,
          signature: 29792,
        })
      : null,
    totalSeed: hybrid ? 128 : 32,
    totalPublicKey: hybrid ? 1376 : 1312,
    totalSecretKey: hybrid ? 2688 : 2560,
    totalSignature: hybrid ? 32212 : 2420,
  });
}
