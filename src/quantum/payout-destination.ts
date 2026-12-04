import { PublicKey, SystemProgram, type Connection } from "@solana/web3.js";
import { Fault, wallet } from "../domain.js";
import { tokenAddress, TOKEN_PROGRAM } from "../vault.js";

export function unverifiedSplPayoutDestination(): Fault {
  return new Fault(
    "receiving_account_unverified",
    "The recipient's Solana token account could not be verified. Try again.",
    503,
  );
}

/** Match the protected withdrawal's regular wallet and canonical classic token account. */
export async function assertProtectedSplPayoutDestination(
  connection: Pick<Connection, "getMultipleAccountsInfoAndContext">,
  recipient: string,
  mint: string,
  minContextSlot?: number,
): Promise<void> {
  const owner = new PublicKey(wallet(recipient));
  const asset = new PublicKey(mint);
  const address = tokenAddress(owner, asset);
  const result = await connection.getMultipleAccountsInfoAndContext(
    [owner, address], { commitment: "finalized", ...(minContextSlot === undefined ? {} : { minContextSlot }) },
  ).catch(() => { throw unverifiedSplPayoutDestination(); });
  const [account, token] = result.value;
  if (!Number.isSafeInteger(result.context?.slot) || result.context.slot < (minContextSlot ?? 0) ||
      result.value.length !== 2 || account === undefined || token === undefined)
    throw unverifiedSplPayoutDestination();
  if (account && (account.executable || !account.owner.equals(SystemProgram.programId) || account.data.length !== 0))
    throw new Fault("invalid_destination", "Use a regular Solana wallet address.");
  if (!token)
    throw new Fault("receiving_account_missing", "The recipient needs a Solana token account for this asset before receiving a payout.");
  const { data } = token;
  if (token.executable || !token.owner.equals(TOKEN_PROGRAM) || data.length !== 165 ||
      !data.subarray(0, 32).equals(asset.toBuffer()) || !data.subarray(32, 64).equals(owner.toBuffer()))
    throw new Fault("invalid_receiving_account", "The recipient's Solana token account does not match this wallet and asset.");
  if (data[108] === 2)
    throw new Fault("receiving_account_frozen", "The recipient's Solana token account is frozen.");
  if (data[108] !== 1)
    throw new Fault("invalid_receiving_account", "The recipient needs an initialized Solana token account for this asset.");
}
