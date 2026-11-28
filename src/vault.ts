import { createHash } from "node:crypto";
import {
  Connection,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionInstruction,
} from "@solana/web3.js";
import { Fault, wallet, amount } from "./domain.js";
import type { Command } from "./domain.js";

export const TOKEN_PROGRAM = new PublicKey(
  "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
);
export const ASSOCIATED_PROGRAM = new PublicKey(
  "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL",
);
export function discriminator(kind: string, name: string): Buffer {
  return createHash("sha256").update(`${kind}:${name}`).digest().subarray(0, 8);
}
export function tokenAddress(
  owner: PublicKey,
  mint: PublicKey,
  program = TOKEN_PROGRAM,
): PublicKey {
  return PublicKey.findProgramAddressSync(
    [owner.toBuffer(), program.toBuffer(), mint.toBuffer()],
    ASSOCIATED_PROGRAM,
  )[0];
}
function meta(pubkey: PublicKey, isWritable = false, isSigner = false) {
  return { pubkey, isWritable, isSigner };
}
function u64(value: string): Buffer {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(amount(value));
  return b;
}
export type PreparedPayout = {
  encoded: string;
  signature: string;
  lastValidHeight: number;
};
export interface MessageSigner {
  publicKey: string;
  sign(message: Uint8Array): Promise<Uint8Array>;
}
export interface PayoutRequest {
  id: string;
  mint: string;
  recipient: string;
  amount: string;
  payoutId: Buffer;
}

