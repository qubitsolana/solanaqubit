import { PublicKey, type Connection } from "@solana/web3.js";
import { assertSolanaGenesis } from "../network.js";
import { TOKEN_PROGRAM } from "../vault.js";
import { requireIndependentMigrationWitness } from "./migration-corroboration.js";
import { SOL_ASSET } from "./messages.js";

export type MigrationMintRpc = Pick<Connection, "getGenesisHash" | "getMultipleAccountsInfoAndContext">;

export type MigrationMintObservation = {
  primary: MigrationMintRpc;
  witness?: MigrationMintRpc;
  minContextSlot?: number;
  witnessMinContextSlot?: number;
};

function canonicalMint(asset: string): PublicKey {
  try {
    const mint = new PublicKey(asset);
    if (mint.toBase58() === asset) return mint;
  } catch {
    // Keep malformed address errors independent of the provided input.
  }
  throw new Error("The migration asset is not a canonical Solana mint.");
}

function unavailable(): never {
  throw new Error("Finalized migration mint evidence is unavailable.");
}

async function observeMint(
  rpc: MigrationMintRpc,
  genesisHash: string,
  mint: PublicKey,
  minContextSlot: number,
): Promise<number> {
  const genesis = await rpc.getGenesisHash().catch(unavailable);
  if (genesis !== genesisHash)
    throw new Error("Migration mint RPC is on the wrong isolated network.");
  const { context, value } = await rpc.getMultipleAccountsInfoAndContext(
    [mint], { commitment: "finalized", minContextSlot },
  ).catch(unavailable);
  if (!Number.isSafeInteger(context?.slot) || context.slot < minContextSlot)
    throw new Error("Migration mint RPC returned a stale finalized observation.");
  const account = Array.isArray(value) && value.length === 1 ? value[0] : null;
  const data = account?.data;
  if (account?.executable !== false || !(account.owner instanceof PublicKey) ||
      !account.owner.equals(TOKEN_PROGRAM) || !Buffer.isBuffer(data) || data.length !== 82 ||
      data[45] !== 1 || data.readUInt32LE(0) > 1 || data.readUInt32LE(46) > 1)
    throw new Error("Migration requires a finalized classic SPL mint account.");
  const decimals = data.readUInt8(44);
  if (decimals > 18)
    throw new Error("The finalized migration mint uses unsupported precision.");
  return decimals;
}

/** Read the asset precision from finalized mint state before admitting a fenced migration. */
export async function readFinalizedMigrationMintDecimals(
  genesisHash: string,
  asset: string,
  observation?: MigrationMintObservation,
): Promise<number> {
  if (asset === SOL_ASSET) return 9;
  assertSolanaGenesis("localnet", genesisHash);
  const mint = canonicalMint(asset);
  if (!observation?.primary)
    throw new Error("A finalized RPC observation is required for a classic SPL migration mint.");
  const { primary, witness, minContextSlot = 0, witnessMinContextSlot = minContextSlot } = observation;
  if (!Number.isSafeInteger(minContextSlot) || minContextSlot < 0 ||
      !Number.isSafeInteger(witnessMinContextSlot) || witnessMinContextSlot < 0)
    throw new Error("Invalid minimum finalized mint slot.");
  if (!witness) return observeMint(primary, genesisHash, mint, minContextSlot);
  const independent = requireIndependentMigrationWitness(primary, witness);
  const [first, second] = await Promise.all([
    observeMint(primary, genesisHash, mint, minContextSlot),
    observeMint(independent, genesisHash, mint, witnessMinContextSlot),
  ]);
  if (first !== second) throw new Error("The RPCs disagree on finalized migration mint decimals.");
  return first;
}
