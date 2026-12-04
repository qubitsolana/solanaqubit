import {
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionInstruction,
} from "@solana/web3.js";
import { Buffer } from "buffer";
import { sha256 } from "@noble/hashes/sha2.js";
import { RecoveryKey, keyFingerprint } from "./crypto.js";
import {
  REGISTER,
  RECOVER,
  WITHDRAW,
  SOL_ASSET,
  destinationRecoveryMessage,
  destinationRecoveryWalletKey,
  parseCommand,
  quantumMessage,
  fromBase64,
  toBase64,
  verifyDestinationRecoverySignature,
  writeU64,
  type QuantumCommand,
} from "./messages.js";

export type QuantumConfig = {
  protocolVersion: number;
  signatureSuite: string;
  algorithm: string;
  programId: string;
  configId: string;
  domain: string;
  network: string;
  assets: { mint: string; symbol: string; decimals: number }[];
};
export const SUPPORTED_QUANTUM_PROTOCOL = Object.freeze({
  protocolVersion: 1,
  signatureSuite: "ml-dsa-44",
  algorithm: "ML-DSA-44",
} as const);

export function validateQuantumProtocol(
  value: unknown,
): typeof SUPPORTED_QUANTUM_PROTOCOL {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error(
      "Unsupported protected balance protocol. Nothing was signed.",
    );
  const config = value as Record<string, unknown>;
  if (
    config.protocolVersion !== SUPPORTED_QUANTUM_PROTOCOL.protocolVersion ||
    config.signatureSuite !== SUPPORTED_QUANTUM_PROTOCOL.signatureSuite ||
    config.algorithm !== SUPPORTED_QUANTUM_PROTOCOL.algorithm
  )
    throw new Error(
      "Unsupported protected balance protocol or signature suite. Nothing was signed.",
    );
  return SUPPORTED_QUANTUM_PROTOCOL;
}
export type QuantumTransport = <T>(path: string, body?: unknown) => Promise<T>;
export type RecoveryDestinationSigner = {
  address(): string | null;
  signMessage(message: Uint8Array): Promise<Uint8Array>;
};
export type ProtectedRecoveryOptions = {
  requireNewWallet?: boolean;
  destinationSigner?: RecoveryDestinationSigner;
};
export type QuantumAccount = {
  policy: string;
  wallet: string;
  epoch: string;
  balances: { mint: string; availableAtoms: string; reservedAtoms: string }[];
  operations: Record<string, unknown>[];
};
type Access = { policy: string; wallet: string; epoch: string };
type Plan = {
  id: string;
  command?: unknown;
  message: string;
  expiresAt: string;
  policy?: string;
  keyRecord?: string;
  publicKey?: string;
  keyFingerprint?: string;
  review?: Record<string, unknown>;
  newWalletVerified?: unknown;
  destinationProofRequired?: unknown;
};
const zero32 = new Uint8Array(32);
const TOKEN = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const ASSOCIATED = new PublicKey(
  "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL",
);
const equal = (a: Uint8Array, b: Uint8Array) =>
  a.length === b.length && a.every((v, i) => v === b[i]);
const discriminator = (name: string) =>
  sha256(new TextEncoder().encode(`global:${name}`)).subarray(0, 8);
const meta = (pubkey: PublicKey, isWritable = false, isSigner = false) => ({
  pubkey,
  isWritable,
  isSigner,
});
const ata = (owner: PublicKey, mint: PublicKey) =>
  PublicKey.findProgramAddressSync(
    [owner.toBuffer(), TOKEN.toBuffer(), mint.toBuffer()],
    ASSOCIATED,
  )[0];

function base58(bytes: Uint8Array): string {
  const alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  let n = BigInt("0x" + Buffer.from(bytes).toString("hex")),
    out = "";
  while (n) {
    out = alphabet[Number(n % 58n)] + out;
    n /= 58n;
  }
  for (const byte of bytes) {
    if (byte !== 0) break;
    out = "1" + out;
  }
  return out;
}

