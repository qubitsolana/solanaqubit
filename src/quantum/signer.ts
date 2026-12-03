import { createHash, timingSafeEqual } from "node:crypto";
import { constants } from "node:fs";
import { open, chmod, lstat, realpath } from "node:fs/promises";
import { dirname, isAbsolute } from "node:path";
import {
  createServer,
  request,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { PublicKey } from "@solana/web3.js";
import { Pool } from "pg";
import { RecoveryKey, keyFingerprint, verifyQuantum } from "./crypto.js";
import {
  COMMAND_BYTES,
  WITHDRAW,
  parseCommand,
  quantumMessage,
  type QuantumCommand,
} from "./messages.js";
import type { QuantumOperator } from "./worker.js";
import type { QuantumVault } from "./vault.js";

export type QuantumSigningProfile = {
  programId: string;
  configId: string;
  domain: string;
  assets: string[];
  maxValiditySeconds?: number;
};
export interface WithdrawalAuthorizer {
  authorize(
    message: Uint8Array,
    command: QuantumCommand,
    operatorPublicKey: Uint8Array,
  ): Promise<void>;
}
const same = (a: Uint8Array, b: Uint8Array) =>
  a.length === b.length && timingSafeEqual(a, b);
const hash = (value: Uint8Array) =>
  createHash("sha256").update(value).digest("hex");

export async function readProtectedFile(
  path: string,
  maximum = 16384,
): Promise<Buffer> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await file.stat();
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      stat.size > maximum ||
      (stat.mode & 0o077) !== 0 ||
      (process.getuid && stat.uid !== process.getuid() && stat.uid !== 0)
    )
      throw new Error("Signer secret file must be an owner-only regular file.");
    return await file.readFile();
  } finally {
    await file.close();
  }
}
async function token(path: string): Promise<Buffer> {
  const bytes = await readProtectedFile(path, 256);
  try {
    const value = bytes.toString("utf8").trim();
    if (!/^[a-f0-9]{64}$/.test(value))
      throw new Error(
        "Signer token must contain 32 random bytes encoded as hex.",
      );
    return Buffer.from(value, "hex");
  } finally {
    bytes.fill(0);
  }
}
function profileData(profile: QuantumSigningProfile) {
  if (
    new PublicKey(profile.programId).toBase58() !== profile.programId ||
    new PublicKey(profile.configId).toBase58() !== profile.configId
  )
    throw new Error("Signing profile addresses must be canonical.");
  const domain = Buffer.from(profile.domain, "base64");
  if (
    domain.length !== 32 ||
    domain.toString("base64") !== profile.domain ||
    !profile.assets.length
  )
    throw new Error("Invalid signing profile.");
  const assets = [...new Set(profile.assets)].sort();
  assets.forEach((a) => {
    if (new PublicKey(a).toBase58() !== a)
      throw new Error("Signing profile asset must be canonical.");
  });
  const maxValiditySeconds = profile.maxValiditySeconds ?? 600;
  if (
    !Number.isInteger(maxValiditySeconds) ||
    maxValiditySeconds < 1 ||
    maxValiditySeconds > 900
  )
    throw new Error("Invalid signer validity bound.");
  return {
    programId: profile.programId,
    configId: profile.configId,
    domain: profile.domain,
    assets,
    maxValiditySeconds,
  };
}
export function signingProfileHash(profile: QuantumSigningProfile): string {
  return hash(Buffer.from(JSON.stringify(profileData(profile))));
}

