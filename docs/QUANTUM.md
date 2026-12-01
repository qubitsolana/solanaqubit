# Independent-key custody candidate

This is an opt-in implementation awaiting activation. Existing production deposits, balances, keys, APIs and frontend routing are unchanged. It has not received an independent security audit. Mainnet startup requires fresh verification against two independently configured RPC providers, an immutable program with exactly the reviewed bytes, the pinned configuration and operator key, a remote signer and durable sponsorship controls. A copied JSON verification report cannot unlock this gate. Do not represent the existing live service as protected by this implementation.

The executable suite is explicitly protocol 1 / ML-DSA-44. See [signature suite agility](QUANTUM_AGILITY.md) for strict compatibility checks, deployment-bound backups, the disabled hybrid prototype and the unexposed future-vault migration primitive.

## What the separate key controls

A browser generates a fresh 256-bit seed and derives an ML-DSA-44 key pair. The raw `zer0-pq-v1` key contains that separate seed and a typo-detection checksum; it is not a Solana seed phrase. New frontend backup files wrap it with the exact deployment and protocol metadata. Older unbound backups require deployment confirmation. User recovery seeds remain in browser memory and exported offline backups. The API receives only public keys, bounded messages and signatures. Closing or locking the UI clears its key object; JavaScript memory clearing cannot guarantee removal of every runtime copy.

The on-chain account is identified by a stable policy PDA, not the connected wallet. The wallet is a funding source and an associated address. Holding its Ed25519 secret does not authorize protected private sends, account recovery or vault withdrawals.

Recovery requires a signature from the current independent key over the policy, current epoch, replacement wallet, replacement public-key fingerprint, deployment domain, nonce and expiration. The program changes the key and associated wallet, increments the epoch, and consumes the proof. The old key and pre-recovery withdrawal proofs cannot authorize a later payout. The API revokes old sessions and never moves balances to an empty account: ledger ownership stays at the same policy PDA.

Users must enroll and back up the independent key before a wallet compromise. Loss or theft of both keys is not solved by this scheme. There is no email, username, operator or Solana-wallet-only reset.

## Withdrawals and private transfers

Every public vault payout needs independently verified ML-DSA signatures from the policy owner and the configured operator over exactly the same command. Classical transaction signatures only pay Solana fees and transport proofs. They cannot substitute for either post-quantum signature.

ML-DSA public keys and signatures are larger than a legacy Solana transaction. Public keys are prepared in program-owned accounts, and signatures are uploaded in bounded chunks before verification. Verified proof records are immutable and consumed by registration, recovery or payout. A consumed payout nonce also has a permanent on-chain receipt.

Private transfers remain in the transactional PostgreSQL ledger and require the sender's independent-key signature. Protected internal recipients must have their own enrolled policy. A public payout to an ordinary wallet leaves this protection once the funds arrive there.

The operator key can rotate through a proof signed by the current operator key, bound to the configuration, operator epoch and new-key fingerprint. A permanent fingerprint history prevents reinstalling a retired key through a different key account. A normal fee-payer signature cannot rotate this authority. Proof addresses also bind the fee payer so another payer cannot reserve the service's proof address first.

Enrollment and recovery reserve their estimated operator-funded storage costs in separate durable daily budgets before any on-chain allocation. A fee reserve remains available for existing users' withdrawals. These are controls on operator sponsorship, not limits on user balances or transfer amounts. Retry uses the same reservation; partial or uncertain allocations do not silently refund that budget.

The operator still controls ledger execution and availability. The pooled vault does not prove each account's balance on-chain: a malicious operator holding its post-quantum key could authorize a fraudulent allocation and withdraw to an account it controls. The separate user key protects against compromise of the ordinary Solana wallet; it does not remove this operator trust. This is not a permissionless escape system or a claim that the operator cannot censor a withdrawal. Native SOL and classic SPL Token custody are implemented; Token-2022 extensions require separate review and are not silently accepted as supported assets.

## Cryptography and dependencies

- User signing and server verification: `@noble/post-quantum` 0.7.1, FIPS 204 ML-DSA-44 with an explicit deployment-bound message and the `Solana zer0 quantum v1` context.
- Program verification: `solana-ml-dsa` 0.1.0, standard SHAKE mode. The nonstandard TurboSHAKE variant is not used.
- Prepared key bytes are generated inside the program from the pinned public-key hash; callers cannot upload a fabricated prepared verifier.
- Agave 4.2.0 / platform-tools 1.54, SBPF v3. Crypto dependencies use their release arithmetic profile; application accounting remains overflow-checked. The older compiler with workspace-wide crypto overflow instrumentation fails with an LLVM branch-range error.

These libraries are external dependencies with their own licenses and provenance. The Solana verifier states it is not independently audited. Passing our tests is not a substitute for reviewing it.

Primary references: [FIPS 204](https://csrc.nist.gov/pubs/fips/204/final), [Noble](https://github.com/paulmillr/noble-post-quantum), [Solana ML-DSA](https://docs.rs/solana-ml-dsa/0.1.0/solana_ml_dsa/), [program-derived addresses](https://solana.com/developers/docs/core/pda).

## Local verification

```sh
npm ci --ignore-scripts
docker compose -p solana0-independent up -d --wait
cargo build-sbf --tools-version v1.54 --manifest-path programs/zer0-vault/Cargo.toml --sbf-out-dir target/deploy -- --locked
cargo build-sbf --tools-version v1.54 --arch v3 --manifest-path programs/zer0-quantum-vault/Cargo.toml --sbf-out-dir target/deploy -- --locked
npm test
python3 scripts/test-rpc.py
```

Use the Agave 4.2.0 build tool. `npm run quantum:demo` starts an in-memory Solana bank executing the compiled program, plus a disposable local database schema. It generates only new test keys and does not connect to a public chain. The frontend's `/quantum` route and proxy require `ZER0_ENABLE_QUANTUM=true`; set `ZER0_QUANTUM_URL=http://127.0.0.1:4401` for this demo. They are absent from the live app when the flag is off. The existing production CLI is not changed. `npm run quantum:start` uses separate `ZER0_QUANTUM_*` configuration; mainnet additionally requires the pinned release manifest, exact ELF, two independent providers and a verified separate signer. See `QUANTUM_SIGNER.md` and `QUANTUM_ROLLOUT.md`.

## Release requirements

Before protecting real funds: independently review the program, verifier, key handling, recovery and ledger; benchmark the intended chain/runtime; provide production-grade operator signing and backups; validate deployment byte hashes; remove or post-quantum-protect every program upgrade authority; rehearse migration; and review each supported token's authorities and extensions. An ordinary upgrade key could replace the program and bypass its authorization rules. Solana consensus and token issuers remain external trust dependencies.

Existing balances are not automatically migrated. The current live escrow and wallet-based authentication remain a separate security domain until an explicit, reviewed migration.
