import { ml_dsa44 } from "@noble/post-quantum/ml-dsa.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { Buffer } from "buffer";

export const PQ_CONTEXT = new TextEncoder().encode("Solana zer0 quantum v1");
export const PQ_PUBLIC_KEY_BYTES = 1312;
export const PQ_SIGNATURE_BYTES = 2420;

function equal(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let different = 0;
  for (let i = 0; i < a.length; i++) different |= a[i]! ^ b[i]!;
  return different === 0;
}

function base64url(bytes: Uint8Array): string {
  return Buffer.from(bytes)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}
function fromBase64url(value: string): Uint8Array {
  const base64 = value.replace(/-/g, "+").replace(/_/g, "/");
  return Uint8Array.from(
    Buffer.from(base64 + "=".repeat((4 - (base64.length % 4)) % 4), "base64"),
  );
}

/** Recovery material stays in the caller's device. Never send it to an API. */
export class RecoveryKey {
  #seed: Uint8Array;
  #secret: Uint8Array;
  #publicKey: Uint8Array;
  #destroyed = false;

  private constructor(seed: Uint8Array) {
    this.#seed = Uint8Array.from(seed);
    const pair = ml_dsa44.keygen(this.#seed);
    this.#secret = pair.secretKey;
    this.#publicKey = pair.publicKey;
  }

  get publicKey(): Uint8Array {
    return Uint8Array.from(this.#publicKey);
  }

  get locked(): boolean {
    return this.#destroyed;
  }

  static generate(): RecoveryKey {
    const seed = globalThis.crypto.getRandomValues(new Uint8Array(32));
    try {
      return new RecoveryKey(seed);
    } finally {
      seed.fill(0);
    }
  }

  static import(recovery: string): RecoveryKey {
    const parts = recovery.trim().split(":");
    if (
      parts.length !== 3 ||
      parts[0] !== "zer0-pq-v1" ||
      !/^[A-Za-z0-9_-]{43}$/.test(parts[1]!) ||
      !/^[a-f0-9]{16}$/.test(parts[2]!)
    )
      throw new Error("This is not a zer0 recovery key.");
    const seed = fromBase64url(parts[1]!);
    try {
      if (
        seed.length !== 32 ||
        base64url(seed) !== parts[1] ||
        !equal(sha256(seed).subarray(0, 8), Buffer.from(parts[2]!, "hex"))
      )
        throw new Error("The recovery key checksum does not match.");
      return new RecoveryKey(seed);
    } finally {
      seed.fill(0);
    }
  }

  export(): string {
    this.assertOpen();
    return `zer0-pq-v1:${base64url(this.#seed)}:${Buffer.from(sha256(this.#seed).subarray(0, 8)).toString("hex")}`;
  }

  sign(message: Uint8Array): Uint8Array {
    this.assertOpen();
    return ml_dsa44.sign(message, this.#secret, { context: PQ_CONTEXT });
  }

  destroy(): void {
    this.#seed.fill(0);
    this.#secret.fill(0);
    this.#destroyed = true;
  }

  private assertOpen(): void {
    if (this.#destroyed) throw new Error("The zer0 key has been locked.");
  }
}

export function verifyQuantum(
  publicKey: Uint8Array,
  message: Uint8Array,
  signature: Uint8Array,
): boolean {
  if (
    publicKey.length !== PQ_PUBLIC_KEY_BYTES ||
    signature.length !== PQ_SIGNATURE_BYTES
  )
    return false;
  try {
    return ml_dsa44.verify(signature, message, publicKey, {
      context: PQ_CONTEXT,
    });
  } catch {
    return false;
  }
}

export function keyFingerprint(publicKey: Uint8Array): Uint8Array {
  if (publicKey.length !== PQ_PUBLIC_KEY_BYTES)
    throw new Error("Invalid ML-DSA-44 public key.");
  return sha256(publicKey);
}
