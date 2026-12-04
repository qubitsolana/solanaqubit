import assert from "node:assert/strict";
import { Keypair, PublicKey, SystemProgram, TransactionInstruction } from "@solana/web3.js";
import { ASSOCIATED_PROGRAM, TOKEN_PROGRAM, tokenAddress } from "../src/vault.js";
import type { quantumFixture } from "./quantum-fixture.js";

const decimals = 6;
const mintSize = 82;
const tokenAccountSize = 165;
const meta = (pubkey: PublicKey, isWritable = false, isSigner = false) => ({ pubkey, isWritable, isSigner });

export async function fencedSplFixture(
  f: Awaited<ReturnType<typeof quantumFixture>>,
  supplyAtoms = 2_000_000n,
) {
  const mintSigner = Keypair.generate();
  const mint = mintSigner.publicKey;
  const payer = f.payer.publicKey;
  const ata = (owner: PublicKey) => tokenAddress(owner, mint);

  async function accountData(account: PublicKey) {
    const info = await f.connection.getAccountInfo(account, "finalized");
    assert.ok(info && !info.executable && info.owner.equals(TOKEN_PROGRAM), "Expected a classic SPL token account");
    assert.equal(info.data.length, tokenAccountSize);
    assert.ok(info.data.subarray(0, 32).equals(mint.toBuffer()), "Unexpected classic SPL mint");
    assert.equal(info.data[108], 1, "Expected an initialized token account");
    return info.data;
  }

  async function createAta(owner: PublicKey) {
    const account = ata(owner);
    await f.submit([
      new TransactionInstruction({
        programId: ASSOCIATED_PROGRAM,
        keys: [
          meta(payer, true, true), meta(account, true), meta(owner), meta(mint),
          meta(SystemProgram.programId), meta(TOKEN_PROGRAM),
        ],
        data: Buffer.from([1]),
      }),
    ]);
    assert.ok((await accountData(account)).subarray(32, 64).equals(owner.toBuffer()), "Unexpected classic SPL owner");
    return account;
  }

  async function balanceAtoms(account: PublicKey): Promise<bigint> {
    return (await accountData(account)).readBigUInt64LE(64);
  }

  await f.submit([
    SystemProgram.createAccount({
      fromPubkey: payer,
      newAccountPubkey: mint,
      space: mintSize,
      lamports: await f.connection.getMinimumBalanceForRentExemption(mintSize),
      programId: TOKEN_PROGRAM,
    }),
    new TransactionInstruction({
      programId: TOKEN_PROGRAM,
      keys: [meta(mint, true)],
      data: Buffer.concat([Buffer.from([20, decimals]), payer.toBuffer(), Buffer.from([0])]),
    }),
  ], [mintSigner]);
  const fundingAta = await createAta(payer);
  const mintTo = Buffer.alloc(9);
  mintTo[0] = 7;
  mintTo.writeBigUInt64LE(supplyAtoms, 1);
  await f.submit([
    new TransactionInstruction({
      programId: TOKEN_PROGRAM,
      keys: [meta(mint, true), meta(fundingAta, true), meta(payer, false, true)],
      data: mintTo,
    }),
  ]);
  assert.equal(await balanceAtoms(fundingAta), supplyAtoms);

  return { mint, asset: mint.toBase58(), decimals, fundingAta, ata, createAta, balanceAtoms };
}