export function validateWithdrawalMessage(
  message: Uint8Array,
  profile: QuantumSigningProfile,
  now = Math.floor(Date.now() / 1000),
): QuantumCommand {
  const p = profileData(profile),
    data = Buffer.from(message);
  if (
    data.length !== 96 + COMMAND_BYTES ||
    !same(data.subarray(0, 32), new PublicKey(p.programId).toBytes()) ||
    !same(data.subarray(32, 64), new PublicKey(p.configId).toBytes()) ||
    !same(data.subarray(64, 96), Buffer.from(p.domain, "base64"))
  )
    throw new Error("Signer rejected message scope.");
  const d = data.subarray(96),
    u64 = (at: number) => d.readBigUInt64LE(at).toString();
  const command: QuantumCommand = {
    kind: d[0]!,
    policy: new PublicKey(d.subarray(1, 33)).toBase58(),
    epoch: u64(33),
    nonce: Uint8Array.from(d.subarray(41, 73)),
    asset: new PublicKey(d.subarray(73, 105)).toBase58(),
    amount: u64(105),
    destination: new PublicKey(d.subarray(113, 145)).toBase58(),
    nextKey: new PublicKey(d.subarray(145, 177)).toBase58(),
    nextKeyHash: Uint8Array.from(d.subarray(177, 209)),
    expiresAt: u64(209),
  };
  if (
    command.kind !== WITHDRAW ||
    BigInt(command.amount) === 0n ||
    !p.assets.includes(command.asset) ||
    !PublicKey.isOnCurve(new PublicKey(command.destination).toBytes()) ||
    PublicKey.isOnCurve(new PublicKey(command.policy).toBytes()) ||
    command.nextKey !== PublicKey.default.toBase58() ||
    command.nextKeyHash.some((x) => x !== 0) ||
    command.nonce.every((x) => x === 0)
  )
    throw new Error("Signer rejected withdrawal fields.");
  const expiry = Number(command.expiresAt);
  if (
    !Number.isSafeInteger(expiry) ||
    expiry <= now ||
    expiry > now + p.maxValiditySeconds
  )
    throw new Error("Signer rejected withdrawal validity.");
  return command;
}

async function jsonBody(
  req: IncomingMessage,
): Promise<Record<string, unknown>> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const value of req) {
    const chunk = Buffer.from(value);
    size += chunk.length;
    if (size > 8192) throw new Error("Request too large");
    chunks.push(chunk);
  }
  const value = JSON.parse(Buffer.concat(chunks).toString());
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).join() !== "message" ||
    typeof value.message !== "string"
  )
    throw new Error("Invalid signing request");
  return value;
}
const respond = (res: ServerResponse, status: number, value: unknown) => {
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(JSON.stringify(value));
};

