# Solana Qubit

Solana Qubit combines private payments with optional post-quantum cryptography (PQC) for protected accounts. Payments between Qubit accounts settle on an operator-managed ledger. Deposits and payouts settle publicly on Solana.

Protected accounts use a separate ML-DSA-44 key. The Solana vault checks both owner and operator authorization for a protected withdrawal. The owner key can recover the account to a new Solana wallet without a signature from the old wallet. See the [protocol overview](docs/PROTOCOL.md) for the custody and authorization model.

This repository contains the payment service, vault programs, client libraries, and local verification tooling. [Use Qubit](https://solanaqubit.com) · [Read the protected wallet docs](https://solanaqubit.com/docs/quantum-protection) · [Verify a build](docs/RELEASING.md)

See the [development history](docs/DEVELOPMENT.md) for the changes leading to the public source release.

## Build and test locally

Use Node.js 24–26, Docker for the disposable PostgreSQL database, and Agave 4.2.0 with SBF platform-tools v1.54. The build and type check run without a wallet, database, or RPC provider.

```sh
npm ci --ignore-scripts --include=optional
npm run check
npm run build
```

Run the full suite with fresh local test keys and loopback services. The named Compose project starts a database on port 55439. The validator suite uses separate loopback ports and refuses public-chain genesis hashes.

```sh
docker compose -p qubit-source-test up -d --wait
cargo build-sbf --tools-version v1.54 --manifest-path programs/zer0-vault/Cargo.toml --sbf-out-dir target/deploy -- --locked
cargo build-sbf --tools-version v1.54 --arch v3 --manifest-path programs/zer0-quantum-vault/Cargo.toml --sbf-out-dir target/deploy -- --locked
npm test
python3 scripts/test-rpc.py
docker compose -p qubit-source-test down -v
```

The two program directory names retain their stable artifact names. The standard local builds use development addresses. The protected program reads an explicit program address at build time for reviewed release binaries.

| Path | Responsibility |
| --- | --- |
| `src/` | Authentication, journal, payment intents, and settlement |
| `src/quantum/` | Protected accounts, signing, recovery, and release verification |
| `programs/` | Solana custody and post-quantum verification |
| `sql/` | Versioned PostgreSQL schemas |
| `tests/` and `integration/` | Unit, ledger, SVM, and local validator coverage |

See [origin and notices](docs/ORIGIN.md) and the [MIT license](LICENSE).
