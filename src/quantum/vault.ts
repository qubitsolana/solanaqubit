import {
  Keypair,
  PublicKey,
  SystemProgram,
  TransactionInstruction,
  ComputeBudgetProgram,
  SYSVAR_CLOCK_PUBKEY,
  type AccountInfo,
  type Connection,
} from "@solana/web3.js";
import { Buffer } from "buffer";
import {
  discriminator,
  tokenAddress,
  TOKEN_PROGRAM,
  ASSOCIATED_PROGRAM,
} from "../vault.js";
import {
  keyFingerprint,
  PQ_PUBLIC_KEY_BYTES,
  PQ_SIGNATURE_BYTES,
} from "./crypto.js";
import {
  encodeCommand,
  writeU64,
  type QuantumCommand,
  SOL_ASSET,
} from "./messages.js";

export const QUANTUM_PROGRAM = process.env.ZER0_QUANTUM_BUILD_PROGRAM_ID ?? "8fzJXZMn48p1G2ne5c9YRgxaCcoTa4ZPmPCVpByReC4o";
export const KEY_SPACE = 21936;
export type SubmitQuantum = (
  instructions: TransactionInstruction[],
  extraSigners?: Keypair[],
) => Promise<string>;
const m = (pubkey: PublicKey, isWritable = false, isSigner = false) => ({
  pubkey,
  isWritable,
  isSigner,
});
const u32 = (value: number) => {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(value);
  return b;
};
const u16 = (value: number) => {
  const b = Buffer.alloc(2);
  b.writeUInt16LE(value);
  return b;
};
const vec = (value: Uint8Array) =>
  Buffer.concat([u32(value.length), Buffer.from(value)]);
export type QuantumPolicy = {
  address: string;
  keyRecord: string;
  wallet: string;
  epoch: string;
  nonce: Uint8Array;
};

export class UnverifiedQuantumPolicyError extends Error {}

const SYSVAR_OWNER = new PublicKey("Sysvar1111111111111111111111111111111111111");

/** An empty, non-executable system account has no initialized receipt. */
export function isUninitializedReceiptAccount(account: AccountInfo<Buffer>): boolean {
  return account?.executable === false && account.owner instanceof PublicKey && account.owner.equals(SystemProgram.programId) &&
    Buffer.isBuffer(account.data) && account.data.length === 0;
}

export function isFinalizedClockAccount(account: AccountInfo<Buffer> | null | undefined, slot: number): account is AccountInfo<Buffer> {
  return account?.executable === false && account.owner instanceof PublicKey && account.owner.equals(SYSVAR_OWNER) &&
    Buffer.isBuffer(account.data) && account.data.length === 40 &&
    Number.isSafeInteger(slot) && slot >= 0 && account.data.readBigUInt64LE(0) === BigInt(slot);
}

export function outboundReceiptAddress(
  program: PublicKey,
  config: PublicKey,
  nonce: Uint8Array,
): PublicKey {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("out"), config.toBuffer(), Buffer.from(nonce)],
    program,
  )[0];
}

