import { ed25519 } from "@noble/curves/ed25519";
import {
  Keypair,
  Message,
  PublicKey,
  Transaction,
  TransactionInstruction,
  type AccountMeta,
} from "@solana/web3.js";
import type {
  LegacyCustodyTransferEvidence,
  LegacyCustodyTransferReview,
} from "../src/legacy-custody-transfer.js";
import type { LegacyWithdrawalCutoverReview } from "../src/legacy-withdrawal-cutover.js";
import type { reconcileLegacyEscrowCustody } from "../src/legacy-escrow-custody.js";
import type { MigrationReceiver } from "../src/migration.js";
import { ASSOCIATED_PROGRAM, encode58, tokenAddress, TOKEN_PROGRAM } from "../src/vault.js";

type Custody = ReturnType<typeof reconcileLegacyEscrowCustody>;

const memo = new PublicKey("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");
const tag = Buffer.from("e445a52e51cb9a1d", "hex");

export function syntheticLegacyReceiverConfig(program: PublicKey, seed: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync([Buffer.from("config"), seed.toBuffer()], program)[0];
}

export function syntheticTransferKey(byte: number): PublicKey {
  return new PublicKey(Buffer.alloc(32, byte));
}

function bytes64(value: bigint): Buffer {
  const data = Buffer.alloc(8);
  data.writeBigUInt64LE(value);
  return data;
}

const meta = (pubkey: PublicKey, isWritable = false, isSigner = false): AccountMeta =>
  ({ pubkey, isWritable, isSigner });

