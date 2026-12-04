import { createHash, randomBytes, randomUUID } from "node:crypto";
import { Keypair, PublicKey, Transaction } from "@solana/web3.js";
import { Database, type AdvisoryLockScope, type Tx } from "../database.js";
import { assertRecordedDeposit, Ledger } from "../ledger.js";
import { Fault, amount, wallet, type Command, type Operation } from "../domain.js";
import { decode58 } from "../encoding.js";
import { assertSolanaGenesis } from "../network.js";
import { encode58 } from "../vault.js";
import { keyFingerprint, verifyQuantum } from "./crypto.js";
import {
  REGISTER,
  RECOVER,
  WITHDRAW,
  SOL_ASSET,
  destinationRecoveryMessage,
  destinationRecoveryWalletKey,
  quantumMessage,
  verifyDestinationRecoverySignature,
  type QuantumCommand,
} from "./messages.js";
import { assertProtectedSplPayoutDestination, unverifiedSplPayoutDestination } from "./payout-destination.js";
import { UnverifiedQuantumPolicyError, type QuantumPolicy, type QuantumVault } from "./vault.js";
import type { QuantumSponsorship } from "./sponsor.js";
import {
  isVerifiedQuantumRelease,
  type QuantumReleaseReport,
} from "./release-preflight.js";

export type QuantumAsset = { mint: string; symbol: string; decimals: number };
export type StoredCommand = Omit<QuantumCommand, "nonce" | "nextKeyHash"> & {
  nonce: string;
  nextKeyHash: string;
};
type StoredPlanCommand = StoredCommand | {
  command: StoredCommand;
  destinationProofRequired: true;
};
type PaymentIntentDetails = {
  id: string;
  policy: string;
} & (
  | { action: "send"; payload: { recipient: string; asset: string; amountAtoms: string } }
  | { action: "withdraw"; payload: StoredCommand }
);
type PaymentIntent = PaymentIntentDetails & {
  epoch: string;
  message: Buffer;
  consumed_at: Date | null;
  operation_id: string | null;
  has_operation: boolean;
  closed_at: Date | null;
  expired: boolean;
};
type PaymentStatus = { id: string; policy: string; wallet: string; epoch: string } & (
  | { state: "open" | "expired" | "revoked" }
  | { state: "recorded"; operation: Omit<Operation, "signature" | "settlementSignature"> }
);
type DepositReference = {
  signature: string;
  policy: string;
  receipt: string;
  asset: string;
  payer: string;
  amountAtoms: string;
};
type RecordedDeposit = DepositReference & {
  recordedEpoch: string;
  recordedAt: Date;
};
type DepositAttempt = RecordedDeposit & { nonceHash: Buffer; messageHash: Buffer };

const recordedDepositColumns = `signature,policy,receipt,mint AS asset,payer,amount AS "amountAtoms",
                                recorded_epoch AS "recordedEpoch",recorded_at AS "recordedAt"`;
const depositAttemptColumns = `${recordedDepositColumns},nonce_hash AS "nonceHash",message_hash AS "messageHash"`;

export const QUANTUM_SCHEMA_VERSIONS = [1, 2, 3, 4, 21] as const;
export const QUANTUM_DEPOSIT_HISTORY_SCHEMA_VERSIONS = [...QUANTUM_SCHEMA_VERSIONS, 23] as const;

function depositHash(bytes: Uint8Array): Buffer {
  return createHash("sha256").update(bytes).digest();
}

function publicRecordedDeposit(row: RecordedDeposit) {
  const { signature, policy, receipt, asset, payer, amountAtoms, recordedEpoch, recordedAt } = row;
  return { signature, policy, receipt, asset, payer, amountAtoms, recordedEpoch, recordedAt: recordedAt.toISOString() };
}

function paymentIntentId(id: unknown): string {
  if (typeof id !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id))
    throw new Fault("invalid_intent", "Invalid payment request.");
  return id;
}

function intentCommand(intent: PaymentIntentDetails): Command {
  return {
    id: intent.id,
    owner: intent.policy,
    mint: intent.payload.asset,
    recipient: intent.action === "send" ? intent.payload.recipient : intent.payload.destination,
    amount: intent.action === "send" ? intent.payload.amountAtoms : intent.payload.amount,
  };
}

function intentWasRecorded(intent: PaymentIntent): boolean {
  if (intent.consumed_at === null && intent.operation_id === null && !intent.has_operation)
    return false;
  if (intent.consumed_at === null || intent.operation_id !== intent.id || !intent.has_operation)
    throw new Error("Protected payment intent and operation do not match.");
  return true;
}

function readPlanCommand(stored: StoredPlanCommand) {
  return "command" in stored
    ? stored
    : { command: stored, destinationProofRequired: false };
}

export const storeCommand = (c: QuantumCommand): StoredCommand => ({
  ...c,
  nonce: Buffer.from(c.nonce).toString("base64"),
  nextKeyHash: Buffer.from(c.nextKeyHash).toString("base64"),
});
export const loadCommand = (c: StoredCommand): QuantumCommand => ({
  ...c,
  nonce: bytes(c.nonce, 32, "nonce"),
  nextKeyHash: bytes(c.nextKeyHash, 32, "key fingerprint"),
});
export function bytes(value: unknown, length: number, name = "value"): Buffer {
  if (typeof value !== "string" || value.length > Math.ceil(length / 3) * 4 + 4)
    throw new Fault("invalid_encoding", `Invalid ${name}.`);
  const decoded = Buffer.from(value, "base64");
  if (decoded.length !== length || decoded.toString("base64") !== value)
    throw new Fault("invalid_encoding", `Invalid ${name}.`);
  return decoded;
}
function destinationProofKey(address: string): Uint8Array {
  const key = destinationRecoveryWalletKey(address);
  if (!key)
    throw new Fault("invalid_destination_wallet", "Choose a Solana wallet that can sign a message.");
  return key;
}

