import { writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { RecoveryKey, keyFingerprint } from "./crypto.js";
import {
  readProtectedFile,
  signingProfileHash,
  type QuantumSigningProfile,
} from "./signer.js";

export type TransitSealOptions = {
  address: string;
  keyName: string;
  tokenFile: string;
};
type Envelope = {
  version: 1;
  algorithm: "ML-DSA-44";
  ciphertext: string;
  publicKey: string;
  fingerprint: string;
  profileHash: string;
};
function transitUrl(
  options: TransitSealOptions,
  action: "encrypt" | "decrypt",
): string {
  const url = new URL(options.address);
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.pathname !== "/" && url.pathname !== "") ||
    !/^https?:$/.test(url.protocol) ||
    (url.protocol !== "https:" &&
      !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) ||
    !/^[a-zA-Z0-9_-]+$/.test(options.keyName)
  )
    throw new Error("Invalid Vault Transit endpoint.");
  return `${url.origin}/v1/transit/${action}/${options.keyName}`;
}
async function call(
  options: TransitSealOptions,
  action: "encrypt" | "decrypt",
  payload: unknown,
): Promise<any> {
  const url = new URL(transitUrl(options, action));
  const raw = await readProtectedFile(options.tokenFile, 8192),
    token = raw.toString("utf8").trim();
  raw.fill(0);
  if (!token || /[^\x21-\x7e]/.test(token))
    throw new Error("Vault token is unavailable.");
  const body = Buffer.from(JSON.stringify(payload));
  const text = await new Promise<string>((resolve, reject) => {
    let settled = false;
    const finish = (error?: Error, result?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      if (error) reject(error);
      else resolve(result!);
    };
    // Use Node's native HTTP parser: fetch/undici can require WebAssembly in
    // supported Node builds, whereas the signer intentionally runs --jitless.
    const request = (url.protocol === "https:" ? httpsRequest : httpRequest)(
      url,
      {
        method: "POST",
        agent: false,
        rejectUnauthorized: true,
        headers: {
          "Content-Type": "application/json",
          "Content-Length": body.length,
          "X-Vault-Token": token,
        },
      },
      (response) => {
        if (
          !response.statusCode ||
          response.statusCode < 200 ||
          response.statusCode >= 300
        ) {
          finish(new Error("Vault Transit refused the key operation."));
          response.destroy();
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        response.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > 16384) {
            finish(
              new Error("Vault Transit response exceeds the supported size."),
            );
            response.destroy();
          } else {
            chunks.push(chunk);
          }
        });
        response.on("end", () =>
          finish(undefined, Buffer.concat(chunks).toString("utf8")),
        );
        response.on("aborted", () =>
          finish(new Error("Vault Transit response was interrupted.")),
        );
        response.on("error", () =>
          finish(new Error("Vault Transit response was interrupted.")),
        );
      },
    );
    const deadline = setTimeout(() => {
      finish(new Error("Vault Transit request timed out."));
      request.destroy();
    }, 10000);
    request.on("error", () =>
      finish(new Error("Vault Transit request failed.")),
    );
    request.end(body);
  }).finally(() => body.fill(0));
  try {
    return JSON.parse(text).data;
  } catch {
    throw new Error("Vault Transit returned an invalid response.");
  }
}

/** Run only in the signer provisioning process. No plaintext key file is written. */
export async function sealQuantumOperator(
  key: RecoveryKey,
  file: string,
  profile: QuantumSigningProfile,
  options: TransitSealOptions,
): Promise<{ publicKey: string; fingerprint: string }> {
  const plaintext = Buffer.from(
    JSON.stringify({
      version: 1,
      algorithm: "ML-DSA-44",
      profileHash: signingProfileHash(profile),
      recoveryKey: key.export(),
    }),
  );
  try {
    const data = await call(options, "encrypt", {
      plaintext: plaintext.toString("base64"),
    });
    if (
      typeof data?.ciphertext !== "string" ||
      !/^vault:v[0-9]+:[A-Za-z0-9+/=]+$/.test(data.ciphertext)
    )
      throw new Error("Vault did not return a sealed key.");
    const envelope: Envelope = {
      version: 1,
      algorithm: "ML-DSA-44",
      ciphertext: data.ciphertext,
      publicKey: Buffer.from(key.publicKey).toString("base64"),
      fingerprint: Buffer.from(keyFingerprint(key.publicKey)).toString(
        "base64",
      ),
      profileHash: signingProfileHash(profile),
    };
    await writeFile(file, JSON.stringify(envelope) + "\n", {
      flag: "wx",
      mode: 0o600,
    });
    return { publicKey: envelope.publicKey, fingerprint: envelope.fingerprint };
  } finally {
    plaintext.fill(0);
  }
}

/** The decrypted key exists only in this process until destroy()/service shutdown. */
export async function unsealQuantumOperator(
  file: string,
  profile: QuantumSigningProfile,
  options: TransitSealOptions,
): Promise<RecoveryKey> {
  const raw = await readProtectedFile(file, 16384);
  let envelope: Envelope;
  try {
    envelope = JSON.parse(raw.toString());
  } catch {
    throw new Error("Sealed operator key is unreadable.");
  } finally {
    raw.fill(0);
  }
  if (
    envelope.version !== 1 ||
    envelope.algorithm !== "ML-DSA-44" ||
    envelope.profileHash !== signingProfileHash(profile) ||
    !/^vault:v[0-9]+:[A-Za-z0-9+/=]+$/.test(envelope.ciphertext)
  )
    throw new Error("Sealed operator key does not match this signing profile.");
  const data = await call(options, "decrypt", {
    ciphertext: envelope.ciphertext,
  });
  if (typeof data?.plaintext !== "string")
    throw new Error("Vault did not unseal the key.");
  const plaintext = Buffer.from(data.plaintext, "base64");
  let key: RecoveryKey | undefined;
  try {
    if (plaintext.length > 2048)
      throw new Error("Unsealed key exceeds the expected size.");
    const sealed = JSON.parse(plaintext.toString("utf8"));
    if (
      sealed.version !== 1 ||
      sealed.algorithm !== "ML-DSA-44" ||
      sealed.profileHash !== signingProfileHash(profile) ||
      typeof sealed.recoveryKey !== "string"
    )
      throw new Error("Unsealed key belongs to a different signing profile.");
    key = RecoveryKey.import(sealed.recoveryKey);
    if (
      Buffer.from(key.publicKey).toString("base64") !== envelope.publicKey ||
      Buffer.from(keyFingerprint(key.publicKey)).toString("base64") !==
        envelope.fingerprint
    )
      throw new Error("Unsealed operator key fingerprint does not match.");
    return key;
  } catch (error) {
    key?.destroy();
    throw error;
  } finally {
    plaintext.fill(0);
  }
}