export async function startQuantumSigner(options: {
  socketPath: string;
  tokenFile: string;
  profile: QuantumSigningProfile;
  key: RecoveryKey;
  authorizer: WithdrawalAuthorizer;
  maxConcurrent?: number;
  socketMode?: 0o600 | 0o660;
}) {
  const { socketPath, tokenFile, profile, key, authorizer } = options;
  if (!isAbsolute(socketPath) || Buffer.byteLength(socketPath) > 100)
    throw new Error("A short absolute Unix socket path is required.");
  const parent = await lstat(dirname(socketPath));
  if (
    !parent.isDirectory() ||
    parent.isSymbolicLink() ||
    (parent.mode & 0o022) !== 0
  )
    throw new Error(
      "Signer socket directory must not be writable by other users.",
    );
  if ((await realpath(dirname(socketPath))) !== dirname(socketPath))
    throw new Error("Signer socket directory must not contain symlinks.");
  const startupToken = await token(tokenFile);
  startupToken.fill(0);
  const descriptor = {
    algorithm: "ML-DSA-44",
    publicKey: Buffer.from(key.publicKey).toString("base64"),
    fingerprint: Buffer.from(keyFingerprint(key.publicKey)).toString("base64"),
    profileHash: signingProfileHash(profile),
  };
  let active = 0,
    closed = false;
  const maxConcurrent = options.maxConcurrent ?? 2;
  if (
    !Number.isInteger(maxConcurrent) ||
    maxConcurrent < 1 ||
    maxConcurrent > 16 ||
    (options.socketMode !== undefined &&
      options.socketMode !== 0o600 &&
      options.socketMode !== 0o660)
  )
    throw new Error(
      "Invalid signing-service concurrency or socket permissions.",
    );
  const server = createServer(async (req, res) => {
    let entered = false;
    try {
      if (closed || req.headers.origin)
        return respond(res, 403, { error: "Signer access denied" });
      const match = /^Bearer ([a-f0-9]{64})$/.exec(
        req.headers.authorization ?? "",
      );
      if (!match)
        return respond(res, 401, { error: "Signer authentication required" });
      const expected = await token(tokenFile),
        provided = Buffer.from(match[1]!, "hex");
      const valid = same(expected, provided);
      expected.fill(0);
      provided.fill(0);
      if (!valid)
        return respond(res, 401, { error: "Signer authentication required" });
      if (req.method === "GET" && req.url === "/v1/public-key")
        return respond(res, 200, descriptor);
      if (req.method !== "POST" || req.url !== "/v1/sign-withdrawal")
        return respond(res, 404, { error: "Unknown signer operation" });
      if (active >= maxConcurrent)
        return respond(res, 429, { error: "Signer is busy" });
      entered = true;
      active++;
      const body = await jsonBody(req),
        encoded = body.message as string,
        message = Buffer.from(encoded, "base64");
      if (message.toString("base64") !== encoded)
        throw new Error("Noncanonical message encoding");
      const command = validateWithdrawalMessage(message, profile);
      let timeout: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          authorizer.authorize(message, command, key.publicKey),
          new Promise<never>((_, reject) => {
            timeout = setTimeout(
              () => reject(new Error("Authorization timed out")),
              10000,
            );
          }),
        ]);
      } finally {
        if (timeout) clearTimeout(timeout);
      }
      // Recheck the wall-clock validity after independent chain/ledger reads.
      validateWithdrawalMessage(message, profile);
      const signature = key.sign(message);
      return respond(res, 200, {
        ...descriptor,
        messageHash: hash(message),
        signature: Buffer.from(signature).toString("base64"),
      });
    } catch {
      return respond(res, 403, { error: "Signer refused the withdrawal" });
    } finally {
      if (entered) active--;
    }
  });
  server.requestTimeout = 15000;
  server.headersTimeout = 5000;
  server.keepAliveTimeout = 1000;
  server.maxConnections = 16;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => {
      server.off("error", reject);
      resolve();
    });
  });
  await chmod(socketPath, options.socketMode ?? 0o600);
  return {
    server,
    publicKey: key.publicKey,
    async close() {
      closed = true;
      await new Promise<void>((resolve) => server.close(() => resolve()));
      key.destroy();
    },
  };
}