export function policyIdentity(value: unknown): string {
  if (typeof value !== "string")
    throw new Fault("invalid_policy", "Invalid quantum account.");
  try {
    const key = new PublicKey(value);
    if (key.toBase58() !== value) throw new Error();
    return value;
  } catch {
    throw new Fault("invalid_policy", "Invalid quantum account.");
  }
}
export type QuantumRail = Pick<
  QuantumVault,
  | "program"
  | "config"
  | "payer"
  | "connection"
  | "policyAddress"
  | "createKey"
  | "publicKey"
  | "configuration"
  | "policy"
  | "proof"
  | "register"
  | "recover"
  | "receipt"
  | "receiptAddress"
  | "depositInstruction"
  | "withdrawInstruction"
  | "submit"
  | "findReceipt"
  | "policyWithContext"
  | "clockWithContext"
>;
export type QuantumSession = {
  policy: string;
  wallet: string;
  epoch: string;
  keyRecord: string;
  publicKey: Uint8Array;
};

function matchesFinalizedPlan(
  state: QuantumSession,
  kind: "enroll" | "recover",
  command: QuantumCommand,
): boolean {
  const expectedEpoch = (BigInt(command.epoch) + (kind === "recover" ? 1n : 0n)).toString();
  return command.kind === (kind === "recover" ? RECOVER : REGISTER) &&
    state.policy === command.policy &&
    state.wallet === command.destination &&
    state.keyRecord === command.nextKey &&
    state.epoch === expectedEpoch &&
    Buffer.from(keyFingerprint(state.publicKey)).equals(command.nextKeyHash);
}

