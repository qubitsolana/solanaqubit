import { PublicKey } from "@solana/web3.js";
import { amount } from "./domain.js";
import { address } from "./legacy-mint-gate.js";
import { TOKEN_PROGRAM, tokenAddress } from "./vault.js";

export type LegacyEscrowBankAccount = {
  address: string;
  owner: string;
  lamports: string;
  executable: boolean;
  data: string;
};

type CustodyProfile = {
  instance: string;
  mint: string;
  tokenProgram: string;
  decimals: number;
  freezeAuthority: string | null;
};

function accountData(
  accounts: ReadonlyMap<string, LegacyEscrowBankAccount>,
  key: string,
  size: number,
): Buffer {
  const row = accounts.get(key);
  if (!row || row.address !== key || row.owner !== TOKEN_PROGRAM.toBase58() ||
      row.executable !== false || typeof row.data !== "string" ||
      row.data.length !== 4 * Math.ceil(size / 3))
    throw new Error("Missing or invalid classic SPL escrow bank account.");
  amount(row.lamports);
  const data = Buffer.from(row.data, "base64");
  if (data.length !== size || data.toString("base64") !== row.data)
    throw new Error("Use exact classic SPL account lengths and canonical base64.");
  return data;
}

function optionalAuthority(data: Buffer, offset: number): string | null {
  const tag = data.readUInt32LE(offset);
  if (tag === 0) return null;
  if (tag === 1) return new PublicKey(data.subarray(offset + 4, offset + 36)).toBase58();
  throw new Error("Invalid classic SPL mint authority encoding.");
}

/** Decodes reviewed custody from raw rows at a caller-verified exact bank. */
export function readLegacyEscrowCustody(
  profile: CustodyProfile,
  accounts: ReadonlyMap<string, LegacyEscrowBankAccount>,
): bigint {
  if (profile.tokenProgram !== TOKEN_PROGRAM.toBase58())
    throw new Error("Escrow bank custody supports only the classic SPL Token program.");
  const mint = address(profile.mint);
  const instance = address(profile.instance);
  if (!Number.isInteger(profile.decimals) || profile.decimals < 0 || profile.decimals > 255)
    throw new Error("Review the expected classic SPL mint decimals.");
  if (profile.freezeAuthority !== null) address(profile.freezeAuthority);
  const mintData = accountData(accounts, profile.mint, 82);
  if (mintData[45] !== 1 || mintData[44] !== profile.decimals ||
      optionalAuthority(mintData, 46) !== profile.freezeAuthority)
    throw new Error("The classic SPL escrow mint differs from the reviewed profile.");
  optionalAuthority(mintData, 0);

  const escrow = tokenAddress(instance, mint).toBase58();
  const data = accountData(accounts, escrow, 165);
  if (data[108] !== 1 || !data.subarray(0, 32).equals(mint.toBuffer()) ||
      !data.subarray(32, 64).equals(instance.toBuffer()))
    throw new Error("The canonical escrow token account is uninitialized, frozen, or misbound.");
  if (data.readUInt32LE(72) !== 0 || data.readUInt32LE(109) !== 0 ||
      data.readBigUInt64LE(121) !== 0n || data.readUInt32LE(129) !== 0)
    throw new Error("Escrow custody cannot use a delegate, native reserve, or custom close authority.");
  return data.readBigUInt64LE(64);
}
