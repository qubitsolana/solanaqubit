import { Buffer } from "buffer";
import {
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionInstruction,
} from "@solana/web3.js";

export type ClientDeployment = {
  domain: string;
  network: string;
  mint: string;
  programId: string;
  configId: string;
  withdrawFeeAtoms: string;
};
export type WalletPort = {
  address(): string | null;
  signMessage(message: Uint8Array): Promise<Uint8Array>;
  signTransaction(transaction: Transaction): Promise<Transaction>;
};
export type Transport = <T>(path: string, body?: unknown) => Promise<T>;
const token = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const associated = new PublicKey(
  "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL",
);
function pda(program: PublicKey, ...seeds: Buffer[]) {
  return PublicKey.findProgramAddressSync(seeds, program)[0];
}
function ata(owner: PublicKey, mint: PublicKey) {
  return pda(associated, owner.toBuffer(), token.toBuffer(), mint.toBuffer());
}
function item(pubkey: PublicKey, isWritable = false, isSigner = false) {
  return { pubkey, isWritable, isSigner };
}
function positive(value: string) {
  if (
    !/^[1-9][0-9]{0,19}$/.test(value) ||
    BigInt(value) > 18446744073709551615n
  )
    throw new Error("Invalid amount");
}
function littleEndian(bytes: Uint8Array, offset: number) {
  let value = 0n;
  for (let i = 7; i >= 0; i--)
    value = (value << 8n) | BigInt(bytes[offset + i]!);
  return value;
}
function signature58(bytes: Uint8Array) {
  const alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  let n = BigInt("0x" + Buffer.from(bytes).toString("hex")),
    out = "";
  while (n) {
    out = alphabet[Number(n % 58n)] + out;
    n /= 58n;
  }
  for (const b of bytes) {
    if (b) break;
    out = "1" + out;
  }
  return out;
}

/** Browser-facing adapter. Transport is supplied by the app's authenticated proxy. */
export class PaymentClient {
  private pending = false;
  constructor(
    readonly deployment: ClientDeployment,
    readonly api: Transport,
    readonly wallet: WalletPort,
  ) {}
  private owner() {
    const owner = this.wallet.address();
    if (!owner) throw new Error("Connect your wallet");
    return owner;
  }
  private same(owner: string) {
    if (this.wallet.address() !== owner)
      throw new Error("Wallet changed during approval");
  }
  private async exclusive<T>(work: () => Promise<T>): Promise<T> {
    if (this.pending)
      throw new Error("A wallet approval is already in progress");
    this.pending = true;
    try {
      return await work();
    } finally {
      this.pending = false;
    }
  }
  async payment(
    action: "send" | "withdraw",
    recipient: string,
    amountAtoms: string,
  ): Promise<unknown> {
    return this.exclusive(async () => {
      positive(amountAtoms);
      const owner = this.owner();
      new PublicKey(recipient);
      const intent = await this.api<{
        id: string;
        message: string;
        expiresAt: string;
      }>("/v2/intents", {
        action,
        recipient,
        mint: this.deployment.mint,
        amountAtoms,
      });
      this.same(owner);
      const prefix = `Solana zer0 payment authorization\nDomain: ${this.deployment.domain}\n`;
      if (!intent.message.startsWith(prefix))
        throw new Error("Unexpected payment domain");
      const p = JSON.parse(intent.message.slice(prefix.length));
      const fields = [
        "version",
        "network",
        "action",
        "owner",
        "recipient",
        "mint",
        "amountAtoms",
        "feeAtoms",
        "id",
        "expiresAt",
      ];
      if (
        Object.keys(p).length !== fields.length ||
        fields.some((k) => !Object.hasOwn(p, k)) ||
        p.version !== 1 ||
        p.network !== this.deployment.network ||
        p.action !== action ||
        p.owner !== owner ||
        p.recipient !== recipient ||
        p.mint !== this.deployment.mint ||
        p.amountAtoms !== amountAtoms ||
        p.feeAtoms !==
          (action === "withdraw" ? this.deployment.withdrawFeeAtoms : "0") ||
        p.id !== intent.id ||
        p.expiresAt !== intent.expiresAt
      )
        throw new Error("Payment differs from the review");
      const expiry = Date.parse(p.expiresAt);
      if (
        !Number.isFinite(expiry) ||
        expiry <= Date.now() ||
        expiry > Date.now() + 310000
      )
        throw new Error("Invalid payment expiry");
      const signature = await this.wallet.signMessage(
        new TextEncoder().encode(intent.message),
      );
      this.same(owner);
      if (Date.now() >= expiry) throw new Error("Payment approval expired");
      return this.api("/v2/intents/execute", {
        id: intent.id,
        signature: Buffer.from(signature).toString("base64"),
      });
    });
  }
  async deposit(
    amountAtoms: string,
  ): Promise<{ signature: string; receipt: string }> {
    return this.exclusive(async () => {
      positive(amountAtoms);
      const owner = this.owner();
      const built = await this.api<{
        transaction: string;
        receipt: string;
        lastValidBlockHeight: number;
      }>("/v2/deposits/build", { amountAtoms });
      this.same(owner);
      const tx = Transaction.from(Buffer.from(built.transaction, "base64")),
        ix = tx.instructions[0];
      const discriminator = Buffer.from(
        await globalThis.crypto.subtle.digest(
          "SHA-256",
          new TextEncoder().encode("global:deposit"),
        ),
      ).subarray(0, 8);
      if (
        tx.instructions.length !== 1 ||
        !ix ||
        ix.data.length !== 48 ||
        !ix.data.subarray(0, 8).equals(discriminator) ||
        littleEndian(ix.data, 40) !== BigInt(amountAtoms)
      )
        throw new Error("Invalid deposit review");
      const wallet = new PublicKey(owner),
        mint = new PublicKey(this.deployment.mint),
        program = new PublicKey(this.deployment.programId),
        config = new PublicKey(this.deployment.configId);
      const nonce = ix.data.subarray(8, 40),
        receipt = pda(
          program,
          Buffer.from("deposit"),
          config.toBuffer(),
          wallet.toBuffer(),
          nonce,
        );
      if (receipt.toBase58() !== built.receipt)
        throw new Error("Invalid deposit receipt");
      const expected = new Transaction({
        feePayer: wallet,
        recentBlockhash: tx.recentBlockhash!,
      }).add(
        new TransactionInstruction({
          programId: program,
          data: ix.data,
          keys: [
            item(wallet, true, true),
            item(config),
            item(mint),
            item(
              pda(
                program,
                Buffer.from("asset"),
                config.toBuffer(),
                mint.toBuffer(),
              ),
            ),
            item(ata(wallet, mint), true),
            item(ata(config, mint), true),
            item(receipt, true),
            item(token),
            item(SystemProgram.programId),
          ],
        }),
      );
      if (!expected.serializeMessage().equals(tx.serializeMessage()))
        throw new Error("Deposit differs from the review");
      const reviewedMessage = Buffer.from(tx.serializeMessage());
      const signed = await this.wallet.signTransaction(tx);
      this.same(owner);
      if (
        !signed.serializeMessage().equals(reviewedMessage) ||
        !signed.verifySignatures()
      )
        throw new Error("Wallet returned a different or unsigned deposit");
      const result = await this.api<{ signature: string; receipt: string }>(
        "/v2/deposits/submit",
        { transaction: signed.serialize().toString("base64") },
      );
      if (
        result.receipt !== built.receipt ||
        result.signature !== signature58(signed.signature!)
      )
        throw new Error("Unexpected submission receipt");
      return result;
    });
  }
}
