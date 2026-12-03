// Full getGenesisHash values from Solana SDK's genesis_config.rs.
export const SOLANA_GENESIS = {
  "mainnet-beta": "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d",
  devnet: "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG",
  testnet: "4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY",
} as const;

const publicGenesis: ReadonlySet<string> = new Set(
  Object.values(SOLANA_GENESIS),
);

export function assertSolanaGenesis(network: string, genesis: string): void {
  if (network === "localnet") {
    if (!genesis || publicGenesis.has(genesis))
      throw new Error("Local mode requires an isolated Solana chain.");
    return;
  }
  if (network !== "mainnet-beta" && network !== "devnet")
    throw new Error("Invalid Solana network.");
  if (genesis !== SOLANA_GENESIS[network])
    throw new Error(`RPC is not Solana ${network}.`);
}
