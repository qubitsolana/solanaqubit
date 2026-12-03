# Qubit protocol overview

The regular payment service records deposits, private transfers, pending withdrawals, and payouts in a PostgreSQL journal. A deposit is credited after its Solana receipt reaches finality. An internal transfer updates the journal. A withdrawal reserves funds until the public settlement outcome is known. Deposits and payouts appear on Solana, and the operator can observe internal activity.

A protected account holds funds in a separate vault. The owner creates and backs up a dedicated ML-DSA-44 key before funding it. The vault checks an owner proof and an operator proof for public withdrawals. The authorized message binds the program, configuration, scope, account, asset, value, destination, nonce, epoch, and expiry. Pending payouts retain their reservation until reconciliation determines the outcome.

Recovery authorizes a destination wallet and a replacement key with the existing protected owner key. Recovery advances the policy epoch, which invalidates earlier authorizations. Keep the completed backup with the protected account address and deployment information.

Protected accounts are opt-in. A separate deposit funds the new balance. The application can continue to offer ordinary wallet-based payments alongside protected accounts.

Legacy wire labels inside message, backup, and program formats are compatibility identifiers. Comparisons use exact bytes so old clients and backups keep their meaning.

The operator manages the ledger and relays transactions. The availability and security of the underlying Solana network and supported token issuers remain part of the custody model.
