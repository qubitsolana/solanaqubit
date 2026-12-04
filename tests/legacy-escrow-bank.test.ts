import assert from "node:assert/strict";
import { test } from "node:test";
import { PublicKey } from "@solana/web3.js";
import { MAX_AMOUNT } from "../src/domain.js";
import { type LegacyEscrowBankAccount, readLegacyEscrowCustody } from "../src/legacy-escrow-bank.js";
import { TOKEN_PROGRAM, tokenAddress } from "../src/vault.js";

const key = (byte: number) => new PublicKey(Buffer.alloc(32, byte));

function fixture(atoms = 42n) {
  const mint = key(21);
  const instance = key(22);
  const freezeAuthority = key(23);
  const escrow = tokenAddress(instance, mint).toBase58();
  const profile = {
    instance: instance.toBase58(), mint: mint.toBase58(), tokenProgram: TOKEN_PROGRAM.toBase58(),
    decimals: 6, freezeAuthority: freezeAuthority.toBase58() as string | null,
  };

  const mintData = Buffer.alloc(82);
  mintData.writeUInt32LE(1);
  mintData.set(key(24).toBytes(), 4);
  mintData.writeBigUInt64LE(atoms, 36);
  mintData.set([profile.decimals, 1], 44);
  mintData.writeUInt32LE(1, 46);
  mintData.set(freezeAuthority.toBytes(), 50);

  const custody = Buffer.alloc(165);
  custody.set(mint.toBytes());
  custody.set(instance.toBytes(), 32);
  custody.writeBigUInt64LE(atoms, 64);
  custody[108] = 1;

  const row = (address: string, data: Buffer): LegacyEscrowBankAccount => ({
    address, owner: profile.tokenProgram, executable: false, lamports: "1", data: data.toString("base64"),
  });
  const accounts = new Map([[profile.mint, row(profile.mint, mintData)], [escrow, row(escrow, custody)]]);
  function mutate(address: string, update: (data: Buffer) => void) {
    const account = accounts.get(address)!;
    const data = Buffer.from(account.data, "base64");
    update(data);
    account.data = data.toString("base64");
  }
  return { profile, escrow, accounts, mutate };
}

test("reads canonical classic escrow custody without losing u64 precision", () => {
  const f = fixture(MAX_AMOUNT);
  assert.equal(readLegacyEscrowCustody(f.profile, f.accounts), MAX_AMOUNT);
  const empty = fixture(0n);
  empty.profile.freezeAuthority = null;
  empty.mutate(empty.profile.mint, (data) => data.writeUInt32LE(0, 46));
  assert.equal(readLegacyEscrowCustody(empty.profile, empty.accounts), 0n);
});

test("requires the reviewed mint and the canonical escrow ATA, both live and Token-owned", () => {
  for (const row of ["mint", "escrow"] as const) {
    for (const patch of [
      { address: key(25).toBase58() }, { owner: key(26).toBase58() }, { executable: true },
      { lamports: "0" }, { lamports: "01" }, { lamports: (MAX_AMOUNT + 1n).toString() },
    ]) {
      const f = fixture();
      const key = row === "mint" ? f.profile.mint : f.escrow;
      Object.assign(f.accounts.get(key)!, patch);
      assert.throws(() => readLegacyEscrowCustody(f.profile, f.accounts));
    }
    const f = fixture();
    f.accounts.delete(row === "mint" ? f.profile.mint : f.escrow);
    assert.throws(() => readLegacyEscrowCustody(f.profile, f.accounts), /missing/i);
  }
});

test("requires the reviewed classic mint program, decimals, initialization and freeze authority", () => {
  for (const patch of [
    { tokenProgram: "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb" },
    { decimals: -1 }, { decimals: 5 }, { freezeAuthority: null }, { freezeAuthority: key(25).toBase58() },
  ]) {
    const f = fixture();
    assert.throws(() => readLegacyEscrowCustody({ ...f.profile, ...patch }, f.accounts));
  }
  for (const offset of [0, 45, 46]) {
    const f = fixture();
    f.mutate(f.profile.mint, (data) => { data[offset] = 2; });
    assert.throws(() => readLegacyEscrowCustody(f.profile, f.accounts));
  }
});

test("rejects frozen, misbound or delegated custody and unsupported account state", () => {
  for (const offset of [0, 32, 72, 108, 109, 121, 129]) {
    const f = fixture();
    f.mutate(f.escrow, (data) => { data[offset] = 2; });
    assert.throws(() => readLegacyEscrowCustody(f.profile, f.accounts));
  }
  for (const malformed of [(data: Buffer) => data.subarray(0, 164), (data: Buffer) => Buffer.concat([data, Buffer.alloc(1)])]) {
    const f = fixture();
    const row = f.accounts.get(f.escrow)!;
    row.data = malformed(Buffer.from(row.data, "base64")).toString("base64");
    assert.throws(() => readLegacyEscrowCustody(f.profile, f.accounts));
  }
  const f = fixture();
  const mint = f.accounts.get(f.profile.mint)!;
  const canonical = mint.data;
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  mint.data = canonical.slice(0, -3) + alphabet[alphabet.indexOf(canonical.at(-3)!) + 1] + "==";
  assert.deepEqual(Buffer.from(mint.data, "base64"), Buffer.from(canonical, "base64"));
  assert.throws(() => readLegacyEscrowCustody(f.profile, f.accounts), /canonical base64/);
});