export class VaultClient {
  readonly program: PublicKey;
  readonly config: PublicKey;
  constructor(
    readonly connection: Connection,
    program: string,
    config: string,
  ) {
    this.program = new PublicKey(program);
    this.config = new PublicKey(config);
  }
  depositAddress(owner: string, nonce: Buffer): PublicKey {
    if (nonce.length !== 32) throw new Error("Deposit nonce must be 32 bytes");
    return PublicKey.findProgramAddressSync(
      [
        Buffer.from("deposit"),
        this.config.toBuffer(),
        new PublicKey(owner).toBuffer(),
        nonce,
      ],
      this.program,
    )[0];
  }
  payoutAddress(id: Buffer): PublicKey {
    if (id.length !== 32) throw new Error("Payout ID must be 32 bytes");
    return PublicKey.findProgramAddressSync(
      [Buffer.from("payout"), this.config.toBuffer(), id],
      this.program,
    )[0];
  }
  depositInstruction(
    owner: string,
    mint: string,
    value: string,
    nonce: Buffer,
  ): TransactionInstruction {
    const payer = new PublicKey(wallet(owner)),
      asset = new PublicKey(mint);
    const policy = PublicKey.findProgramAddressSync(
      [Buffer.from("asset"), this.config.toBuffer(), asset.toBuffer()],
      this.program,
    )[0];
    return new TransactionInstruction({
      programId: this.program,
      data: Buffer.concat([
        discriminator("global", "deposit"),
        nonce,
        u64(value),
      ]),
      keys: [
        meta(payer, true, true),
        meta(this.config),
        meta(asset),
        meta(policy),
        meta(tokenAddress(payer, asset), true),
        meta(tokenAddress(this.config, asset), true),
        meta(this.depositAddress(owner, nonce), true),
        meta(TOKEN_PROGRAM),
        meta(SystemProgram.programId),
      ],
    });
  }
  decodeDeposit(address: PublicKey, data: Buffer): Command {
    if (
      data.length !== 145 ||
      !data.subarray(0, 8).equals(discriminator("account", "DepositReceipt")) ||
      !new PublicKey(data.subarray(8, 40)).equals(this.config)
    )
      throw new Fault("invalid_receipt", "Not a deposit for this vault.");
    const owner = new PublicKey(data.subarray(40, 72)).toBase58();
    const mint = new PublicKey(data.subarray(72, 104)).toBase58();
    const atoms = data.readBigUInt64LE(104).toString();
    const nonce = data.subarray(112, 144);
    if (!this.depositAddress(owner, nonce).equals(address))
      throw new Fault("invalid_receipt", "Invalid deposit address.");
    amount(atoms);
    return {
      id: `deposit:${address.toBase58()}`,
      mint,
      owner,
      recipient: owner,
      amount: atoms,
    };
  }
  async verifiedDeposit(
    address: string,
    minContextSlot?: number,
  ): Promise<Command> {
    const key = new PublicKey(address);
    const account = await this.connection.getAccountInfo(key, {
      commitment: "finalized",
      minContextSlot,
    });
    if (!account || !account.owner.equals(this.program) || account.executable)
      throw new Fault(
        "unfinalized_deposit",
        "No finalized deposit receipt exists.",
        409,
      );
    return this.decodeDeposit(key, account.data);
  }
  async scanDeposits(): Promise<{ receipt: string; command: Command }[]> {
    const accounts = await this.connection.getProgramAccounts(this.program, {
      commitment: "finalized",
      filters: [
        { dataSize: 145 },
        { memcmp: { offset: 8, bytes: this.config.toBase58() } },
      ],
    });
    return accounts
      .filter((x) =>
        x.account.data
          .subarray(0, 8)
          .equals(discriminator("account", "DepositReceipt")),
      )
      .map((x) => ({
        receipt: x.pubkey.toBase58(),
        command: this.decodeDeposit(x.pubkey, x.account.data),
      }));
  }
  async assertDestination(owner: string, mint: string): Promise<void> {
    const recipient = new PublicKey(wallet(owner)),
      asset = new PublicKey(mint);
    const [address, token] = await this.connection.getMultipleAccountsInfo(
      [recipient, tokenAddress(recipient, asset)],
      "finalized",
    );
    if (
      address &&
      (address.executable || !address.owner.equals(SystemProgram.programId))
    )
      throw new Fault("invalid_destination", "Use a regular Solana wallet.");
    if (
      !token ||
      !token.owner.equals(TOKEN_PROGRAM) ||
      token.data.length !== 165 ||
      !new PublicKey(token.data.subarray(0, 32)).equals(asset) ||
      !new PublicKey(token.data.subarray(32, 64)).equals(recipient) ||
      token.data[108] !== 1
    )
      throw new Fault(
        "receiving_account_missing",
        "Set up the destination token account before requesting a payout.",
      );
  }
  async payoutExists(
    p: PayoutRequest,
    minContextSlot?: number,
  ): Promise<boolean> {
    const account = await this.connection.getAccountInfo(
      this.payoutAddress(p.payoutId),
      { commitment: "finalized", minContextSlot },
    );
    if (!account) return false;
    const d = account.data;
    if (
      !account.owner.equals(this.program) ||
      d.length !== 144 ||
      !d.subarray(0, 8).equals(discriminator("account", "PayoutReceipt")) ||
      !new PublicKey(d.subarray(8, 40)).equals(this.config) ||
      !d.subarray(40, 72).equals(p.payoutId) ||
      new PublicKey(d.subarray(72, 104)).toBase58() !== p.recipient ||
      new PublicKey(d.subarray(104, 136)).toBase58() !== p.mint ||
      d.readBigUInt64LE(136) !== BigInt(p.amount)
    )
      throw new Fault(
        "receipt_conflict",
        "The on-chain payout receipt does not match the reservation.",
        409,
      );
    return true;
  }
  async prepare(
    p: PayoutRequest,
    signer: MessageSigner,
  ): Promise<PreparedPayout> {
    await this.assertDestination(p.recipient, p.mint);
    const operator = new PublicKey(signer.publicKey),
      mint = new PublicKey(p.mint),
      recipient = new PublicKey(p.recipient);
    const recent = await this.connection.getLatestBlockhash("finalized");
    const tx = new Transaction({
      feePayer: operator,
      blockhash: recent.blockhash,
      lastValidBlockHeight: recent.lastValidBlockHeight,
    }).add(
      new TransactionInstruction({
        programId: this.program,
        data: Buffer.concat([
          discriminator("global", "payout"),
          p.payoutId,
          u64(p.amount),
        ]),
        keys: [
          meta(operator, true, true),
          meta(this.config),
          meta(mint),
          meta(tokenAddress(this.config, mint), true),
          meta(recipient),
          meta(tokenAddress(recipient, mint), true),
          meta(this.payoutAddress(p.payoutId), true),
          meta(TOKEN_PROGRAM),
          meta(SystemProgram.programId),
        ],
      }),
    );
    tx.addSignature(
      operator,
      Buffer.from(await signer.sign(tx.serializeMessage())),
    );
    if (!tx.verifySignatures())
      throw new Error("Signer returned an invalid transaction signature");
    return {
      encoded: tx.serialize().toString("base64"),
      signature: encode58(tx.signature!),
      lastValidHeight: recent.lastValidBlockHeight,
    };
  }
  async broadcast(encoded: string): Promise<string> {
    return this.connection.sendRawTransaction(Buffer.from(encoded, "base64"), {
      skipPreflight: false,
      maxRetries: 0,
      preflightCommitment: "finalized",
    });
  }
  async blockHeight(): Promise<number> {
    return this.connection.getBlockHeight("finalized");
  }
  async finalizedHead(): Promise<{ slot: number; blockHeight: number }> {
    const info = await this.connection.getEpochInfo("finalized");
    if (
      !Number.isSafeInteger(info.blockHeight) ||
      !Number.isSafeInteger(info.absoluteSlot)
    )
      throw new Error("RPC did not return a valid finalized bank");
    return { slot: info.absoluteSlot, blockHeight: info.blockHeight! };
  }
}

const alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
export function encode58(bytes: Uint8Array): string {
  let n = BigInt("0x" + Buffer.from(bytes).toString("hex"));
  let out = "";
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