export class QuantumService {
  readonly ledger: Ledger;
  private get canSealPaymentExpiry(): boolean {
    return this.db.migrationVersions.includes(21);
  }
  constructor(
    readonly db: Database,
    readonly vault: QuantumRail,
    readonly domain: Uint8Array,
    readonly assets: QuantumAsset[],
    readonly network: string,
    readonly sponsorship?: QuantumSponsorship,
    readonly release?: QuantumReleaseReport,
  ) {
    if (!/^(zer0_quantum|test_pq_[a-z0-9_]+)$/.test(db.schema))
      throw new Error("Quantum state requires its own isolated schema.");
    if (network !== "localnet" && network !== "devnet" && network !== "mainnet-beta")
      throw new Error(
        "Quantum custody is a non-mainnet candidate pending review.",
      );
    if (domain.length !== 32)
      throw new Error("Quantum domain must contain 32 bytes.");
    if (network === "mainnet-beta" && (
      !isVerifiedQuantumRelease(release) || !sponsorship ||
      release.programId !== vault.program.toBase58() ||
      release.configId !== vault.config.toBase58() ||
      release.domain !== Buffer.from(domain).toString("base64") ||
      Date.now() - Date.parse(release.verifiedAt) > 120_000
    )) throw new Error("Mainnet requires a freshly verified immutable release and sponsorship controls.");
    this.ledger = new Ledger(db, vault.config.toBase58(), policyIdentity);
  }
  async initialize(): Promise<void> {
    assertSolanaGenesis(this.network, await this.vault.connection.getGenesisHash());
    if (this.network === "mainnet-beta" && !isVerifiedQuantumRelease(this.release))
      throw new Error("Quantum release does not match mainnet.");
    const config = await this.vault.configuration();
    if (!Buffer.from(config.domain).equals(Buffer.from(this.domain)))
      throw new Error("Quantum vault domain mismatch.");
    for (const asset of this.assets)
      await this.ledger.addAsset(asset.mint, asset.symbol, asset.decimals);
  }
  configuration() {
    return {
      enabled: true,
      stage: this.network === "mainnet-beta" ? "live" : "candidate",
      protocolVersion: 1 as const,
      ...(this.canSealPaymentExpiry
        ? { paymentStatusVersion: 1 as const, paymentHistoryVersion: 1 as const }
        : {}),
      depositStatusVersion: 1 as const,
      ...(this.depositHistoryEnabled ? { depositHistoryVersion: 1 as const } : {}),
      signatureSuite: "ml-dsa-44" as const,
      algorithm: "ML-DSA-44",
      programId: this.vault.program.toBase58(),
      configId: this.vault.config.toBase58(),
      domain: Buffer.from(this.domain).toString("base64"),
      network: this.network,
      assets: this.assets,
    };
  }
  lock<T>(
    policy: string,
    work: () => Promise<T>,
    scope: AdvisoryLockScope = "account",
  ): Promise<T> {
    return this.db.withAdvisoryLock(policy, scope, work);
  }
  async sync(policy: string): Promise<QuantumSession> {
    policyIdentity(policy);
    const observation = await this.vault.policyWithContext(policy),
      state = observation.policy;
    const publicKey = await this.vault.publicKey(state.keyRecord);
    await this.db.atomic(async (tx) => {
      const previous = (
        await tx.query(
          "SELECT * FROM quantum_accounts WHERE policy=$1 FOR UPDATE",
          [policy],
        )
      ).rows[0];
      if (previous && BigInt(previous.epoch) > BigInt(state.epoch))
        throw new Fault(
          "stale_rpc",
          "The RPC returned a state older than the recorded recovery. Retry with a current endpoint.",
          503,
        );
      if (
        previous &&
        previous.epoch === state.epoch &&
        (previous.wallet !== state.wallet ||
          previous.key_record !== state.keyRecord)
      )
        throw new Fault(
          "conflicting_policy",
          "Conflicting account state requires reconciliation.",
          503,
        );
      await tx.query(
        "INSERT INTO quantum_accounts(policy,wallet,key_record,public_key,epoch,observed_slot) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(policy) DO UPDATE SET wallet=EXCLUDED.wallet,key_record=EXCLUDED.key_record,public_key=EXCLUDED.public_key,epoch=EXCLUDED.epoch,observed_slot=GREATEST(quantum_accounts.observed_slot,EXCLUDED.observed_slot),updated_at=now()",
        [
          policy,
          state.wallet,
          state.keyRecord,
          Buffer.from(publicKey),
          state.epoch,
          observation.slot,
        ],
      );
      await tx.query(
        "UPDATE quantum_sessions SET revoked_at=COALESCE(revoked_at,now()) WHERE policy=$1 AND epoch<>$2",
        [policy, state.epoch],
      );
    });
    return {
      policy,
      wallet: state.wallet,
      epoch: state.epoch,
      keyRecord: state.keyRecord,
      publicKey,
    };
  }
  private publicPlan(row: any) {
    const { command, destinationProofRequired } = readPlanCommand(row.command);
    return {
      ...(destinationProofRequired ? { destinationProofRequired: true as const } : {}),
      id: row.id,
      policy: row.policy,
      keyRecord: command.nextKey,
      publicKey: Buffer.from(row.public_key).toString("base64"),
      keyFingerprint: Buffer.from(keyFingerprint(row.public_key)).toString(
        "base64",
      ),
      command,
      message: Buffer.from(row.message).toString("base64"),
      expiresAt: new Date(row.expires_at).toISOString(),
    };
  }
  async prepareEnrollment(input: { wallet: unknown; publicKey: unknown }) {
    const linked = wallet(input.wallet),
      publicKey = bytes(input.publicKey, 1312, "public key"),
      allocation = Keypair.generate();
    const nonce = randomBytes(32),
      policy = this.vault.policyAddress(nonce).toBase58();
    const command: QuantumCommand = {
      kind: REGISTER,
      policy,
      epoch: "0",
      nonce,
      asset: SOL_ASSET,
      amount: "0",
      destination: linked,
      nextKey: allocation.publicKey.toBase58(),
      nextKeyHash: keyFingerprint(publicKey),
      expiresAt: String(Math.floor(Date.now() / 1000) + 600),
    };
    return this.insertPlan("enroll", policy, publicKey, allocation, command);
  }
  async prepareRecovery(input: {
    policy: unknown;
    newWallet: unknown;
    publicKey: unknown;
    requireNewWallet?: unknown;
    requireDestinationProof?: unknown;
  }) {
    const { requireNewWallet, requireDestinationProof } = input;
    if (
      (requireNewWallet !== undefined && typeof requireNewWallet !== "boolean") ||
      (requireDestinationProof !== undefined && typeof requireDestinationProof !== "boolean")
    )
      throw new Fault("invalid_recovery_mode", "Choose a valid recovery mode.");
    const mustUseNewWallet = requireNewWallet === true || requireDestinationProof === true;
    const policy = policyIdentity(input.policy),
      linked = wallet(input.newWallet),
      publicKey = bytes(input.publicKey, 1312, "public key");
    const state = await this.sync(policy);
    if (mustUseNewWallet && linked === state.wallet)
      throw new Fault(
        "same_recovery_wallet",
        "Choose a different Solana wallet from the one currently linked.",
      );
    if (requireDestinationProof) destinationProofKey(linked);
    const allocation = Keypair.generate();
    const command: QuantumCommand = {
      kind: RECOVER,
      policy,
      epoch: state.epoch,
      nonce: randomBytes(32),
      asset: SOL_ASSET,
      amount: "0",
      destination: linked,
      nextKey: allocation.publicKey.toBase58(),
      nextKeyHash: keyFingerprint(publicKey),
      expiresAt: String(Math.floor(Date.now() / 1000) + 600),
    };
    const plan = await this.insertPlan(
      "recover", policy, publicKey, allocation, command, requireDestinationProof === true,
    );
    return mustUseNewWallet ? { ...plan, newWalletVerified: true as const } : plan;
  }
  private async insertPlan(
    kind: string,
    policy: string,
    publicKey: Buffer,
    allocation: Keypair,
    command: QuantumCommand,
    destinationProofRequired = false,
  ) {
    const id = randomUUID(),
      message = quantumMessage(
        this.vault.program.toBase58(),
        this.vault.config.toBase58(),
        this.domain,
        command,
      );
    const stored = storeCommand(command);
    // Keep required-proof plans distinct from legacy plans so an older service
    // cannot decode and complete one without checking the destination signature.
    const storedPlan: StoredPlanCommand = destinationProofRequired
      ? { command: stored, destinationProofRequired: true }
      : stored;
    const row = (
      await this.db.pool.query(
        "INSERT INTO quantum_plans(id,kind,policy,public_key,allocation_secret,command,message,expires_at) VALUES($1,$2,$3,$4,$5,$6,$7,to_timestamp($8)) RETURNING *",
        [
          id,
          kind,
          policy,
          publicKey,
          Buffer.from(allocation.secretKey),
          storedPlan,
          message,
          command.expiresAt,
        ],
      )
    ).rows[0];
    return this.publicPlan(row);
  }
  async completePlan(
    kind: "enroll" | "recover",
    id: unknown,
    signature: unknown,
    destinationSignature?: unknown,
  ) {
    if (typeof id !== "string" || !/^[a-f0-9-]{36}$/.test(id))
      throw new Fault(
        "invalid_plan",
        "Invalid recovery or enrollment request.",
      );
    const sig = bytes(signature, 2420, "signature");
    const row = (
      await this.db.pool.query(
        "SELECT * FROM quantum_plans WHERE id=$1 AND kind=$2",
        [id, kind],
      )
    ).rows[0];
    if (!row)
      throw new Fault("unknown_plan", "This request was not found.", 404);
    const stored = readPlanCommand(row.command);
    const command = loadCommand(stored.command);
    if (stored.destinationProofRequired) {
      const proof = bytes(destinationSignature, 64, "destination wallet signature");
      if (!verifyDestinationRecoverySignature(
        proof,
        destinationRecoveryMessage(id, row.message, command.destination),
        destinationProofKey(command.destination),
      ))
        throw new Fault(
          "invalid_destination_signature",
          "Sign the recovery request with the destination Solana wallet.",
          401,
        );
    }
    return this.lock(row.policy, async () => {
      const lock = this.db.advisoryLockSignal;
      let current: QuantumSession | null = null;
      try {
        current = await this.sync(row.policy);
      } catch (error) {
        if (kind === "recover") throw error;
      }
      lock?.throwIfAborted();
      const signer = kind === "enroll" ? row.public_key : current!.publicKey;
      // After successful rotation the prior verifier is retained in the plan for
      // idempotent retry; a completed response never performs another rotation.
      const original =
        kind === "recover"
          ? (
              await this.db.pool.query(
                "SELECT recovery_signer FROM quantum_plan_signers WHERE plan_id=$1",
                [id],
              )
            ).rows[0]?.recovery_signer
          : null;
      if (!verifyQuantum(original ?? signer, row.message, sig))
        throw new Fault(
          "invalid_signature",
          "The separate zer0 key did not authorize this request.",
          401,
        );
      if (current && matchesFinalizedPlan(current, kind, command))
        return this.finishPlan(id, current);
      if (row.completed_at)
        throw new Fault(
          "recovery_changed",
          "The account has changed since this request.",
          409,
        );
      if (new Date(row.expires_at).getTime() <= Date.now())
        throw new Fault("expired_plan", "Prepare this request again.");
      if (kind === "recover" && current!.epoch !== command.epoch)
        throw new Fault(
          "stale_epoch",
          "The account has already recovered.",
          409,
        );
      // Finish the finalized predecessor while its exact account state is still current.
      if (kind === "recover" && current!.epoch !== "0")
        await this.reconcileFinalizedRecovery(current!);
      // Reserve operator storage costs only after verifying the user's signature.
      // Reservations are idempotent and survive crashes and service restarts.
      await this.sponsorship?.reserve(id, kind);
      if (kind === "recover") {
        await this.db.atomic(async (tx) => {
          await tx.query(
            "INSERT INTO quantum_plan_signers(plan_id,recovery_signer) VALUES($1,$2) ON CONFLICT DO NOTHING",
            [id, Buffer.from(signer)],
          );
        });
      }
      lock?.throwIfAborted();
      const allocation = Keypair.fromSecretKey(row.allocation_secret);
      await this.vault.createKey(row.public_key, allocation);
      lock?.throwIfAborted();
      const proof = await this.vault.proof(
        kind === "enroll" ? command.nextKey : current!.keyRecord,
        command,
        sig,
      );
      lock?.throwIfAborted();
      if (kind === "enroll")
        await this.vault.register(proof, new PublicKey(row.policy));
      else
        await this.vault.recover(
          proof,
          new PublicKey(row.policy),
          command.nextKey,
        );
      const state = await this.sync(row.policy);
      if (!matchesFinalizedPlan(state, kind, command))
        throw new Error(
          "The finalized policy does not match the signed request.",
        );
      return this.finishPlan(id, state);
    });
  }
  private async recordPlanCompletion(tx: Tx, id: string): Promise<void> {
    await tx.query(
      `UPDATE quantum_plans SET completed_at=COALESCE(completed_at,now()),allocation_secret=$2
        WHERE id=$1 AND (completed_at IS NULL OR allocation_secret<>$2)`,
      [id, Buffer.alloc(64)],
    );
    await this.sponsorship?.complete(id, tx);
  }
  private async finishPlan(id: string, state: QuantumSession) {
    await this.db.atomic((tx) => this.recordPlanCompletion(tx, id));
    return { policy: state.policy, wallet: state.wallet, epoch: state.epoch };
  }
  private async reconcileFinalizedRecovery(state: QuantumSession): Promise<void> {
    await this.db.atomic(async (tx) => {
      const { rows } = await tx.query<{ id: string; command: StoredPlanCommand }>(
        `SELECT p.id,p.command
           FROM quantum_plan_signers s JOIN quantum_plans p ON p.id=s.plan_id
          WHERE p.kind='recover' AND p.policy=$1 AND p.public_key=$2
            AND COALESCE(p.command->'command',p.command)->>'nextKey'=$3
          LIMIT 2`,
        [state.policy, Buffer.from(state.publicKey), state.keyRecord],
      );
      const plan = rows.length === 1 ? rows[0] : undefined;
      if (plan && matchesFinalizedPlan(state, "recover", loadCommand(readPlanCommand(plan.command).command)))
        await this.recordPlanCompletion(tx, plan.id);
    });
  }
  async challenge(policy: unknown) {
    const state = await this.sync(policyIdentity(policy));
    const id = randomUUID(),
      expiresAt = new Date(Date.now() + 300000).toISOString();
    const review = {
      purpose: "zer0-quantum-session-v1",
      programId: this.vault.program.toBase58(),
      configId: this.vault.config.toBase58(),
      domain: Buffer.from(this.domain).toString("base64"),
      policy: state.policy,
      epoch: state.epoch,
      id,
      expiresAt,
    };
    const message = Buffer.from(JSON.stringify(review));
    await this.db.pool.query(
      "INSERT INTO quantum_challenges(id,policy,epoch,message,expires_at) VALUES($1,$2,$3,$4,$5)",
      [id, state.policy, state.epoch, message, expiresAt],
    );
    return { ...review, message: message.toString("base64"), review };
  }
  async login(id: unknown, signature: unknown) {
    if (typeof id !== "string" || !/^[a-f0-9-]{36}$/.test(id))
      throw new Fault("invalid_challenge", "Invalid challenge.");
    const sig = bytes(signature, 2420, "signature"),
      row = (
        await this.db.pool.query(
          "SELECT * FROM quantum_challenges WHERE id=$1",
          [id],
        )
      ).rows[0];
    if (!row) throw new Fault("invalid_challenge", "Unknown challenge.", 401);
    return this.lock(row.policy, async () => {
      const state = await this.sync(row.policy);
      if (
        state.epoch !== row.epoch ||
        !verifyQuantum(state.publicKey, row.message, sig)
      )
        throw new Fault(
          "invalid_signature",
          "This recovery key does not match this protected balance. Check your backup or use the replacement key.",
          401,
        );
      const token = randomBytes(32).toString("hex");
      await this.db.atomic(async (tx) => {
        const claimed = await tx.query(
          "UPDATE quantum_challenges SET consumed_at=now() WHERE id=$1 AND consumed_at IS NULL AND expires_at>now() RETURNING id",
          [id],
        );
        if (!claimed.rowCount)
          throw new Fault(
            "expired_challenge",
            "This challenge expired or was already used.",
            401,
          );
        await tx.query(
          "INSERT INTO quantum_sessions(token_hash,policy,epoch,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')",
          [this.tokenHash(token), row.policy, row.epoch],
        );
      });
      if (state.epoch !== "0") {
        try {
          await this.reconcileFinalizedRecovery(state);
        } catch {
          // A failed bookkeeping attempt must leave replacement-key access available.
          console.error("Quantum recovery bookkeeping is awaiting retry.");
        }
      }
      return {
        token,
        policy: state.policy,
        wallet: state.wallet,
        epoch: state.epoch,
      };
    });
  }
  private tokenHash(token: string) {
    return createHash("sha256").update(token).digest("hex");
  }
  private sessionTokenHash(token: unknown): string {
    if (typeof token !== "string" || !/^[a-f0-9]{64}$/.test(token))
      throw new Fault("unauthorized", "Unlock your separate zer0 key.", 401);
    return this.tokenHash(token);
  }
  async session(token: unknown): Promise<QuantumSession> {
    const row = (
      await this.db.pool.query(
        "SELECT * FROM quantum_sessions WHERE token_hash=$1 AND revoked_at IS NULL AND expires_at>now()",
        [this.sessionTokenHash(token)],
      )
    ).rows[0];
    if (!row)
      throw new Fault("unauthorized", "Unlock your separate zer0 key.", 401);
    const state = await this.sync(row.policy);
    if (state.epoch !== row.epoch)
      throw new Fault(
        "stale_session",
        "This session was revoked by recovery.",
        401,
      );
    return state;
  }
  private async requireCurrentSession(
    tx: Tx,
    token: unknown,
    state: QuantumSession,
  ) {
    // Use the same account-before-session lock order as sync. Keep both locks
    // until the protected read or write finishes.
    const { rows: [account] } = await tx.query<{
      epoch: string;
      wallet: string;
      key_record: string;
    }>(
      "SELECT epoch,wallet,key_record FROM quantum_accounts WHERE policy=$1 FOR SHARE",
      [state.policy],
    );
    if (account?.epoch !== state.epoch || account.wallet !== state.wallet ||
        account.key_record !== state.keyRecord)
      throw new Fault("stale_session", "This session was revoked by recovery.", 401);

    const session = await tx.query(
      "SELECT 1 FROM quantum_sessions WHERE token_hash=$1 AND policy=$2 AND epoch=$3 AND revoked_at IS NULL AND expires_at>clock_timestamp() FOR SHARE",
      [this.sessionTokenHash(token), state.policy, state.epoch],
    );
    if (!session.rowCount)
      throw new Fault("unauthorized", "Unlock your separate zer0 key.", 401);
  }
  async logout(token: string) {
    await this.db.pool.query(
      "UPDATE quantum_sessions SET revoked_at=now() WHERE token_hash=$1",
      [this.tokenHash(token)],
    );
  }
  async account(token: unknown) {
    const state = await this.session(token);
    return this.db.atomic(async (tx) => {
      await this.requireCurrentSession(tx, token, state);
      const balances = [];
      for (const asset of this.assets) {
        const b = await this.ledger.balance(state.policy, asset.mint, tx);
        balances.push({
          ...asset,
          availableAtoms: b.privateAtoms,
          reservedAtoms: b.reservedAtoms,
        });
      }
      return {
        policy: state.policy,
        wallet: state.wallet,
        epoch: state.epoch,
        balances,
        operations: await this.ledger.operations(state.policy, tx),
      };
    });
  }
  async recentPaymentApprovals(token: unknown) {
    const state = await this.session(token);
    return this.db.atomic(async (tx) => {
      await this.requireCurrentSession(tx, token, state);
      // Prepared intents use a fixed lifetime, so expiry also gives issuance order.
      const { rows } = await tx.query<PaymentIntentDetails & { expires_at: Date }>(
        `SELECT id,policy,action,payload,expires_at
           FROM quantum_intents
          WHERE policy=$1 AND epoch<=$2
          ORDER BY expires_at DESC,id DESC
          LIMIT 20`,
        [state.policy, state.epoch],
      );
      return {
        policy: state.policy,
        wallet: state.wallet,
        epoch: state.epoch,
        approvals: rows.map((row) => {
          const command = intentCommand(row);
          return {
            id: row.id,
            type: row.action,
            recipient: command.recipient,
            amountAtoms: command.amount,
            mint: command.mint,
            expiresAt: row.expires_at.toISOString(),
          };
        }),
      };
    });
  }
  private asset(value: unknown): QuantumAsset {
    const asset = this.assets.find((a) => a.mint === value);
    if (!asset)
      throw new Fault("unsupported_asset", "This asset is not enabled.");
    return asset;
  }
  async prepareIntent(
    token: unknown,
    input: {
      action: unknown;
      recipient: unknown;
      asset: unknown;
      amountAtoms: unknown;
    },
  ) {
    const state = await this.session(token),
      asset = this.asset(input.asset);
    amount(input.amountAtoms);
    if (input.action !== "send" && input.action !== "withdraw")
      throw new Fault("invalid_action", "Choose transfer or withdrawal.");
    const recipient =
      input.action === "send"
        ? policyIdentity(input.recipient)
        : wallet(input.recipient);
    if (input.action === "send") {
      if (PublicKey.isOnCurve(new PublicKey(recipient).toBytes()))
        throw new Fault(
          "protected_recipient_required",
          "Use a Qubit protected account address for this send. For a regular Solana wallet, choose Payout to Solana.",
        );
      if (recipient === state.policy)
        throw new Fault("same_policy", "Choose a different quantum account.");
      try {
        await this.sync(recipient);
      } catch (error) {
        if (!(error instanceof UnverifiedQuantumPolicyError)) throw error;
        throw new Fault(
          "protected_recipient_required",
          "Enter an active Qubit protected account address. For a regular Solana wallet, choose Payout to Solana.",
        );
      }
    } else if (asset.mint !== SOL_ASSET) {
      await assertProtectedSplPayoutDestination(this.vault.connection, recipient, asset.mint);
    }
    const id = randomUUID(),
      expiresAt = new Date(Date.now() + 300000).toISOString();
    let payload: any, message: Buffer;
    if (input.action === "send") {
      payload = {
        purpose: "zer0-quantum-send-v1",
        programId: this.vault.program.toBase58(),
        configId: this.vault.config.toBase58(),
        domain: Buffer.from(this.domain).toString("base64"),
        policy: state.policy,
        epoch: state.epoch,
        id,
        recipient,
        asset: asset.mint,
        amountAtoms: input.amountAtoms,
        expiresAt,
      };
      message = Buffer.from(JSON.stringify(payload));
    } else {
      const command: QuantumCommand = {
        kind: WITHDRAW,
        policy: state.policy,
        epoch: state.epoch,
        nonce: randomBytes(32),
        asset: asset.mint,
        amount: input.amountAtoms as string,
        destination: recipient,
        nextKey: SOL_ASSET,
        nextKeyHash: new Uint8Array(32),
        expiresAt: String(Math.floor(Date.parse(expiresAt) / 1000)),
      };
      payload = storeCommand(command);
      message = quantumMessage(
        this.vault.program.toBase58(),
        this.vault.config.toBase58(),
        this.domain,
        command,
      );
    }
    await this.db.atomic(async (tx) => {
      await this.requireCurrentSession(tx, token, state);
      await tx.query(
        "INSERT INTO quantum_intents(id,policy,epoch,action,payload,message,expires_at) VALUES($1,$2,$3,$4,$5,$6,$7)",
        [
          id,
          state.policy,
          state.epoch,
          input.action,
          payload,
          message,
          expiresAt,
        ],
      );
    });
    return {
      id,
      action: input.action,
      policy: state.policy,
      epoch: state.epoch,
      recipient,
      asset: asset.mint,
      amountAtoms: input.amountAtoms,
      command: input.action === "withdraw" ? payload : undefined,
      review: input.action === "send" ? payload : undefined,
      message: message.toString("base64"),
      expiresAt,
    };
  }
  private async lockedIntent(tx: Tx, id: string, policy: string): Promise<PaymentIntent | undefined> {
    const closure = this.canSealPaymentExpiry ? "i.closed_at" : "NULL::timestamptz AS closed_at";
    const { rows: [intent] } = await tx.query<PaymentIntent>(
      `SELECT i.id,i.policy,i.epoch,i.action,i.payload,i.message,i.consumed_at,i.operation_id,${closure},
              i.expires_at<=clock_timestamp() AS expired,
              EXISTS (SELECT 1 FROM operations o WHERE o.id=i.id::text) AS has_operation
         FROM quantum_intents i WHERE i.id=$1 AND i.policy=$2 FOR UPDATE`,
      [id, policy],
    );
    return intent;
  }
  private async sealExpiredIntent(tx: Tx, intent: PaymentIntent): Promise<boolean> {
    if (!this.canSealPaymentExpiry) return intent.expired;
    if (intent.closed_at !== null) return true;
    const closed = await tx.query(
      `WITH observation AS MATERIALIZED (SELECT clock_timestamp() AS observed_at)
       UPDATE quantum_intents AS i SET closed_at=observation.observed_at FROM observation
        WHERE i.id=$1 AND i.closed_at IS NULL AND i.consumed_at IS NULL
          AND i.operation_id IS NULL AND i.expires_at <= observation.observed_at`,
      [intent.id],
    );
    return closed.rowCount === 1;
  }
  async paymentStatus(token: unknown, intentId: unknown): Promise<PaymentStatus> {
    if (!this.canSealPaymentExpiry)
      throw new Fault("not_found", "Route not found.", 404);
    const id = paymentIntentId(intentId);
    const { policy } = await this.session(token);
    return this.lock(policy, async () => {
      const current = await this.session(token);
      return this.db.atomic(async (tx) => {
        await this.requireCurrentSession(tx, token, current);
        const intent = await this.lockedIntent(tx, id, policy);
        if (!intent) throw new Fault("unknown_intent", "This payment request was not found.", 404);
        const status = { id, policy, wallet: current.wallet, epoch: current.epoch };
        if (intentWasRecorded(intent)) {
          const operation = await this.ledger.matchingOperation(tx, intentCommand(intent), intent.action);
          if (!operation) throw new Error("Protected payment intent and operation do not match.");
          return { ...status, state: "recorded", operation };
        }
        if (BigInt(intent.epoch) > BigInt(current.epoch))
          throw new Error("Protected payment intent is newer than its observed account.");
        if (intent.epoch !== current.epoch) return { ...status, state: "revoked" };
        const expired = await this.sealExpiredIntent(tx, intent);
        return { ...status, state: expired ? "expired" : "open" };
      });
    });
  }
  private async preflightNewSplPayout(current: QuantumSession, id: string, signature: Buffer) {
    const open = this.canSealPaymentExpiry ? "AND closed_at IS NULL" : "";
    const { rows: [intent] } = await this.db.pool.query<{
      payload: Pick<StoredCommand, "asset" | "destination">;
      message: Buffer;
    }>(
      `SELECT payload,message FROM quantum_intents
        WHERE id=$1 AND policy=$2 AND epoch=$3 AND action='withdraw' AND payload->>'asset'<>$4
          AND consumed_at IS NULL AND operation_id IS NULL ${open}
          AND expires_at>clock_timestamp()
          AND NOT EXISTS (SELECT 1 FROM operations WHERE operations.id=quantum_intents.id::text)`,
      [id, current.policy, current.epoch, SOL_ASSET],
    );
    if (!intent || !verifyQuantum(current.publicKey, intent.message, signature)) return undefined;
    const { asset, destination } = intent.payload;
    await assertProtectedSplPayoutDestination(this.vault.connection, destination, asset);
    return { asset, destination };
  }
  async executeIntent(token: unknown, intentId: unknown, signature: unknown) {
    const state = await this.session(token);
    const id = paymentIntentId(intentId);
    const sig = bytes(signature, 2420, "signature");
    const result = await this.lock(state.policy, async () => {
      const current = await this.session(token);
      // Check mutable chain state outside the ledger transaction. The exact
      // approval and session are still checked again before reserving funds.
      const preflight = await this.preflightNewSplPayout(current, id, sig);
      return this.db.atomic(async (tx) => {
        await this.requireCurrentSession(tx, token, current);
        const row = await this.lockedIntent(tx, id, state.policy);
        if (
          !row ||
          row.epoch !== current.epoch ||
          !verifyQuantum(current.publicKey, row.message, sig)
        )
          throw new Fault(
            "invalid_signature",
            "This payment needs authorization from the current zer0 key.",
            401,
          );
        const recorded = intentWasRecorded(row);
        if (!recorded && await this.sealExpiredIntent(tx, row)) return null;
        const c = intentCommand(row);
        if (!recorded && row.action === "withdraw" && c.mint !== SOL_ASSET &&
            (preflight?.asset !== c.mint || preflight.destination !== c.recipient))
          throw unverifiedSplPayoutDestination();
        const operation =
          row.action === "send"
            ? await this.ledger.transfer(c, tx)
            : await this.ledger.withdraw(c, tx);
        if (row.action === "withdraw")
          await tx.query(
            "INSERT INTO quantum_payouts(id,command,owner_key_record,owner_signature) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING",
            [id, row.payload, current.keyRecord, sig],
          );
        await tx.query(
          "UPDATE quantum_intents SET consumed_at=COALESCE(consumed_at,now()),operation_id=$2 WHERE id=$1",
          [id, operation.id],
        );
        return { operation };
      });
    });
    // Let the expiry seal commit before reporting it as terminal to the client.
    if (!result) throw new Fault("expired_intent", "Review this payment again.");
    return result;
  }
  async observeDeposit(receipt: unknown, expectedPolicy?: string) {
    if (typeof receipt !== "string")
      throw new Fault("invalid_receipt", "A receipt is required.");
    const found = await this.vault.receipt(receipt);
    if (
      found.direction !== 0 ||
      (expectedPolicy && found.policy !== expectedPolicy)
    )
      throw new Fault(
        "invalid_receipt",
        "This deposit belongs to another account.",
        403,
      );
    this.asset(found.asset);
    await this.sync(found.policy);
    return {
      operation: await this.ledger.deposit(
        {
          id: `deposit:${receipt}`,
          owner: found.policy,
          recipient: found.policy,
          mint: found.asset,
          amount: found.amount,
        },
        receipt,
      ),
    };
  }
  async buildDeposit(
    token: unknown,
    input: { asset: unknown; amountAtoms: unknown; payer: unknown },
  ) {
    const state = await this.session(token),
      asset = this.asset(input.asset),
      payer = wallet(input.payer);
    amount(input.amountAtoms);
    const nonce = randomBytes(32),
      block = await this.vault.connection.getLatestBlockhash("finalized");
    const tx = new Transaction({
      feePayer: new PublicKey(payer),
      recentBlockhash: block.blockhash,
    }).add(
      this.vault.depositInstruction(
        state.policy,
        asset.mint,
        input.amountAtoms as string,
        nonce,
        new PublicKey(payer),
      ),
    );
    return {
      transaction: tx
        .serialize({ requireAllSignatures: false, verifySignatures: false })
        .toString("base64"),
      receipt: this.vault
        .receiptAddress(nonce, "in", new PublicKey(payer))
        .toBase58(),
      policy: state.policy,
      asset: asset.mint,
      amountAtoms: input.amountAtoms,
    };
  }
  private verifiedDeposit(policy: string, encoded: unknown) {
    if (typeof encoded !== "string" || encoded.length > 1800)
      throw new Fault("invalid_transaction", "Invalid deposit transaction.");
    let tx: Transaction;
    try {
      tx = Transaction.from(Buffer.from(encoded, "base64"));
      if (!tx.verifySignatures() || !tx.signature || !tx.feePayer || tx.instructions.length !== 1)
        throw new Error();
    } catch {
      throw new Fault("invalid_transaction", "A signed deposit is required.");
    }
    const instruction = tx.instructions[0]!, data = instruction.data;
    if (!instruction.programId.equals(this.vault.program) || data.length !== 48)
      throw new Fault("invalid_transaction", "Invalid quantum deposit.");
    const nonce = data.subarray(8, 40), amountAtoms = data.readBigUInt64LE(40).toString();
    amount(amountAtoms);
    const payer = tx.feePayer!;
    const message = tx.serializeMessage();
    const candidates = this.assets.filter(({ mint }) => {
      const expected = new Transaction({ feePayer: payer, recentBlockhash: tx.recentBlockhash }).add(
        this.vault.depositInstruction(policy, mint, amountAtoms, nonce, payer),
      );
      return expected.serializeMessage().equals(message);
    });
    if (candidates.length !== 1)
      throw new Fault(
        "invalid_transaction",
        "The deposit does not match the reviewed account and amount.",
      );
    const receipt = this.vault.receiptAddress(nonce, "in", payer).toBase58();
    const reference: DepositReference = {
      signature: encode58(tx.signature!), policy, receipt, asset: candidates[0]!.mint,
      payer: payer.toBase58(), amountAtoms,
    };
    return { tx, reference, nonceHash: depositHash(nonce), messageHash: depositHash(message) };
  }
  async submitDeposit(token: unknown, encoded: unknown) {
    const state = await this.session(token);
    const { tx, reference, nonceHash, messageHash } = this.verifiedDeposit(state.policy, encoded);
    if (this.depositHistoryEnabled)
      await this.recordDepositAttempt(token, state, reference, nonceHash, messageHash);
    const signature = await this.vault.connection.sendRawTransaction(
      tx.serialize(),
      { skipPreflight: false, preflightCommitment: "finalized" },
    );
    if (this.depositHistoryEnabled && signature !== reference.signature)
      throw new Error("Deposit RPC returned a different transaction signature.");
    return { signature, receipt: reference.receipt };
  }
  async depositStatus(token: unknown, encoded: unknown, signature: unknown) {
    const state = await this.session(token);
    const { reference, nonceHash } = this.verifiedDeposit(state.policy, encoded);
    if (signature !== reference.signature)
      throw new Fault("invalid_signature", "The signature does not match the signed deposit.");
    return { ...reference, ...await this.readDepositEvidence(token, state, reference, nonceHash) };
  }
  private get depositHistoryEnabled(): boolean {
    return this.db.migrationVersions.includes(23);
  }
  private async recordDepositAttempt(
    token: unknown, state: QuantumSession, reference: DepositReference, nonceHash: Buffer, messageHash: Buffer,
  ) {
    const { signature, policy, receipt, payer, asset, amountAtoms } = reference;
    await this.db.atomic(async (db) => {
      await this.requireCurrentSession(db, token, state);
      const { rows: [settings] } = await db.query<{ fsync: string }>(
        `SELECT pg_catalog.current_setting('fsync') AS fsync,
                pg_catalog.set_config('synchronous_commit',
                  CASE pg_catalog.current_setting('synchronous_commit') WHEN 'off' THEN 'on'
                    ELSE pg_catalog.current_setting('synchronous_commit') END, true)`,
      );
      if (settings?.fsync !== "on") throw new Error("Deposit recording requires durable database commits.");
      await db.query(
        `INSERT INTO quantum_deposit_attempts(signature,policy,recorded_epoch,receipt,payer,mint,amount,nonce_hash,message_hash)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (signature) DO NOTHING`,
        [signature, policy, state.epoch, receipt, payer, asset, amountAtoms, nonceHash, messageHash],
      );
    }, { requireCommitAcknowledgement: true });
    // Read only committed evidence before releasing the signed transaction to RPC.
    const { rows: [saved] } = await this.db.pool.query<DepositAttempt>(
      `SELECT ${depositAttemptColumns} FROM quantum_deposit_attempts WHERE signature=$1`, [signature],
    );
    if (!saved || saved.policy !== policy || saved.receipt !== receipt || saved.payer !== payer ||
        saved.asset !== asset || saved.amountAtoms !== amountAtoms || BigInt(saved.recordedEpoch) > BigInt(state.epoch) ||
        !nonceHash.equals(saved.nonceHash) || !messageHash.equals(saved.messageHash))
      throw new Error("The recorded deposit does not match the signed transaction.");
  }
  async recentDepositAttempts(token: unknown) {
    if (!this.depositHistoryEnabled) throw new Fault("not_found", "Route not found.", 404);
    const state = await this.session(token);
    const { policy, wallet, epoch } = state;
    return this.db.atomic(async (db) => {
      await this.requireCurrentSession(db, token, state);
      const { rows } = await db.query<RecordedDeposit>(
        `SELECT ${recordedDepositColumns} FROM quantum_deposit_attempts
         WHERE policy=$1 AND recorded_epoch<=$2
         ORDER BY recorded_at DESC,signature DESC LIMIT 20`,
        [policy, epoch],
      );
      return { policy, wallet, epoch, attempts: rows.map(publicRecordedDeposit) };
    });
  }
  async recordedDepositStatus(token: unknown, signature: unknown) {
    if (!this.depositHistoryEnabled) throw new Fault("not_found", "Route not found.", 404);
    const state = await this.session(token);
    try {
      if (typeof signature !== "string" || decode58(signature, 88).length !== 64) throw new Error();
    } catch {
      throw new Fault("invalid_signature", "Invalid deposit transaction signature.");
    }
    const attempt = await this.db.atomic(async (db) => {
      await this.requireCurrentSession(db, token, state);
      const { rows: [row] } = await db.query<RecordedDeposit & { nonceHash: Buffer }>(
        `SELECT ${recordedDepositColumns},nonce_hash AS "nonceHash" FROM quantum_deposit_attempts
         WHERE signature=$1 AND policy=$2 AND recorded_epoch<=$3`, [signature, state.policy, state.epoch],
      );
      return row;
    });
    if (!attempt) throw new Fault("deposit_not_found", "Deposit attempt not found.", 404);
    return {
      ...publicRecordedDeposit(attempt), wallet: state.wallet, epoch: state.epoch,
      ...await this.readDepositEvidence(token, state, attempt, attempt.nonceHash),
    };
  }
  private async readDepositEvidence(token: unknown, state: QuantumSession, reference: DepositReference, nonceHash: Buffer) {
    const { signature, receipt, asset, payer, amountAtoms } = reference;
    const { context, value: [status] } = await this.vault.connection.getSignatureStatuses(
      [signature], { searchTransactionHistory: true },
    );
    let minContextSlot: number | undefined;
    let attemptState: "unresolved" | "finalized_success" | "finalized_failure" = "unresolved";
    if (status?.confirmationStatus === "finalized" && status.err !== undefined) {
      if (!Number.isSafeInteger(status.slot) || status.slot < 0 ||
          !Number.isSafeInteger(context?.slot) || context.slot < status.slot)
        throw new Error("Deposit status RPC returned invalid finalized context.");
      minContextSlot = status.slot;
      attemptState = status.err === null ? "finalized_success" : "finalized_failure";
    }
    const found = await this.vault.findReceipt(receipt, minContextSlot);
    if (found && (found.direction !== 0 || found.policy !== state.policy || found.asset !== asset ||
        found.wallet !== payer || found.amount !== amountAtoms || !nonceHash.equals(depositHash(found.nonce))))
      throw new Error("Finalized receipt does not match the reviewed deposit.");

    return this.db.atomic(async (db) => {
      await this.requireCurrentSession(db, token, state);
      const id = `deposit:${receipt}`;
      const operation = await db.query("SELECT 1 FROM operations WHERE id=$1 OR source_receipt=$2", [id, receipt]);
      if (operation.rowCount) {
        if (!found) throw new Error("The recorded deposit has no matching finalized receipt.");
        await assertRecordedDeposit(db, {
          id, owner: state.policy, recipient: state.policy, mint: asset, amount: amountAtoms,
        }, receipt);
      }
      return {
        attemptState,
        receiptState: operation.rowCount ? "credited" : found ? "awaiting_credit" : "not_observed",
      };
    });
  }
}
