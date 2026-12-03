# Post-quantum readiness

Solana Qubit gives a funded protected account an owner key separate from the user’s Solana wallet. The mainnet v1 vault verifies ML-DSA-44 owner and operator proofs for payouts. The user can use their existing protected owner key to rotate access to a fresh Solana wallet and replacement protected key. The separate key protects authorization for funds deposited into that vault. [Protected account guide and mainnet receipts](https://solanaqubit.com/docs/quantum-protection)

The recent lattice research changes the case for planning a migration early. CIRG’s assessment says the new algorithm costs much more for current NIST parameters than the best known attacks. NSA’s December 2 guidance calls for accelerating post-quantum migration, identifying dependencies, and making future cryptographic changes practical. Solana’s own readiness work addresses the base network. [CIRG assessment](https://cirg.org/statements/1/) · [NSA guidance](https://www.nsa.gov/Press-Room/Press-Releases-Statements/Press-Release-View/Article/4662430/nsa-advises-immediate-transition-to-post-quantum-cryptography-to-protect-nation/) · [Solana readiness](https://solana.com/news/quantum-readiness)

## What v1 can enforce

| Concern | Qubit behavior |
| --- | --- |
| A compromised everyday wallet | Recovery uses the protected owner key to authorize a fresh wallet and replacement owner key. The old wallet's signature is unnecessary. Recovery advances the policy epoch to invalidate stale approvals. |
| An approval for a different vault or payment | Signed commands bind the program, configuration, domain, policy, amount, asset, destination, expiry, and nonce. |
| A future change of signature suite | v1 has an explicit migration instruction that requires both current proofs and commits to the successor’s immutable code, configuration and policy state, asset destination, and new key fingerprint. |
| Exposure of payment activity | Internal transfers settle on an operator-visible ledger. Solana deposits and payouts remain publicly observable. Chain availability, token issuers, operator availability, and service transport have separate security properties. |

See the [custody and authorization model](PROTOCOL.md) and [release verification guide](RELEASING.md).

## Successor vault review

The experimental [hybrid suite](../src/quantum/crypto-suite.ts) pairs ML-DSA-44 with hash-based SLH-DSA-SHA2-256s. Its verifier requires both signatures against the same deployment and message. The two components total 32,212 raw signature bytes. The current tests verify this behavior in TypeScript. Mainnet v1 continues to verify ML-DSA-44. [NIST FIPS 204](https://csrc.nist.gov/pubs/fips/204/final) · [NIST FIPS 205](https://csrc.nist.gov/pubs/fips/205/final)

The [source-vault migration tests](../tests/quantum-agility-migration.test.ts) exercise direct SOL and SPL movement and reject changes to the targeted bytes, authority, and policy state. These source tests use synthetic successor accounts. A [separate successor review](https://github.com/qubitsolana/solanaqubit/pull/11) rehearses receipt credit and recovery across isolated ledgers, including compiled hash-based successors for SOL and classic SPL.

A production migration requires a reviewed successor deployment, exactly-once receipt import, and reconciliation across the source and successor ledgers. Review the signer, backup format, and wallet UX alongside the verifier. Use an isolated funded canary to confirm recovery, payouts, and balance reconciliation before offering migration to users.

The v1 move needs a valid v1 authorization while that suite remains trusted. Signing and testing the migration path early matters. For protocol review, start with the successor commitment in [migration.ts](../src/quantum/migration.ts) and the matching checks in the [vault program](../programs/zer0-quantum-vault/src/lib.rs).