export class RemoteQuantumSigner implements QuantumOperator {
  readonly #publicKey: Uint8Array;
  private constructor(
    readonly options: {
      socketPath: string;
      tokenFile: string;
      profile: QuantumSigningProfile;
      publicKey: Uint8Array;
      timeoutMs?: number;
    },
  ) {
    if (!isAbsolute(options.socketPath) || options.publicKey.length !== 1312)
      throw new Error("Invalid remote signer configuration.");
    this.#publicKey = Uint8Array.from(options.publicKey);
    signingProfileHash(options.profile);
  }
  get publicKey(): Uint8Array {
    return Uint8Array.from(this.#publicKey);
  }
  static async connect(options: {
    socketPath: string;
    tokenFile: string;
    profile: QuantumSigningProfile;
    publicKey: Uint8Array;
    timeoutMs?: number;
  }): Promise<RemoteQuantumSigner> {
    const client = new RemoteQuantumSigner(options);
    client.checkDescriptor(await client.call("GET", "/v1/public-key"));
    return client;
  }
  private checkDescriptor(body: any): void {
    if (
      body?.algorithm !== "ML-DSA-44" ||
      body?.publicKey !== Buffer.from(this.#publicKey).toString("base64") ||
      body?.fingerprint !==
        Buffer.from(keyFingerprint(this.#publicKey)).toString("base64") ||
      body?.profileHash !== signingProfileHash(this.options.profile)
    )
      throw new Error("Remote signer identity or scope mismatch.");
  }
  async sign(message: Uint8Array): Promise<Uint8Array> {
    validateWithdrawalMessage(message, this.options.profile);
    const body = await this.call("POST", "/v1/sign-withdrawal", {
      message: Buffer.from(message).toString("base64"),
    });
    this.checkDescriptor(body);
    if (
      body.messageHash !== hash(message) ||
      typeof body.signature !== "string"
    )
      throw new Error("Remote signer returned a mismatched message.");
    const signature = Buffer.from(body.signature, "base64");
    if (
      signature.toString("base64") !== body.signature ||
      !verifyQuantum(this.#publicKey, message, signature)
    )
      throw new Error("Remote signer returned an invalid signature.");
    return signature;
  }
  private async call(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<any> {
    const secret = await token(this.options.tokenFile);
    const authorization = `Bearer ${secret.toString("hex")}`;
    secret.fill(0);
    return new Promise((resolve, reject) => {
      const requestBody = body === undefined ? undefined : JSON.stringify(body);
      const req = request(
        {
          socketPath: this.options.socketPath,
          path,
          method,
          headers: {
            Authorization: authorization,
            "Content-Type": "application/json",
            ...(requestBody
              ? { "Content-Length": Buffer.byteLength(requestBody) }
              : {}),
          },
        },
        (res) => {
          let size = 0;
          const chunks: Buffer[] = [];
          res.on("data", (value) => {
            size += value.length;
            if (size > 16384) {
              res.destroy();
              reject(new Error("Remote signer response is too large."));
            } else chunks.push(value);
          });
          res.on("error", () =>
            reject(new Error("Remote signer is unavailable.")),
          );
          res.on("end", () => {
            if (res.statusCode !== 200)
              return reject(new Error("Remote signer refused the request."));
            try {
              resolve(JSON.parse(Buffer.concat(chunks).toString()));
            } catch {
              reject(new Error("Remote signer response is invalid."));
            }
          });
        },
      );
      req.setTimeout(this.options.timeoutMs ?? 15000, () =>
        req.destroy(new Error("Remote signer timed out.")),
      );
      req.on("error", () => reject(new Error("Remote signer is unavailable.")));
      req.end(requestBody);
    });
  }
}

export type ReservedQuantumWithdrawal = {
  id: string;
  kind: string;
  state: string;
  phase: string;
  owner: string;
  recipient: string;
  mint: string;
  amount: string;
  fee: string;
  reserved: string;
  command: unknown;
  ownerKeyRecord: string;
  ownerSignature: Uint8Array;
};
export interface ReservationReader {
  load(nonce: string): Promise<ReservedQuantumWithdrawal | null>;
}
export class PostgresReservationReader implements ReservationReader {
  readonly pool: Pool;
  constructor(
    connectionString: string,
    readonly schema: string,
    ssl?: { ca: string; rejectUnauthorized: true },
  ) {
    if (!/^[a-z][a-z0-9_]*$/.test(schema))
      throw new Error("Invalid signer ledger schema.");
    const database = new URL(connectionString);
    const socketHost = database.searchParams.get("host");
    const local =
      ["127.0.0.1", "localhost", "[::1]"].includes(database.hostname) ||
      (!database.hostname && socketHost?.startsWith("/"));
    if (
      !["postgres:", "postgresql:"].includes(database.protocol) ||
      (!local && !ssl && database.searchParams.get("sslmode") !== "verify-full")
    )
      throw new Error(
        "Signer database requires a local socket/loopback or verified TLS.",
      );
    this.pool = new Pool({
      connectionString,
      ssl,
      max: 2,
      connectionTimeoutMillis: 3000,
      statement_timeout: 3000,
      options: `-c search_path=${schema} -c default_transaction_read_only=on`,
      application_name: "zer0-quantum-signer",
    });
  }
  async verifyReadOnlyRole(): Promise<void> {
    const role = (
      await this.pool.query(
        "SELECT rolsuper,rolcreaterole,rolcreatedb,rolreplication,rolbypassrls FROM pg_roles WHERE rolname=current_user",
      )
    ).rows[0];
    if (!role || Object.values(role).some(Boolean))
      throw new Error(
        "Signer requires a dedicated unprivileged read-only database role.",
      );
    const schema = (
      await this.pool.query(
        "SELECT has_schema_privilege(current_user,$1,'CREATE') writable",
        [this.schema],
      )
    ).rows[0];
    if (schema.writable)
      throw new Error("Signer database role may not create objects.");
    for (const table of [
      "operations",
      "payout_jobs",
      "quantum_payouts",
      "balances",
    ]) {
      const permissions = (
        await this.pool.query(
          "SELECT has_table_privilege(current_user,$1,'SELECT') readable,has_table_privilege(current_user,$1,'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') writable",
          [`${this.schema}.${table}`],
        )
      ).rows[0];
      if (!permissions.readable || permissions.writable)
        throw new Error("Signer database role must have SELECT-only access.");
    }
  }
  async load(nonce: string): Promise<ReservedQuantumWithdrawal | null> {
    const result = await this.pool.query(
      "SELECT o.id,o.kind,o.state,p.phase,o.owner,o.recipient,o.mint,o.amount,o.fee,b.reserved,q.command,q.owner_key_record,q.owner_signature FROM quantum_payouts q JOIN operations o USING(id) JOIN payout_jobs p USING(id) JOIN balances b ON b.owner=o.owner AND b.mint=o.mint WHERE q.command->>'nonce'=$1 LIMIT 2",
      [nonce],
    );
    if (result.rowCount !== 1) return null;
    const r = result.rows[0];
    return {
      ...r,
      ownerKeyRecord: r.owner_key_record,
      ownerSignature: r.owner_signature,
    };
  }
  async close() {
    await this.pool.end();
  }
}

export class ReservedWithdrawalAuthorizer implements WithdrawalAuthorizer {
  constructor(
    readonly profile: QuantumSigningProfile,
    readonly ledger: ReservationReader,
    readonly chain: Pick<
      QuantumVault,
      "configuration" | "publicKey" | "policyWithContext" | "clockWithContext"
    >,
  ) {}
  async authorize(
    message: Uint8Array,
    command: QuantumCommand,
    operatorPublicKey: Uint8Array,
  ): Promise<void> {
    const config = await this.chain.configuration();
    if (
      !same(config.domain, Buffer.from(this.profile.domain, "base64")) ||
      !same(await this.chain.publicKey(config.operatorKey), operatorPublicKey)
    )
      throw new Error("On-chain signer identity does not match.");
    const [row, policy, clock] = await Promise.all([
      this.ledger.load(Buffer.from(command.nonce).toString("base64")),
      this.chain.policyWithContext(command.policy),
      this.chain.clockWithContext(),
    ]);
    if (
      !row ||
      row.kind !== "withdraw" ||
      row.state !== "pending" ||
      !["reserved", "prepared", "submitted"].includes(row.phase) ||
      row.owner !== command.policy ||
      row.mint !== command.asset ||
      row.recipient !== command.destination ||
      row.amount !== command.amount ||
      BigInt(row.fee) !== 0n ||
      BigInt(row.reserved) < BigInt(command.amount)
    )
      throw new Error("No matching reserved withdrawal exists.");
    if (
      policy.policy.epoch !== command.epoch ||
      policy.policy.keyRecord !== row.ownerKeyRecord ||
      BigInt(clock.unixTimestamp) >= BigInt(command.expiresAt)
    )
      throw new Error("Withdrawal authorization is stale.");
    const stored = parseCommand(row.command);
    if (
      !same(
        quantumMessage(
          this.profile.programId,
          this.profile.configId,
          Buffer.from(this.profile.domain, "base64"),
          stored,
        ),
        message,
      )
    )
      throw new Error("Stored withdrawal differs from signing request.");
    const ownerKey = await this.chain.publicKey(row.ownerKeyRecord);
    if (!verifyQuantum(ownerKey, message, row.ownerSignature))
      throw new Error("Owner post-quantum authorization is invalid.");
  }
}
