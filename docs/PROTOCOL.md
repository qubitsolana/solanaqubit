# Qubit protocol overview

The regular payment service records deposits, private transfers, pending withdrawals, and payouts in a PostgreSQL journal. A deposit is credited after its Solana receipt reaches finality. An internal transfer updates the journal. A withdrawal reserves funds until the public settlement outcome is known. Deposits and payouts appear on Solana, and the operator can observe internal activity.

Internal sends appear in both participants' Qubit activity. A public payout appears in the payer's Qubit activity. The destination wallet receives the settlement on Solana.

A protected account holds funds in a separate vault. The owner creates and backs up a dedicated ML-DSA-44 key before funding it. The vault checks an owner proof and an operator proof for public withdrawals. The authorized message binds the program, configuration, scope, account, asset, value, destination, nonce, epoch, and expiry. Pending payouts retain their reservation until reconciliation determines the outcome.

Recovery authorizes a destination wallet and a replacement key with the existing protected owner key. Recovery advances the policy epoch, which invalidates earlier authorizations. Keep the completed backup with the protected account address and deployment information.

The service checks the stored epoch, linked wallet, key record, and active session in the same database transaction that reads protected activity or records a protected payment. Once the service records a finalized recovery, an earlier session cannot read the protected account, prepare a payment, or commit one. The on-chain vault checks the current epoch again when releasing a withdrawal.

Recovery can proceed while a payout worker waits for a signer or Solana. The worker checks the finalized policy again before staging proofs and before submitting the payout. If recovery advanced the epoch, the worker checks for a receipt at or after that finalized slot. A matching receipt settles the withdrawal. Verified absence releases the reservation back to the protected balance.

Protected accounts are opt-in. A separate deposit funds the new balance. The application can continue to offer ordinary wallet-based payments alongside protected accounts.

Legacy wire labels inside message, backup, and program formats are compatibility identifiers. Comparisons use exact bytes so old clients and backups keep their meaning.

The operator manages the ledger and relays transactions. The availability and security of the underlying Solana network and supported token issuers remain part of the custody model.

## Verify a vault migration receipt

The [receipt reader](../src/quantum/migration-receipt.ts) takes a pinned source deployment and a previously reviewed migration command and target. It derives the source receipt address and the expected successor SOL pool or SPL token account. It then compares the finalized program-owned receipt with the entire expected payload. A missing receipt returns no evidence. A different cluster, stale context, ordinary payout receipt, or changed amount or destination fails verification. Use an independently verified source deployment and corroborate finalized state across RPC providers before crediting funds.

A matching receipt verifies the transfer from the source vault into the successor pool. The reported slot is when the RPC observed the receipt. The successor still needs to honor the committed policy and key, record credit exactly once by cluster genesis, source program and receipt address, and reconcile that credit with custody. A successor should commit consumption and credit together so a retry after an interrupted import cannot duplicate the credit.

## Rehearse a successor credit

The [successor accounting rehearsal](../src/quantum/successor-receipt-credit.ts) runs on an isolated Solana chain. Create a fresh PostgreSQL schema named `qubit_successor_rehearsal_<name>`, apply migrations `[1, 2, 5]`, and pin the source and successor programs and configurations with `pinSuccessorReceiptRehearsal`. Register the test asset in the rehearsal ledger before passing a reviewed command and successor commitment to `creditSuccessorReceipt`.

The rehearsal verifies the finalized source receipt, then claims its identity, credits the successor policy and writes the ledger journal in one transaction. An identical retry returns the original operation and observation slot. A conflicting receipt or a failure during journal writing leaves the prior ledger state intact.

Production migration requires source balance debits, successor policy and key authorization, and finalized custody reconciliation. The rehearsal checks receipt consumption and balance accounting in isolation. Run its [local PostgreSQL tests](../tests/quantum-successor-credit.test.ts) with `npm run build && node --test build/tests/quantum-successor-credit.test.js`.

## Rehearse a source balance hold

Use a fresh PostgreSQL schema named `qubit_source_rehearsal_<name>` with migrations `[1, 2, 6]`. Pin the source and successor deployments with `pinSourceMigrationRehearsal`, then reserve the reviewed command with `reserveSourceMigration` before submitting a transaction on the isolated test chain.

A hold verifies that the receipt is absent at a finalized slot and moves the amount from available to reserved. The same ledger lock covers ordinary spending. `settleSourceMigration` verifies a matching finalized receipt observed at a later slot, then debits reserved funds and book backing in one database transaction. Repeating settlement returns the existing debit. Missing, stale or conflicting evidence leaves the hold in place. The source hold and the successor credit use separate schemas and transactions.

The rehearsal uses no payout job or automatic refund path. Production integration still requires custody reconciliation and a tested policy for resolving holds when the chain outcome remains unknown. Run the [source hold tests](../tests/quantum-source-migration-rehearsal.test.ts) with `npm run build && node --test build/tests/quantum-source-migration-rehearsal.test.js`.

## Reconcile custody during a migration rehearsal

After reserving the source amount and before submission, use `captureMigrationCustodyBefore` to observe both canonical vaults and confirm the receipt is absent in the same finalized RPC context. After submission, `verifyMigrationCustodyTransfer` reads all three accounts together again at a later finalized slot. It checks the full receipt against the reviewed command and requires the source decrease and successor increase to equal the approved amount.

Use a controlled fixture with no independent activity between snapshots. The account readings represent net balance changes in that interval. The slot records the observation context. Classic SPL amounts are read as exact unsigned 64-bit integers, and native SOL readings outside the RPC client's safe integer range are rejected.

The [cross-ledger rehearsal](../tests/quantum-migration-ledger-replay.test.ts) uses synthetic account observations and independent PostgreSQL schemas. It verifies that source settlement can survive a successor journal failure and a restart, and that both ledgers reconcile with the observed test vaults after replay. Production use requires a trustworthy custody observation and integrated controls for any unrelated vault activity.
