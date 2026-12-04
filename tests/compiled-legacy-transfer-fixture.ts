import {
  Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction, type AccountMeta,
} from "@solana/web3.js";
import { ASSOCIATED_PROGRAM, discriminator, tokenAddress, TOKEN_PROGRAM } from "../src/vault.js";
import type { svmConnection } from "./svm.js";

export const COMPILED_LEGACY_ESCROW_PROGRAM = new PublicKey("9tgHa1DcnaSSUtmMsst8ovKTe1Gfxzezn27KnH9xXYeU");
export const COMPILED_RECEIVING_VAULT_PROGRAM = new PublicKey("B6cPFKXvUfofqHcjGQo3mfpw54RYwpyr2EdQUudKL8Ut");
export const UPGRADEABLE_LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
const MEMO_PROGRAM = new PublicKey("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");

function meta(pubkey: PublicKey, isWritable = false, isSigner = false): AccountMeta {
  return { pubkey, isWritable, isSigner };
}

function u64(value: bigint): Buffer {
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64LE(value);
  return bytes;
}

export async function compiledLegacyTransferFixture(
  bank: ReturnType<typeof svmConnection>,
  { amount = 424_200n }: { amount?: bigint } = {},
) {
  const sourceProgram = COMPILED_LEGACY_ESCROW_PROGRAM;
  const receivingProgram = COMPILED_RECEIVING_VAULT_PROGRAM;
  const payer = Keypair.generate();
  const admin = Keypair.generate();
  const operator = Keypair.generate();
  const initiatorSigner = Keypair.generate();
  const instanceSeed = Keypair.generate();
  const mintSigner = Keypair.generate();
  const receivingAdmin = Keypair.generate();
  const receivingOperator = Keypair.generate();
  const seed = instanceSeed.publicKey;
  const mint = mintSigner.publicKey;
  const initiator = initiatorSigner.publicKey;
  const decimals = 6;
  const nonce = 42n;
  const sourcePda = (name: string, ...keys: PublicKey[]) =>
    PublicKey.findProgramAddressSync([Buffer.from(name), ...keys.map((key) => key.toBuffer())], sourceProgram);
  const [instance, instanceBump] = sourcePda("instance", seed);
  const [bitmap, bitmapBump] = sourcePda("withdrawal_bitmap", instance);
  const [operatorPda, operatorBump] = sourcePda("operator", instance, operator.publicKey);
  const [gate, gateBump] = sourcePda("allowed_mint", instance, mint);
  const [eventAuthority] = sourcePda("event_authority");
  const [config] = PublicKey.findProgramAddressSync(
    [Buffer.from("config"), receivingAdmin.publicKey.toBuffer()], receivingProgram,
  );
  const [policy] = PublicKey.findProgramAddressSync(
    [Buffer.from("asset"), config.toBuffer(), mint.toBuffer()], receivingProgram,
  );
  const sourceAta = tokenAddress(instance, mint);
  const receivingAta = tokenAddress(config, mint);
  const initiatorAta = tokenAddress(initiator, mint);
  const payerMeta = meta(payer.publicKey, true, true);
  const sourceEventAccounts = [meta(eventAuthority), meta(sourceProgram)];
  const legacyAdminMeta = meta(admin.publicKey, false, true);

  async function submit(
    instructions: TransactionInstruction[],
    signers = [payer, admin, operator],
  ): Promise<string> {
    bank.expireBlockhash();
    const { blockhash } = await bank.getLatestBlockhash();
    const transaction = new Transaction({ feePayer: payer.publicKey, recentBlockhash: blockhash })
      .add(...instructions);
    transaction.sign(...signers);
    return bank.sendRawTransaction(transaction.serialize());
  }

  function gateInstruction(blocked: boolean, authority = admin.publicKey) {
    return new TransactionInstruction({
      programId: sourceProgram,
      keys: [payerMeta, meta(authority, false, true), meta(instance), meta(mint), meta(gate, true),
        ...sourceEventAccounts],
      data: Buffer.from([2, 1, Number(blocked)]),
    });
  }

  function sweep({
    receiver = config, destinationAta = receivingAta, nonce: releaseNonce = nonce, invalidClose = false,
  }: { receiver?: PublicKey; destinationAta?: PublicKey; nonce?: bigint; invalidClose?: boolean } = {}) {
    const release = new TransactionInstruction({
      programId: sourceProgram,
      keys: [
        payerMeta, meta(operator.publicKey, false, true), meta(instance), meta(bitmap, true), meta(operatorPda),
        meta(mint), meta(gate), meta(destinationAta, true), meta(sourceAta, true), meta(TOKEN_PROGRAM),
        meta(ASSOCIATED_PROGRAM), ...sourceEventAccounts, meta(MEMO_PROGRAM),
        meta(sourcePda("allowed_wallet", instance, receiver)[0]),
        meta(sourcePda("allowed_wallet", instance, initiator)[0]),
      ],
      data: Buffer.concat([
        Buffer.from([7]), u64(amount), receiver.toBuffer(), u64(releaseNonce), initiator.toBuffer(),
      ]),
    });
    return [gateInstruction(false), release, gateInstruction(true, invalidClose ? operator.publicKey : admin.publicKey)];
  }

  for (const account of [payer, admin, operator, initiatorSigner, instanceSeed, receivingAdmin, receivingOperator])
    await bank.requestAirdrop(account.publicKey, 2_000_000_000);
  await submit([new TransactionInstruction({
    programId: sourceProgram,
    keys: [
      payerMeta, legacyAdminMeta, meta(seed, false, true), meta(instance, true), meta(bitmap, true),
      meta(SystemProgram.programId), ...sourceEventAccounts,
    ],
    data: Buffer.from([0, instanceBump, bitmapBump]),
  })], [payer, admin, instanceSeed]);
  await submit([new TransactionInstruction({
    programId: sourceProgram,
    keys: [
      payerMeta, legacyAdminMeta, meta(instance), meta(operator.publicKey), meta(operatorPda, true),
      meta(SystemProgram.programId), ...sourceEventAccounts,
    ],
    data: Buffer.from([3, operatorBump]),
  })], [payer, admin]);

  await submit([
    SystemProgram.createAccount({
      fromPubkey: payer.publicKey, newAccountPubkey: mint, space: 82,
      lamports: await bank.getMinimumBalanceForRentExemption(82), programId: TOKEN_PROGRAM,
    }),
    new TransactionInstruction({
      programId: TOKEN_PROGRAM,
      keys: [meta(mint, true)],
      data: Buffer.concat([Buffer.from([20, decimals]), payer.publicKey.toBuffer(), Buffer.from([0])]),
    }),
  ], [payer, mintSigner]);
  await submit([new TransactionInstruction({
    programId: sourceProgram,
    keys: [
      payerMeta, legacyAdminMeta, meta(instance), meta(mint), meta(gate, true), meta(sourceAta, true),
      meta(SystemProgram.programId), meta(TOKEN_PROGRAM), meta(ASSOCIATED_PROGRAM), ...sourceEventAccounts,
    ],
    data: Buffer.concat([Buffer.from([1, gateBump]), Buffer.alloc(24)]),
  })], [payer, admin]);
  await submit([gateInstruction(true)], [payer, admin]);
  await submit([
    new TransactionInstruction({
      programId: TOKEN_PROGRAM,
      keys: [meta(mint, true), meta(sourceAta, true), meta(payer.publicKey, false, true)],
      data: Buffer.concat([Buffer.from([7]), u64(amount)]),
    }),
    new TransactionInstruction({
      programId: ASSOCIATED_PROGRAM,
      keys: [payerMeta, meta(initiatorAta, true), meta(initiator), meta(mint),
        meta(SystemProgram.programId), meta(TOKEN_PROGRAM)],
      data: Buffer.from([1]),
    }),
  ], [payer]);

  const receivingAdminMeta = meta(receivingAdmin.publicKey, true, true);
  await submit([
    new TransactionInstruction({
      programId: receivingProgram,
      keys: [receivingAdminMeta, meta(config, true), meta(SystemProgram.programId)],
      data: Buffer.concat([discriminator("global", "initialize"), receivingOperator.publicKey.toBuffer()]),
    }),
    new TransactionInstruction({
      programId: receivingProgram,
      keys: [
        receivingAdminMeta, meta(config), meta(mint), meta(policy, true), meta(receivingAta, true),
        meta(TOKEN_PROGRAM), meta(ASSOCIATED_PROGRAM), meta(SystemProgram.programId),
      ],
      data: Buffer.concat([discriminator("global", "set_asset"), Buffer.from([1])]),
    }),
    new TransactionInstruction({
      programId: receivingProgram,
      keys: [receivingAdminMeta, meta(config, true)],
      data: Buffer.concat([
        discriminator("global", "configure"), receivingOperator.publicKey.toBuffer(), Buffer.from([1]),
      ]),
    }),
  ], [payer, receivingAdmin]);

  async function readCustody() {
    const [source, receiving, gates, bitset] = await bank.getMultipleAccountsInfo([sourceAta, receivingAta, gate, bitmap]);
    if (!source || !receiving || gates?.data.length !== 54 || bitset?.data.length !== 8202)
      throw new Error("Compiled fixture custody accounts have an unexpected layout");
    const nonceByte = bitset.data[10 + Number(nonce / 8n)]!;
    return {
      source: source.data.readBigUInt64LE(64),
      receiving: receiving.data.readBigUInt64LE(64),
      depositsBlocked: gates.data[2] === 1,
      withdrawalsBlocked: gates.data[3] === 1,
      nonceConsumed: (nonceByte & (1 << Number(nonce % 8n))) !== 0,
    };
  }

  return {
    bank, payer, admin, operator, initiator, seed, mint, instance, bitmap, gate,
    receivingAdmin, receivingOperator, config, policy, sourceAta, receivingAta, initiatorAta,
    amount, decimals, nonce, sweep, submit, readCustody,
  };
}