export function addLegacyTransferFixture(
  payment: LegacyWithdrawalCutoverReview,
  receiver: MigrationReceiver,
  custody: Custody,
) {
  // These three signing seeds belong only to this offline test fixture.
  const [payer, admin, operator] = [201, 202, 203].map((byte) =>
    Keypair.fromSeed(Buffer.alloc(32, byte))) as [Keypair, Keypair, Keypair];
  const initiator = Keypair.fromSeed(Buffer.alloc(32, 204)).publicKey;
  const signers = new Map([payer, admin, operator].map((key) => [key.publicKey.toBase58(), key]));
  const { escrow, archive, mints } = payment.deposit;
  const program = new PublicKey(escrow.programId);
  const seed = new PublicKey(escrow.instanceSeed);
  const instance = new PublicKey(escrow.instance);
  const config = new PublicKey(receiver.configId);
  const derive = (name: string, ...keys: PublicKey[]) =>
    PublicKey.findProgramAddressSync([Buffer.from(name), ...keys.map((key) => key.toBuffer())], program)[0];
  const eventAuthority = derive("event_authority");
  const bitmap = derive("withdrawal_bitmap", instance);
  const lower = payment.escrowThrough;
  const transferBlock = { slot: lower.slot + 1, blockhash: syntheticTransferKey(205).toBase58() };
  const through = { slot: lower.slot + 2, blockhash: syntheticTransferKey(206).toBase58() };
  const highestUsedNonce = payment.nonces.reduce((max, { nonce }) =>
    BigInt(nonce) > max ? BigInt(nonce) : max, BigInt(payment.escrowPriorNonceCeiling));
  const transfers = custody.mints.filter(({ closingAtoms }) => closingAtoms !== "0");

  function buildTransaction(asset: Custody["mints"][number], nonce: bigint, amount = BigInt(asset.closingAtoms)) {
    const mint = new PublicKey(asset.mint);
    const decimals = mints.find((entry) => entry.mint === asset.mint)!.escrowDecimals;
    const allowedMint = derive("allowed_mint", instance, mint);
    const sourceAta = tokenAddress(instance, mint);
    const targetAta = tokenAddress(config, mint);
    const gate = (blocked: number) => new TransactionInstruction({
      programId: program,
      keys: [
        meta(payer.publicKey, true, true), meta(admin.publicKey, false, true), meta(instance),
        meta(mint), meta(allowedMint, true), meta(eventAuthority), meta(program),
      ],
      data: Buffer.from([2, 1, blocked]),
    });
    const release = new TransactionInstruction({
      programId: program,
      keys: [
        meta(payer.publicKey, true, true), meta(operator.publicKey, false, true), meta(instance),
        meta(bitmap, true), meta(derive("operator", instance, operator.publicKey)), meta(mint),
        meta(allowedMint), meta(targetAta, true), meta(sourceAta, true), meta(TOKEN_PROGRAM),
        meta(ASSOCIATED_PROGRAM), meta(eventAuthority), meta(program), meta(memo),
        meta(derive("allowed_wallet", instance, config)), meta(derive("allowed_wallet", instance, initiator)),
      ],
      data: Buffer.concat([
        Buffer.from([7]), bytes64(amount), config.toBuffer(), bytes64(nonce), initiator.toBuffer(),
      ]),
    });
    const compiled = new Transaction({ feePayer: payer.publicKey, recentBlockhash: lower.blockhash })
      .add(gate(0), release, gate(1)).compileMessage();
    const indexOf = (key: PublicKey) => compiled.accountKeys.findIndex((entry) => entry.equals(key));
    const inner = (programId: PublicKey, accounts: PublicKey[], data: Buffer) => ({
      programIdIndex: indexOf(programId),
      accounts: accounts.map(indexOf),
      data: encode58(data),
      stackHeight: 2,
    });
    const gateEvent = (blocked: number) => inner(program, [eventAuthority], Buffer.concat([
      tag, Buffer.from([2]), seed.toBuffer(), mint.toBuffer(), Buffer.from([1, blocked]),
    ]));
    const releaseEvent = inner(program, [eventAuthority], Buffer.concat([
      tag, Buffer.from([7]), seed.toBuffer(), operator.publicKey.toBuffer(), bytes64(amount),
      config.toBuffer(), mint.toBuffer(),
    ]));
    const transfer = inner(TOKEN_PROGRAM, [sourceAta, mint, targetAta, instance],
      Buffer.concat([Buffer.from([12]), bytes64(amount), Buffer.from([decimals])]));
    const balance = (ata: PublicKey, owner: PublicKey, amountAtoms: string) => ({
      accountIndex: indexOf(ata), mint: mint.toBase58(), owner: owner.toBase58(),
      programId: TOKEN_PROGRAM.toBase58(), uiTokenAmount: { amount: amountAtoms, decimals },
    });
    const transaction = {
      version: "legacy" as const,
      transaction: {
        signatures: [] as string[],
        message: {
          header: compiled.header,
          accountKeys: compiled.accountKeys.map((key) => key.toBase58()),
          instructions: compiled.instructions,
          recentBlockhash: compiled.recentBlockhash,
        },
      },
      meta: {
        err: null as null | { InstructionError: [number, string] },
        innerInstructions: [
          { index: 0, instructions: [gateEvent(0)] },
          { index: 1, instructions: [transfer, releaseEvent] },
          { index: 2, instructions: [gateEvent(1)] },
        ],
        preTokenBalances: [balance(sourceAta, instance, amount.toString()), balance(targetAta, config, "0")],
        postTokenBalances: [balance(sourceAta, instance, "0"), balance(targetAta, config, amount.toString())],
      },
    };
    sign(transaction);
    return transaction;
  }

  function sign(candidate: { transaction: { message: ConstructorParameters<typeof Message>[0]; signatures: string[] } }) {
    const { message } = candidate.transaction;
    const bytes = new Message(message).serialize();
    candidate.transaction.signatures = message.accountKeys.slice(0, message.header.numRequiredSignatures)
      .map((key) => {
        const signer = signers.get(new PublicKey(key).toBase58());
        if (!signer) throw new Error("Unexpected synthetic transaction signer");
        return encode58(ed25519.sign(bytes, signer.secretKey.subarray(0, 32)));
      });
  }

  const review: LegacyCustodyTransferReview = {
    through, admin: admin.publicKey.toBase58(), operator: operator.publicKey.toBase58(),
    payments: transfers.map(({ mint }, index) => ({
      mint, initiator: initiator.toBase58(), nonce: (highestUsedNonce + 1n + BigInt(index)).toString(),
    })),
  };
  const transactions = transfers.map((asset, index) =>
    buildTransaction(asset, BigInt(review.payments[index]!.nonce)));
  const blocks = [
    { ...transferBlock, parentSlot: lower.slot, previousBlockhash: lower.blockhash, transactions },
    { ...through, parentSlot: transferBlock.slot, previousBlockhash: transferBlock.blockhash, transactions: [] },
  ];
  const evidence = {
    archives: archive.providers.map((provider) =>
      ({ provider, genesisHash: archive.genesisHash, blocks: structuredClone(blocks) })) as [
      { provider: string; genesisHash: string; blocks: typeof blocks },
      { provider: string; genesisHash: string; blocks: typeof blocks },
    ],
  } satisfies LegacyCustodyTransferEvidence;
  return { review, evidence, sign, buildTransaction, transferBlock };
}