export class QuantumVault {
  readonly program: PublicKey;
  readonly config: PublicKey;
  readonly payer: PublicKey;
  constructor(
    readonly connection: Connection,
    program: string,
    config: string,
    payer: string,
    readonly submit: SubmitQuantum,
  ) {
    this.program = new PublicKey(program);
    this.config = new PublicKey(config);
    this.payer = new PublicKey(payer);
  }
  private ix(
    name: string,
    keys: ReturnType<typeof m>[],
    data: Uint8Array = new Uint8Array(),
  ): TransactionInstruction {
    return new TransactionInstruction({
      programId: this.program,
      keys,
      data: Buffer.concat([discriminator("global", name), Buffer.from(data)]),
    });
  }
  policyAddress(nonce: Uint8Array): PublicKey {
    return PublicKey.findProgramAddressSync(
      [Buffer.from("policy"), this.config.toBuffer(), Buffer.from(nonce)],
      this.program,
    )[0];
  }
  proofAddress(key: string, nonce: Uint8Array): PublicKey {
    return PublicKey.findProgramAddressSync(
      [
        Buffer.from("proof"),
        this.config.toBuffer(),
        new PublicKey(key).toBuffer(),
        this.payer.toBuffer(),
        Buffer.from(nonce),
      ],
      this.program,
    )[0];
  }
  receiptAddress(
    nonce: Uint8Array,
    direction: "in" | "out",
    payer = this.payer,
  ): PublicKey {
    if (direction !== "in")
      return outboundReceiptAddress(this.program, this.config, nonce);
    return PublicKey.findProgramAddressSync(
      [
        Buffer.from("in"),
        this.config.toBuffer(),
        payer.toBuffer(),
        Buffer.from(nonce),
      ],
      this.program,
    )[0];
  }
  solPool(): PublicKey {
    return PublicKey.findProgramAddressSync(
      [Buffer.from("sol"), this.config.toBuffer()],
      this.program,
    )[0];
  }
  operatorHistoryAddress(fingerprint: Uint8Array): PublicKey {
    if (fingerprint.length !== 32) throw new Error("Invalid operator fingerprint.");
    return PublicKey.findProgramAddressSync([
      Buffer.from("operator-key"), this.config.toBuffer(), Buffer.from(fingerprint),
    ], this.program)[0];
  }
  async configuration(): Promise<{ operatorKey: string; domain: Uint8Array; operatorEpoch?: string }> {
    const a = await this.connection.getAccountInfo(this.config, "finalized");
    if (
      !a ||
      !a.owner.equals(this.program) ||
      a.data.length !== 113 ||
      !a.data.subarray(0, 8).equals(discriminator("account", "QuantumConfig"))
    )
      throw new Error("Quantum vault configuration is not verified.");
    return {
      operatorKey: new PublicKey(a.data.subarray(40, 72)).toBase58(),
      domain: Uint8Array.from(a.data.subarray(72, 104)),
      operatorEpoch: a.data.readBigUInt64LE(105).toString(),
    };
  }
  async policy(address: string): Promise<QuantumPolicy> {
    return (await this.policyWithContext(address)).policy;
  }
  async policyWithContext(
    address: string,
  ): Promise<{ policy: QuantumPolicy; slot: number }> {
    const key = new PublicKey(address),
      response = await this.connection.getAccountInfoAndContext(
        key,
        "finalized",
      ),
      a = response.value;
    const slot = response.context?.slot;
    if (!Number.isSafeInteger(slot) || slot < 0)
      throw new Error("Quantum policy RPC returned an invalid finalized slot.");
    if (
      !a ||
      a.executable !== false ||
      !(a.owner instanceof PublicKey) ||
      !a.owner.equals(this.program) ||
      !Buffer.isBuffer(a.data) ||
      a.data.length !== 145 ||
      !a.data
        .subarray(0, 8)
        .equals(discriminator("account", "QuantumPolicy")) ||
      !new PublicKey(a.data.subarray(8, 40)).equals(this.config)
    )
      throw new UnverifiedQuantumPolicyError("Quantum account is not verified.");
    const nonce = Uint8Array.from(a.data.subarray(112, 144));
    if (!this.policyAddress(nonce).equals(key))
      throw new UnverifiedQuantumPolicyError("Quantum account address does not match.");
    return {
      policy: {
        address,
        keyRecord: new PublicKey(a.data.subarray(40, 72)).toBase58(),
        wallet: new PublicKey(a.data.subarray(72, 104)).toBase58(),
        epoch: a.data.readBigUInt64LE(104).toString(),
        nonce,
      },
      slot,
    };
  }
  async publicKey(record: string): Promise<Uint8Array> {
    const a = await this.connection.getAccountInfo(
      new PublicKey(record),
      "finalized",
    );
    if (
      !a ||
      !a.owner.equals(this.program) ||
      a.data.length !== KEY_SPACE ||
      !a.data.subarray(0, 8).equals(discriminator("account", "QuantumKey")) ||
      a.data.readBigUInt64LE(72) !== 1n
    )
      throw new Error("Quantum key has not been prepared.");
    const raw = Uint8Array.from(a.data.subarray(80, 80 + PQ_PUBLIC_KEY_BYTES));
    if (!Buffer.from(keyFingerprint(raw)).equals(a.data.subarray(40, 72)))
      throw new Error("Quantum public key fingerprint is invalid.");
    return raw;
  }
  async createKey(
    publicKey: Uint8Array,
    record = Keypair.generate(),
  ): Promise<string> {
    if (publicKey.length !== PQ_PUBLIC_KEY_BYTES)
      throw new Error("Invalid quantum public key.");
    const existing = await this.connection.getAccountInfo(
      record.publicKey,
      "finalized",
    );
    if (existing) {
      if (
        !existing.owner.equals(this.program) ||
        existing.data.length !== KEY_SPACE ||
        !existing.data
          .subarray(0, 8)
          .equals(discriminator("account", "QuantumKey")) ||
        !existing.data
          .subarray(40, 72)
          .equals(Buffer.from(keyFingerprint(publicKey)))
      )
        throw new Error("Key allocation does not match this public key.");
      if (existing.data.readBigUInt64LE(72) === 1n) {
        if (
          !Buffer.from(
            await this.publicKey(record.publicKey.toBase58()),
          ).equals(Buffer.from(publicKey))
        )
          throw new Error("Prepared key does not match.");
        return record.publicKey.toBase58();
      }
      if (!new PublicKey(existing.data.subarray(8, 40)).equals(this.payer))
        throw new Error("Key allocation has another upload authority.");
    } else {
      const rent =
        await this.connection.getMinimumBalanceForRentExemption(KEY_SPACE);
      await this.submit(
        [
          SystemProgram.createAccount({
            fromPubkey: this.payer,
            newAccountPubkey: record.publicKey,
            space: KEY_SPACE,
            lamports: rent,
            programId: this.program,
          }),
          this.ix(
            "initialize_key",
            [m(this.payer, false, true), m(record.publicKey, true)],
            keyFingerprint(publicKey),
          ),
        ],
        [record],
      );
    }
    for (let offset = 0; offset < publicKey.length; offset += 800)
      await this.submit([
        this.ix(
          "write_key",
          [m(this.payer, false, true), m(record.publicKey, true)],
          Buffer.concat([
            u16(offset),
            vec(publicKey.subarray(offset, offset + 800)),
          ]),
        ),
      ]);
    await this.submit([
      ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }),
      this.ix("prepare_key", [m(record.publicKey, true)]),
    ]);
    return record.publicKey.toBase58();
  }
  async initialize(operatorKey: string, domain: Uint8Array): Promise<string> {
    if (domain.length !== 32) throw new Error("Invalid quantum domain.");
    const fingerprint = keyFingerprint(await this.publicKey(operatorKey));
    return this.submit([
      this.ix(
        "initialize",
        [
          m(this.payer, true, true),
          m(new PublicKey(operatorKey)),
          m(this.config, true),
          m(this.solPool(), true),
          m(this.operatorHistoryAddress(fingerprint), true),
          m(SystemProgram.programId),
        ],
        Buffer.concat([Buffer.from(domain), Buffer.from(fingerprint)]),
      ),
    ]);
  }
  async rotateOperator(proof: PublicKey, nextKey: string, nextFingerprint: Uint8Array): Promise<string> {
    return this.submit([this.ix("rotate_operator", [
      m(this.payer, true, true), m(this.config, true), m(proof, true),
      m(new PublicKey(nextKey)), m(this.operatorHistoryAddress(nextFingerprint), true),
      m(SystemProgram.programId),
    ])]);
  }
  async proof(
    keyRecord: string,
    command: QuantumCommand,
    signature: Uint8Array,
  ): Promise<PublicKey> {
    if (signature.length !== PQ_SIGNATURE_BYTES)
      throw new Error("Invalid quantum signature length.");
    const key = new PublicKey(keyRecord),
      proof = this.proofAddress(keyRecord, command.nonce);
    const existing = await this.connection.getAccountInfo(proof, "finalized");
    if (existing) {
      if (
        !existing.owner.equals(this.program) ||
        !existing.data
          .subarray(0, 8)
          .equals(discriminator("account", "Proof")) ||
        !new PublicKey(existing.data.subarray(72, 104)).equals(key) ||
        !existing.data.subarray(104, 321).equals(encodeCommand(command))
      )
        throw new Error("Existing authorization does not match.");
      if (existing.data[2746])
        throw new Error("This authorization has already been consumed.");
      if (existing.data[2745]) return proof;
    } else
      await this.submit([
        this.ix(
          "start_proof",
          [
            m(this.payer, true, true),
            m(this.config),
            m(key),
            m(proof, true),
            m(SystemProgram.programId),
          ],
          encodeCommand(command),
        ),
      ]);
    for (let offset = 0; offset < signature.length; offset += 800)
      await this.submit([
        this.ix(
          "write_proof",
          [m(this.payer, false, true), m(proof, true)],
          Buffer.concat([
            u16(offset),
            vec(signature.subarray(offset, offset + 800)),
          ]),
        ),
      ]);
    await this.submit([
      ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }),
      this.ix("verify_proof", [m(this.config), m(key), m(proof, true)]),
    ]);
    return proof;
  }
  register(proof: PublicKey, policy: PublicKey): Promise<string> {
    return this.submit([
      this.ix("register", [
        m(this.payer, true, true),
        m(this.config),
        m(proof, true),
        m(policy, true),
        m(SystemProgram.programId),
      ]),
    ]);
  }
  recover(
    proof: PublicKey,
    policy: PublicKey,
    nextKey: string,
  ): Promise<string> {
    return this.submit([
      this.ix("recover", [
        m(this.config),
        m(policy, true),
        m(proof, true),
        m(new PublicKey(nextKey)),
      ]),
    ]);
  }
  depositInstruction(
    policy: string,
    asset: string,
    value: string,
    nonce: Uint8Array,
    payer = this.payer,
  ): TransactionInstruction {
    if (nonce.length !== 32 || BigInt(value) <= 0n)
      throw new Error("Invalid deposit.");
    const receipt = this.receiptAddress(nonce, "in", payer),
      data = Buffer.concat([Buffer.from(nonce), writeU64(value)]);
    if (asset === SOL_ASSET)
      return this.ix(
        "deposit_sol",
        [
          m(payer, true, true),
          m(this.config),
          m(new PublicKey(policy)),
          m(this.solPool(), true),
          m(receipt, true),
          m(SystemProgram.programId),
        ],
        data,
      );
    const mint = new PublicKey(asset);
    return this.ix(
      "deposit_token",
      [
        m(payer, true, true),
        m(this.config),
        m(new PublicKey(policy)),
        m(mint),
        m(tokenAddress(payer, mint), true),
        m(tokenAddress(this.config, mint), true),
        m(receipt, true),
        m(TOKEN_PROGRAM),
        m(ASSOCIATED_PROGRAM),
        m(SystemProgram.programId),
      ],
      data,
    );
  }
  withdrawInstruction(
    command: QuantumCommand,
    ownerProof: PublicKey,
    operatorProof: PublicKey,
  ): TransactionInstruction {
    const receipt = this.receiptAddress(command.nonce, "out"),
      policy = new PublicKey(command.policy),
      destination = new PublicKey(command.destination);
    const head = [
      m(this.payer, true, true),
      m(this.config),
      m(policy),
      m(ownerProof, true),
      m(operatorProof, true),
    ];
    if (command.asset === SOL_ASSET)
      return this.ix("withdraw_sol", [
        ...head,
        m(this.solPool(), true),
        m(destination, true),
        m(receipt, true),
        m(SystemProgram.programId),
      ]);
    const mint = new PublicKey(command.asset);
    return this.ix("withdraw_token", [
      ...head,
      m(mint),
      m(tokenAddress(this.config, mint), true),
      m(destination),
      m(tokenAddress(destination, mint), true),
      m(receipt, true),
      m(TOKEN_PROGRAM),
      m(SystemProgram.programId),
    ]);
  }
  async receipt(address: string): Promise<{
    policy: string;
    asset: string;
    amount: string;
    direction: number;
    wallet: string;
    nonce: Uint8Array;
  }> {
    const result = await this.findReceipt(address);
    if (!result) throw new Error("No finalized quantum vault receipt exists.");
    return result;
  }
  async findReceipt(
    address: string,
    minContextSlot?: number,
  ): Promise<{
    policy: string;
    asset: string;
    amount: string;
    direction: number;
    wallet: string;
    nonce: Uint8Array;
  } | null> {
    if (minContextSlot !== undefined && (!Number.isSafeInteger(minContextSlot) || minContextSlot < 0))
      throw new Error("Invalid minimum finalized receipt slot.");
    const { context, value: a } = await this.connection.getAccountInfoAndContext(
      new PublicKey(address),
      { commitment: "finalized", minContextSlot },
    );
    if (!Number.isSafeInteger(context?.slot) || context.slot < (minContextSlot ?? 0))
      throw new Error("Quantum receipt RPC returned a stale finalized slot.");
    if (a === null || isUninitializedReceiptAccount(a)) return null;
    if (
      !a ||
      a.executable !== false ||
      !(a.owner instanceof PublicKey) ||
      !a.owner.equals(this.program) ||
      !Buffer.isBuffer(a.data) ||
      a.data.length !== 177 ||
      !a.data.subarray(0, 8).equals(discriminator("account", "Receipt")) ||
      !new PublicKey(a.data.subarray(8, 40)).equals(this.config)
    )
      throw new Error("No finalized quantum vault receipt exists.");
    const nonce = Uint8Array.from(a.data.subarray(72, 104)),
      direction = a.data[176]!,
      payer = new PublicKey(a.data.subarray(136, 168));
    if (direction !== 0 && direction !== 1)
      throw new Error("Invalid receipt direction.");
    if (
      !this.receiptAddress(nonce, direction === 0 ? "in" : "out", payer).equals(
        new PublicKey(address),
      )
    )
      throw new Error("Receipt address is invalid.");
    return {
      policy: new PublicKey(a.data.subarray(40, 72)).toBase58(),
      asset: new PublicKey(a.data.subarray(104, 136)).toBase58(),
      wallet: payer.toBase58(),
      amount: a.data.readBigUInt64LE(168).toString(),
      direction,
      nonce,
    };
  }
  async clockWithContext(): Promise<{ unixTimestamp: number; slot: number }> {
    const result = await this.connection.getAccountInfoAndContext(
      SYSVAR_CLOCK_PUBKEY,
      "finalized",
    );
    const slot = result.context?.slot;
    if (!Number.isSafeInteger(slot) || slot < 0)
      throw new Error("Quantum clock RPC returned an invalid finalized slot.");
    if (!isFinalizedClockAccount(result.value, slot))
      throw new Error("Finalized chain clock is unavailable.");
    const unixTimestamp = Number(result.value.data.readBigInt64LE(32));
    if (!Number.isSafeInteger(unixTimestamp))
      throw new Error("Invalid finalized clock.");
    return { unixTimestamp, slot };
  }
}
