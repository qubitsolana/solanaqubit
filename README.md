<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://solanaqubit.com/brand/qubit-logo-on-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="https://solanaqubit.com/brand/qubit-logo-on-light.png">
  <img alt="Solana Qubit" src="https://solanaqubit.com/brand/qubit-logo-on-light.png" width="300">
</picture>

# Private payments with post-quantum protection

**Live on Solana mainnet since December 1, 2026.** Opt in to a protected balance, make private payments, and use a separate post-quantum key to recover to a new wallet if your everyday wallet is compromised.

[Open a protected account](https://solanaqubit.com/quantum) · [Read the docs](https://solanaqubit.com/docs/quantum-protection) · [Verify the mainnet vault](https://explorer.solana.com/address/8PfwEDrRCiNy3LyUxgSWVzZb5c4t6afFwnQ7ZW37AyeU)

## Why now

Solana announced **March 31, 2027** as its target for protocol-level post-quantum asset security. NSA Cyber urged its partners and vendors to implement PQC mitigations now, and Cloudflare CEO Matthew Prince called for a faster transition. Qubit’s protected vault is already live on mainnet, and you can opt in today. [Solana’s announcement](https://x.com/solana/status/2128392754850054634) · [NSA Cyber’s guidance](https://x.com/NSACyber/status/2128214519084163363) · [Matthew Prince’s statement](https://x.com/eastdakota/status/2128329678633287903)

Recent lattice research puts a second question on the table. How do users move a protected balance if a signature scheme needs replacing? Qubit’s v1 vault includes an owner-authorized migration instruction. Local tests exercise SOL and SPL custody, and a separate review rehearses successor credit. Production migration still requires a reviewed successor deployment, integrated ledger reconciliation, and a funded migration test. [Post-quantum readiness and review guide](docs/POST_QUANTUM_READINESS.md)

## What you can do today

- **Protect a balance with a separate key.** Your regular Solana wallet connects and funds your account. Your protected balance uses a separate [NIST-standard ML-DSA-44 key](https://csrc.nist.gov/pubs/fips/204/final) for authorization.
- **Pay inside Qubit.** Transfers between Qubit accounts settle on an operator-managed ledger. Deposits and payouts are public Solana transactions.
- **Recover to a fresh wallet.** Back up the separate key when you enroll. If your everyday wallet is compromised, the separate key can rotate access to a new wallet without a signature from the old one.

## Verify it on mainnet

The immutable vault checks both owner and operator authorization for a protected payout. A funded SOL test covered a deposit, a private payment between protected accounts, recovery to a different wallet, and a finalized payout. You can independently compare the deployed program and configuration with the public manifest using two finalized RPC reads. [Program and transaction receipts](https://solanaqubit.com/docs/quantum-protection) · [Run the read-only verifier](docs/RELEASING.md#verify-the-mainnet-vault) · [Custody and authorization model](docs/PROTOCOL.md)

This repository contains the backend, vault programs, client libraries, and verification tools. [Development history](docs/DEVELOPMENT.md) · [Verify a build](docs/RELEASING.md)

## SOLQ token

Mainnet mint address [`kozYrqNA4J915xX2nwBbTABsDqBNs7CF4VSxAP8RQQQ`](https://explorer.solana.com/address/kozYrqNA4J915xX2nwBbTABsDqBNs7CF4VSxAP8RQQQ).

## Next release

We plan to use fees to fund daily rewards for eligible stakers.

## Build locally

Use Node.js 24–26. The build and type check run without a wallet, database, or RPC provider.

```sh
npm ci --ignore-scripts --include=optional
npm run check
npm run build
```

Follow the [local verification guide](docs/RELEASING.md#local-verification) for the vault builds and isolated validator tests.

| Path | Responsibility |
| --- | --- |
| `src/` | Authentication, journal, payment intents, and settlement |
| `src/quantum/` | Protected accounts, signing, recovery, and release verification |
| `programs/` | Solana custody and post-quantum verification |
| `sql/` | Versioned PostgreSQL schemas |
| `tests/` and `integration/` | Unit, ledger, SVM, and local validator coverage |

See [origin and notices](docs/ORIGIN.md) and the [MIT license](LICENSE).
