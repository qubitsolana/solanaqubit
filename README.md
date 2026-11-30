# Solana zer0 payment backend

A new payment-specific backend for Solana zer0: wallet authentication, a transactional private ledger, signed payment intents, finality-checked deposits, durable payout jobs, and an independently implemented Solana vault program.

**Candidate only. This code is not the current mainnet deployment.** The existing app remains on its existing backend until an explicitly reviewed migration. This implementation has not received an independent security audit; inherited audit reports do not cover it.

## Structure

| Component | Responsibility |
| --- | --- |
| `src/auth.ts` | Wallet challenges, signature verification and revocable sessions |
| `src/intents.ts` | Domain-bound, expiring payment authorizations |
| `src/ledger.ts` | Integer balances, balanced journal events and reservations |
| `src/settlement.ts` | Leased payout jobs, durable signed bytes and receipt reconciliation |
| `src/vault.ts` | The new vault's wire contract and finalized account verification |
| `src/deposits.ts` | Receipt observation and failed/expired deposit reconciliation |
| `src/client.ts` | Browser adapter that checks each review before wallet approval |
| `src/migration.ts` | Signed, backed snapshots imported into a frozen candidate |
| `programs/zer0-vault` | New SPL-token custody program with unique deposit/payout receipts |

This does not embed the Private Channels runtime or import its crates. It uses standard Solana SDKs, SPL Token, Anchor, PostgreSQL, Node.js and JOSE. The application-facing endpoints intentionally retain compatibility where possible. See [origin and scope](docs/ORIGIN.md).

## Local verification

Requirements: Node 24+, Docker, and Agave 4.2.0's `cargo build-sbf` for the program builds.

```sh
npm ci --ignore-scripts
docker compose -p solana0-independent up -d --wait
cargo build-sbf --tools-version v1.54 --manifest-path programs/zer0-vault/Cargo.toml --sbf-out-dir target/deploy -- --locked
cargo build-sbf --tools-version v1.54 --arch v3 --manifest-path programs/zer0-quantum-vault/Cargo.toml --sbf-out-dir target/deploy -- --locked
npm test
```

The standard tests use a fresh schema in the isolated local PostgreSQL database and execute the compiled program in LiteSVM. No mainnet wallet or RPC credential is needed. `npm run test:rpc` additionally runs against a local validator preloaded with this program at `127.0.0.1:18991`; it refuses public-chain genesis hashes.

The fixed program address in this candidate is a **development address**. Its local key is test material, not an approved production deployment authority. A reviewed release must use fresh production authorities and record the final binary hash and program address.

## Configuration and operation

`npm run migrate` applies the schema. `npm start` starts the API. `node build/src/cli.js worker` starts deposit observation and payout reconciliation. Required environment names are listed in [.env.example](.env.example). Database URLs may be read from `DATABASE_URL_FILE`; operator signatures come from a remote Vault Transit signer. Keep session and operator credentials in separate processes and grants.

The default listen address is loopback. Public writes stay disabled outside local mode unless the database is explicitly in `serving` mode and the observer, settlement worker and reconciliation checks are fresh and healthy. No API route activates production mode or performs a migration.

The program currently supports standard SPL Token assets. The live product's current USDC features are the compatibility target. Native SOL, arbitrary program execution, Token-2022 extensions, permissionless emergency exits and token utility are not silently claimed by this candidate.

## Cutover

See [migration and rollback](docs/CUTOVER.md). Building this code does not migrate existing balances. Never point the live app at an empty candidate ledger, and never enable both ledgers to spend the same funds.

## Independent-key recovery candidate

[Quantum custody and recovery](docs/QUANTUM.md) adds a separate ML-DSA key, on-chain owner/operator authorization, and recovery to a new wallet with old-key revocation. It uses a separate ledger schema, API and opt-in frontend route. It is not enabled on the live service and does not automatically protect or migrate existing balances.