export function legacyTransferUnitFixture(amount = "9007199254740997") {
  const key = (byte: number) => syntheticTransferKey(byte).toBase58();
  const program = syntheticTransferKey(207);
  const seed = syntheticTransferKey(208);
  const instance = PublicKey.findProgramAddressSync([Buffer.from("instance"), seed.toBuffer()], program)[0];
  const mint = key(209);
  const genesisHash = key(210);
  const privateGenesis = key(211);
  const archive = {
    providers: ["public-first", "public-second"] as const,
    genesisHash,
    lower: { slot: 100, blockhash: key(212) },
    upper: { slot: 110, blockhash: key(213) },
  };
  const depositPause = {
    signature: encode58(Buffer.alloc(64, 214)), slot: 110, transactionIndex: 0, instructionIndex: 0,
    innerIndex: null,
  };
  const privateAnchor = { slot: 200, blockhash: key(215) };
  const payment: LegacyWithdrawalCutoverReview = {
    deposit: {
      escrow: {
        programId: program.toBase58(), instance: instance.toBase58(), instanceSeed: seed.toBase58(),
        releaseSha256: "a".repeat(64),
      },
      archive,
      channel: { provider: "private-first", genesisHash: privateGenesis, through: privateAnchor },
      mints: [{
        mint, escrowTokenProgram: TOKEN_PROGRAM.toBase58(), escrowDecimals: 6, channelMint: key(216),
        tokenProgram: TOKEN_PROGRAM.toBase58(), mintAuthority: key(217), pause: depositPause,
      }],
    },
    escrowThrough: { slot: 120, blockhash: key(218) },
    escrowPriorNonceCeiling: "5",
    channelArchive: {
      providers: ["private-first", "private-second"], genesisHash: privateGenesis,
      lower: { slot: 190, blockhash: key(219) }, upper: privateAnchor,
    },
    withdrawalProgram: { programId: key(220), releaseSha256: "b".repeat(64) },
    releasePauses: [{
      mint, pause: { ...depositPause, slot: 120, signature: encode58(Buffer.alloc(64, 221)) },
    }],
    nonces: [{ sourceEventId: "synthetic-withdrawal", nonce: "42" }],
  };
  const receiverProgram = syntheticTransferKey(222);
  const receiver: MigrationReceiver = {
    ledgerId: "11111111-1111-4111-8111-111111111111",
    programId: receiverProgram.toBase58(),
    configId: syntheticLegacyReceiverConfig(receiverProgram, syntheticTransferKey(223)).toBase58(),
    genesisHash, releaseSha256: "c".repeat(64), assets: [{ mint, decimals: 6 }],
  };
  const custody: Custody = {
    custodySha256: "d".repeat(64),
    mints: [{ mint, openingAtoms: "0", closingAtoms: amount, depositedAtoms: amount, paidAtoms: "0" }],
  };
  return { payment, receiver, custody, mint, ...addLegacyTransferFixture(payment, receiver, custody) };
}