function address(value: string): string {
  const key = new PublicKey(value);
  if (key.toBase58() !== value)
    throw new Error("The address is not canonical.");
  return value;
}
function wallet(value: string): string {
  address(value);
  if (!PublicKey.isOnCurve(new PublicKey(value).toBytes()))
    throw new Error("Choose a regular Solana wallet.");
  return value;
}
function integer(value: string): void {
  writeU64(value);
}
function planId(plan: Plan): void {
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(
      plan.id,
    )
  )
    throw new Error("Invalid review identifier.");
}
function unexpiredSeconds(value: string): void {
  integer(value);
  const expiry = Number(value),
    now = Math.floor(Date.now() / 1000);
  if (!Number.isSafeInteger(expiry) || expiry <= now || expiry > now + 900)
    throw new Error("This approval expired. Review it again.");
}
function unexpiredDate(value: string): void {
  const expiry = Date.parse(value),
    now = Date.now();
  if (!Number.isFinite(expiry) || expiry <= now || expiry > now + 900000)
    throw new Error("This approval expired. Review it again.");
}

function requireOpenReplacementKey(key: RecoveryKey): void {
  if (key.locked)
    throw new Error(
      "The replacement recovery key is locked. Restore it from backup or choose another key.",
    );
}

export class QuantumClient {
  private access: Access | null = null;
  private busy = false;
  readonly #deployment: QuantumConfig;
  private readonly domain: Uint8Array;
  constructor(
    readonly config: QuantumConfig,
    readonly transport: QuantumTransport,
  ) {
    const deployment = { ...config };
    validateQuantumProtocol(deployment);
    address(deployment.programId);
    address(deployment.configId);
    this.domain = fromBase64(deployment.domain, 32);
    deployment.assets = deployment.assets.map((asset) => ({ ...asset }));
    for (const asset of deployment.assets) address(asset.mint);
    this.#deployment = deployment;
  }
  private async exclusive<T>(work: () => Promise<T>): Promise<T> {
    if (this.busy) throw new Error("Finish the current approval first.");
    this.busy = true;
    try {
      return await work();
    } finally {
      this.busy = false;
    }
  }
  private signRecovery(key: RecoveryKey, message: Uint8Array): string {
    return toBase64(key.sign(message));
  }
  private checkCommand(
    plan: Plan,
    expected: Partial<QuantumCommand>,
  ): QuantumCommand {
    planId(plan);
    const c = parseCommand(plan.command);
    unexpiredSeconds(c.expiresAt);
    for (const [name, value] of Object.entries(expected)) {
      const actual = c[name as keyof QuantumCommand];
      if (
        value instanceof Uint8Array
          ? !(actual instanceof Uint8Array && equal(actual, value))
          : actual !== value
      )
        throw new Error(
          `The approval changed its ${name}. Nothing was signed.`,
        );
    }
    const message = quantumMessage(
      this.#deployment.programId,
      this.#deployment.configId,
      this.domain,
      c,
    );
    if (!equal(message, fromBase64(plan.message)))
      throw new Error(
        "The signature request does not match the reviewed action.",
      );
    return c;
  }
  private checkKey(plan: Plan, key: RecoveryKey): void {
    if (
      plan.publicKey !== toBase64(key.publicKey) ||
      plan.keyFingerprint !== toBase64(keyFingerprint(key.publicKey))
    )
      throw new Error(
        "The recovery public key was changed. Nothing was signed.",
      );
  }
  async enroll(key: RecoveryKey, linkedWallet: string): Promise<Access> {
    return this.exclusive(async () => {
      wallet(linkedWallet);
      const plan = await this.transport<Plan>("/v3/enrollment/prepare", {
        wallet: linkedWallet,
        publicKey: toBase64(key.publicKey),
      });
      this.checkKey(plan, key);
      if (typeof plan.keyRecord !== "string")
        throw new Error("Missing prepared key address.");
      address(plan.keyRecord);
      const c = this.checkCommand(plan, {
        kind: REGISTER,
        epoch: "0",
        asset: SOL_ASSET,
        amount: "0",
        destination: linkedWallet,
        nextKey: plan.keyRecord,
        nextKeyHash: keyFingerprint(key.publicKey),
      });
      const policy = PublicKey.findProgramAddressSync(
        [
          Buffer.from("policy"),
          new PublicKey(this.#deployment.configId).toBuffer(),
          Buffer.from(c.nonce),
        ],
        new PublicKey(this.#deployment.programId),
      )[0].toBase58();
      if (c.policy !== policy || plan.policy !== policy)
        throw new Error("The account address does not match its registration.");
      const result = await this.transport<Access>("/v3/enrollment/complete", {
        id: plan.id,
        signature: this.signRecovery(key, fromBase64(plan.message)),
      });
      if (
        result.policy !== policy ||
        result.wallet !== linkedWallet ||
        result.epoch !== "0"
      )
        throw new Error(
          "Enrollment result could not be verified. Check the account before retrying.",
        );
      return result;
    });
  }
  async signIn(key: RecoveryKey, policy: string): Promise<Access> {
    return this.exclusive(async () => {
      address(policy);
      const plan = await this.transport<Plan & { epoch: string }>(
        "/v3/auth/challenge",
        { policy },
      );
      planId(plan);
      unexpiredDate(plan.expiresAt);
      integer(plan.epoch);
      const expected = {
        purpose: "zer0-quantum-session-v1",
        programId: this.#deployment.programId,
        configId: this.#deployment.configId,
        domain: this.#deployment.domain,
        policy,
        epoch: plan.epoch,
        id: plan.id,
        expiresAt: plan.expiresAt,
      };
      const message = new TextEncoder().encode(JSON.stringify(expected));
      if (!equal(message, fromBase64(plan.message)))
        throw new Error("The sign-in challenge does not match this account.");
      const result = await this.transport<Access>("/v3/auth/verify", {
        id: plan.id,
        signature: this.signRecovery(key, message),
      });
      if (result.policy !== policy || result.epoch !== plan.epoch)
        throw new Error("The authenticated account does not match.");
      wallet(result.wallet);
      this.access = result;
      return result;
    });
  }
  async account(): Promise<QuantumAccount> {
    const result = await this.transport<QuantumAccount>("/v3/account");
    address(result.policy);
    wallet(result.wallet);
    integer(result.epoch);
    if (this.access && result.policy !== this.access.policy)
      throw new Error("The service returned another account.");
    for (const row of result.balances) {
      address(row.mint);
      integer(row.availableAtoms);
      integer(row.reservedAtoms);
    }
    this.access = {
      policy: result.policy,
      wallet: result.wallet,
      epoch: result.epoch,
    };
    return result;
  }
  async payment(
    key: RecoveryKey,
    action: "send" | "withdraw",
    recipient: string,
    asset: string,
    amountAtoms: string,
  ): Promise<{ operation: Record<string, unknown> }> {
    return this.exclusive(async () => {
      if (!this.access) throw new Error("Unlock your protected account first.");
      const account = { ...this.access };
      address(recipient);
      if (action === "withdraw") wallet(recipient);
      if (action === "send" && PublicKey.isOnCurve(new PublicKey(recipient).toBytes()))
        throw new Error(
          "Use a Qubit protected account address for this send. For a regular Solana wallet, choose Payout to Solana.",
        );
      integer(amountAtoms);
      if (BigInt(amountAtoms) <= 0n)
        throw new Error("Enter a positive amount.");
      if (!this.#deployment.assets.some((x) => x.mint === asset))
        throw new Error("This asset is not enabled.");
      const plan = await this.transport<Plan>("/v3/intents", {
        action,
        recipient,
        asset,
        amountAtoms,
      });
      if (action === "withdraw")
        this.checkCommand(plan, {
          kind: WITHDRAW,
          policy: account.policy,
          epoch: account.epoch,
          asset,
          amount: amountAtoms,
          destination: recipient,
          nextKey: SOL_ASSET,
          nextKeyHash: zero32,
        });
      else {
        planId(plan);
        unexpiredDate(plan.expiresAt);
        const expected = {
          purpose: "zer0-quantum-send-v1",
          programId: this.#deployment.programId,
          configId: this.#deployment.configId,
          domain: this.#deployment.domain,
          policy: account.policy,
          epoch: account.epoch,
          id: plan.id,
          recipient,
          asset,
          amountAtoms,
          expiresAt: plan.expiresAt,
        };
        if (
          !equal(
            new TextEncoder().encode(JSON.stringify(expected)),
            fromBase64(plan.message),
          )
        )
          throw new Error(
            "The private transfer was changed. Nothing was signed.",
          );
      }
      return this.transport("/v3/intents/execute", {
        id: plan.id,
        signature: this.signRecovery(key, fromBase64(plan.message)),
      });
    });
  }
  async recover(
    key: RecoveryKey,
    policy: string,
    newWallet: string,
    nextKey: RecoveryKey,
    { requireNewWallet = false, destinationSigner }: ProtectedRecoveryOptions = {},
  ): Promise<Access> {
    return this.exclusive(async () => {
      if (typeof requireNewWallet !== "boolean")
        throw new Error("Choose a valid recovery mode.");
      address(policy);
      wallet(newWallet);
      if (
        destinationSigner !== undefined &&
        (typeof destinationSigner?.address !== "function" ||
          typeof destinationSigner.signMessage !== "function" ||
          destinationSigner.address() !== newWallet)
      )
        throw new Error(
          "Connect the exact replacement wallet to confirm you control it.",
        );
      requireOpenReplacementKey(nextKey);
      const plan = await this.transport<Plan>("/v3/recovery/prepare", {
        policy,
        newWallet,
        publicKey: toBase64(nextKey.publicKey),
        ...(requireNewWallet ? { requireNewWallet: true } : {}),
        ...(destinationSigner ? { requireDestinationProof: true } : {}),
      });
      if ((requireNewWallet || destinationSigner) && plan?.newWalletVerified !== true)
        throw new Error("The recovery service could not verify a different Solana wallet. Try again when the service supports this check.");
      if (destinationSigner && plan.destinationProofRequired !== true)
        throw new Error(
          "The recovery service could not require confirmation from the replacement wallet.",
        );
      this.checkKey(plan, nextKey);
      if (typeof plan.keyRecord !== "string")
        throw new Error("Missing replacement public key address.");
      address(plan.keyRecord);
      const command = this.checkCommand(plan, {
        kind: RECOVER,
        policy,
        asset: SOL_ASSET,
        amount: "0",
        destination: newWallet,
        nextKey: plan.keyRecord,
        nextKeyHash: keyFingerprint(nextKey.publicKey),
      });
      const { id } = plan;
      const message = fromBase64(plan.message);
      let destinationSignature: string | undefined;
      if (destinationSigner) {
        const walletKey = destinationRecoveryWalletKey(newWallet);
        if (!walletKey)
          throw new Error("Choose a Solana wallet that can sign a message.");
        if (destinationSigner.address() !== newWallet)
          throw new Error(
            "The replacement wallet changed. Review the destination again.",
          );
        const proofMessage = destinationRecoveryMessage(id, message, newWallet);
        const signature = await destinationSigner.signMessage(proofMessage.slice());
        if (destinationSigner.address() !== newWallet)
          throw new Error(
            "The replacement wallet changed. Review the destination again.",
          );
        if (!(signature instanceof Uint8Array) || signature.length !== 64)
          throw new Error("The replacement wallet returned an invalid signature.");
        const proof = Uint8Array.from(signature);
        if (!verifyDestinationRecoverySignature(proof, proofMessage, walletKey))
          throw new Error("The replacement wallet signature could not be verified. Reconnect the wallet and try again.");
        destinationSignature = toBase64(proof);
        unexpiredSeconds(command.expiresAt);
      }
      requireOpenReplacementKey(nextKey);
      const result = await this.transport<Access>("/v3/recovery/complete", {
        id,
        signature: this.signRecovery(key, message),
        ...(destinationSignature ? { destinationSignature } : {}),
      });
      if (
        result.policy !== policy ||
        result.wallet !== newWallet ||
        BigInt(result.epoch) !== BigInt(command.epoch) + 1n
      )
        throw new Error(
          "Recovery result could not be verified. Check the account before retrying.",
        );
      this.access = null;
      return result;
    });
  }
  async deposit(
    asset: string,
    amountAtoms: string,
    signer: {
      address(): string | null;
      signTransaction(t: Transaction): Promise<Transaction>;
    },
  ): Promise<{ signature: string; receipt: string }> {
    return this.exclusive(async () => {
      if (!this.access) throw new Error("Unlock your protected account first.");
      const owner = signer.address();
      if (!owner) throw new Error("Connect the funding wallet.");
      wallet(owner);
      integer(amountAtoms);
      if (BigInt(amountAtoms) <= 0n)
        throw new Error("Enter a positive amount.");
      if (!this.#deployment.assets.some((x) => x.mint === asset))
        throw new Error("This asset is not enabled.");
      const built = await this.transport<{
        transaction: string;
        receipt: string;
      }>("/v3/deposits/build", { asset, amountAtoms, payer: owner });
      const tx = Transaction.from(Buffer.from(fromBase64(built.transaction)));
      const ix = tx.instructions[0],
        payer = new PublicKey(owner),
        config = new PublicKey(this.#deployment.configId),
        program = new PublicKey(this.#deployment.programId);
      if (!ix || tx.instructions.length !== 1 || ix.data.length !== 48)
        throw new Error("The deposit transaction was changed.");
      const nonce = ix.data.subarray(8, 40);
      const receipt = PublicKey.findProgramAddressSync(
        [Buffer.from("in"), config.toBuffer(), payer.toBuffer(), nonce],
        program,
      )[0];
      const keys = [
        meta(payer, true, true),
        meta(config),
        meta(new PublicKey(this.access.policy)),
      ];
      let name: string;
      if (asset === SOL_ASSET) {
        name = "deposit_sol";
        keys.push(
          meta(
            PublicKey.findProgramAddressSync(
              [Buffer.from("sol"), config.toBuffer()],
              program,
            )[0],
            true,
          ),
          meta(receipt, true),
          meta(SystemProgram.programId),
        );
      } else {
        name = "deposit_token";
        const mint = new PublicKey(asset);
        keys.push(
          meta(mint),
          meta(ata(payer, mint), true),
          meta(ata(config, mint), true),
          meta(receipt, true),
          meta(TOKEN),
          meta(ASSOCIATED),
          meta(SystemProgram.programId),
        );
      }
      const expected = new Transaction({
        feePayer: payer,
        recentBlockhash: tx.recentBlockhash!,
      }).add(
        new TransactionInstruction({
          programId: program,
          keys,
          data: Buffer.concat([
            Buffer.from(discriminator(name)),
            nonce,
            writeU64(amountAtoms),
          ]),
        }),
      );
      const reviewed = Buffer.from(expected.serializeMessage());
      if (
        !tx.serializeMessage().equals(reviewed) ||
        built.receipt !== receipt.toBase58()
      )
        throw new Error(
          "The deposit does not match the reviewed account and amount.",
        );
      if (signer.address() !== owner)
        throw new Error("The funding wallet changed.");
      const signed = await signer.signTransaction(tx);
      if (
        signer.address() !== owner ||
        !signed.serializeMessage().equals(reviewed) ||
        !signed.verifySignatures()
      )
        throw new Error("The signed deposit was changed or is incomplete.");
      const result = await this.transport<{
        signature: string;
        receipt: string;
      }>("/v3/deposits/submit", {
        transaction: signed.serialize().toString("base64"),
      });
      if (
        result.receipt !== built.receipt ||
        !signed.signature ||
        result.signature !== base58(signed.signature)
      )
        throw new Error("The deposit receipt does not match.");
      return result;
    });
  }
  lock(): void {
    this.access = null;
  }
}
