import {
  createPublicKey,
  randomBytes,
  randomUUID,
  verify,
  type KeyObject,
} from "node:crypto";
import { PublicKey } from "@solana/web3.js";
import { SignJWT, jwtVerify } from "jose";
import { Database } from "./database.js";
import { Fault, wallet } from "./domain.js";
import { signatureBytes } from "./encoding.js";

export function verifyWallet(
  owner: string,
  message: string | Uint8Array,
  signature: string,
): boolean {
  try {
    const bytes = signatureBytes(signature);
    const key = createPublicKey({
      key: Buffer.concat([
        Buffer.from("302a300506032b6570032100", "hex"),
        new PublicKey(owner).toBuffer(),
      ]),
      format: "der",
      type: "spki",
    });
    const payload = typeof message === "string" ? Buffer.from(message, "utf8") : message;
    return verify(null, payload, key, bytes);
  } catch {
    return false;
  }
}
export class Authentication {
  constructor(
    readonly db: Database,
    readonly signingKey: KeyObject,
    readonly verificationKey: KeyObject,
    readonly domain: string,
    readonly audience = "solana0-app",
  ) {
    if (!/^[a-z0-9][a-z0-9.-]*(?::[0-9]+)?$/.test(domain))
      throw new Error("Invalid authentication domain");
  }
  async challenge(owner: string): Promise<{
    nonce: string;
    message: string;
    expiresAt: string;
    expires_at: string;
    pubkey: string;
  }> {
    wallet(owner);
    const nonce = randomBytes(24).toString("hex");
    const expiresAt = new Date(Date.now() + 300000).toISOString();
    const message = `${this.domain} wants you to sign in with your Solana account:\n${owner}\n\nSign in to Solana zer0. This does not send a transaction or authorize a payment.\n\nURI: https://${this.domain}\nVersion: 1\nNonce: ${nonce}\nExpiration Time: ${expiresAt}`;
    await this.db.atomic(async (tx) => {
      await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1,1))", [
        owner,
      ]);
      await tx.query("DELETE FROM wallet_challenges WHERE expires_at<now()");
      const r = await tx.query(
        "SELECT count(*)::int n FROM wallet_challenges WHERE owner=$1 AND consumed_at IS NULL",
        [owner],
      );
      if (r.rows[0].n >= 5)
        throw new Fault(
          "rate_limited",
          "Too many pending sign-in requests. Wait for them to expire.",
          429,
        );
      await tx.query(
        "INSERT INTO wallet_challenges(nonce,owner,message,expires_at) VALUES($1,$2,$3,$4)",
        [nonce, owner, message, expiresAt],
      );
    });
    return { nonce, message, expiresAt, expires_at: expiresAt, pubkey: owner };
  }
  async login(
    owner: string,
    nonce: string,
    signature: string,
  ): Promise<{ token: string }> {
    wallet(owner);
    if (!/^[a-f0-9]{48}$/.test(nonce))
      throw new Fault("invalid_challenge", "Invalid sign-in request.", 401);
    const id = randomUUID();
    const expires = new Date(Date.now() + 86400000);
    await this.db.atomic(async (tx) => {
      const r = await tx.query(
        "SELECT * FROM wallet_challenges WHERE nonce=$1 AND owner=$2 FOR UPDATE",
        [nonce, owner],
      );
      const c = r.rows[0];
      if (
        !c ||
        c.consumed_at ||
        new Date(c.expires_at).getTime() <= Date.now() ||
        !verifyWallet(owner, c.message, signature)
      )
        throw new Fault(
          "invalid_challenge",
          "The sign-in request expired, was used, or has an invalid signature.",
          401,
        );
      await tx.query(
        "UPDATE wallet_challenges SET consumed_at=now() WHERE nonce=$1",
        [nonce],
      );
      await tx.query(
        "INSERT INTO sessions(id,owner,expires_at) VALUES($1,$2,$3)",
        [id, owner, expires],
      );
    });
    const token = await new SignJWT({ role: "user", wallet: owner })
      .setProtectedHeader({ alg: "EdDSA", typ: "JWT" })
      .setSubject(owner)
      .setJti(id)
      .setIssuer(`https://${this.domain}`)
      .setAudience(this.audience)
      .setIssuedAt()
      .setExpirationTime(Math.floor(expires.getTime() / 1000))
      .sign(this.signingKey);
    return { token };
  }
  async authenticate(token: string): Promise<{ owner: string; id: string }> {
    try {
      if (token.length > 4096) throw new Error();
      const { payload } = await jwtVerify(token, this.verificationKey, {
        algorithms: ["EdDSA"],
        issuer: `https://${this.domain}`,
        audience: this.audience,
        requiredClaims: ["sub", "jti", "iat", "exp"],
        clockTolerance: 0,
      });
      if (
        typeof payload.sub !== "string" ||
        typeof payload.jti !== "string" ||
        payload.role !== "user"
      )
        throw new Error();
      const r = await this.db.pool.query(
        "SELECT owner FROM sessions WHERE id=$1 AND owner=$2 AND revoked_at IS NULL AND expires_at>now()",
        [payload.jti, payload.sub],
      );
      if (!r.rowCount) throw new Error();
      return { owner: payload.sub, id: payload.jti };
    } catch {
      throw new Fault("unauthorized", "Sign in with your wallet.", 401);
    }
  }
  async logout(id: string): Promise<void> {
    await this.db.pool.query(
      "UPDATE sessions SET revoked_at=now() WHERE id=$1",
      [id],
    );
  }
}
