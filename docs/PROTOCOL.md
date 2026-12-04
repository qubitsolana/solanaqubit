# Qubit protocol overview

The regular payment service records deposits, private transfers, pending withdrawals, and payouts in a PostgreSQL journal. A deposit is credited after its Solana receipt reaches finality. An internal transfer updates the journal. A withdrawal reserves funds until the public settlement outcome is known. Deposits and payouts appear on Solana, and the operator can observe internal activity.

Internal sends appear in both participants' Qubit activity. A public payout appears in the payer's Qubit activity. The destination wallet receives the settlement on Solana.

Each activity row includes the asset `mint` even while a deposit is pending. Interpret `amountAtoms` using that asset's configured decimals. For an incoming internal send, `owner` identifies the sender and `recipient` identifies the receiving protected account.

A protected account holds funds in a separate vault. The owner creates and backs up a dedicated ML-DSA-44 key before funding it. The vault checks an owner proof and an operator proof for public withdrawals. The authorized message binds the program, configuration, scope, account, asset, value, destination, nonce, epoch, and expiry. Pending payouts retain their reservation until reconciliation determines the outcome.

A protected internal send credits another verified Qubit protected account and stays in the operator-managed journal. A payout to a regular wallet uses a public Solana transaction. The payout identifies the sending protected account, destination wallet and amount, along with the transaction timing. The sending protected account also records its linked Solana wallet publicly. Balances and transfers inside Qubit stay in the Qubit journal.

Protected SPL payouts check the recipient's canonical token account before review and again before reserving funds for a signed approval. A missing, invalid, or frozen token account prevents that attempt from reserving funds. Check the original approval by its ID after an interrupted request. An accepted payout still settles against its finalized receipt.

Recovery authorizes a destination wallet and a replacement key with the existing protected owner key. Recovery advances the policy epoch, which invalidates earlier authorizations. Keep the completed backup with the protected account address and deployment information.

If the service stops recording a recovery after it has finalized, signing in with the replacement key reconciles that exact recovery and releases its sponsorship reservation.
Authorizing a subsequent recovery also reconciles its finalized predecessor before requesting sponsorship for the new recovery.

The service checks the stored epoch, linked wallet, key record, and active session in the same database transaction that reads protected activity or records a protected payment. Once the service records a finalized recovery, an earlier session cannot read the protected account, prepare a payment, or commit one. The on-chain vault checks the current epoch again when releasing a withdrawal.

Recovery can proceed while a payout worker waits for a signer or Solana. The worker checks the finalized policy again before staging proofs and before submitting the payout. If recovery advanced the epoch, the worker checks for a receipt at or after that finalized slot. A matching receipt settles the withdrawal. Verified absence releases the reservation back to the protected balance.

For a queued protected SPL payout, the worker verifies the receiving account against finalized state at or after its authorization check. It checks before asking the operator to sign, before staging proofs, and before relaying. A receiving-account problem leaves the same payout pending with its reservation and a specific reason. A finalized transfer receipt can still settle it. Expiry or recovery follows the existing receipt and reservation rules.

Protected accounts are opt-in. A separate deposit funds the new balance. The application can continue to offer ordinary wallet-based payments alongside protected accounts.

Legacy wire labels inside message, backup, and program formats are compatibility identifiers. Comparisons use exact bytes so old clients and backups keep their meaning.

The operator manages the ledger and relays transactions. The availability and security of the underlying Solana network and supported token issuers remain part of the custody model.


## Check an interrupted protected payment

When `/v3/config` reports `paymentStatusVersion: 1`, keep the reviewed intent ID before attempting execution. After an interrupted response or a reload, unlock the same protected account and send that ID to `POST /v3/intents/status`. The lookup uses the current session and does not request another signature or execute a payment.

- `recorded` includes the exact operation. It can still be pending if it is a public payout.
- `open` means the approval can still execute. A delayed request can still land.
- `expired` means the approval is sealed and cannot execute.
- `revoked` means recovery advanced the account epoch before the approval was recorded.

The status response identifies the current protected account and epoch. A recovery key for the same protected account can still check a recorded payment. A missing result or service error leaves the payment unverified. Keep the original intent ID until its outcome is known.

When configuration advertises `paymentHistoryVersion: 1`, authenticated `GET /v3/intents/recent` lists up to 20 of the account's latest prepared approvals, including approvals from earlier epochs. It returns the review details and intent ID without signing material. Use the exact status endpoint to check whether an approval executed.

Migration 21 adds the expiry seal to the protected schema. Status checks and execution use the database clock and the same account lock. The seal commits before expiry is reported and prevents a delayed or older runtime from recording that intent later.

## Check an interrupted protected deposit

When `depositStatusVersion` is `1`, `POST /v3/deposits/status` accepts the original signed `transaction` and its base58 `signature` under the unlocked protected policy. Keep the signed bytes in the original client session. The service verifies the exact signed message, funding wallet, mint, amount and derived receipt. The check neither broadcasts a transaction nor posts a credit.

`attemptState` reports `finalized_success`, `finalized_failure` or `unresolved` for that signature. `receiptState` reports `not_observed`, `awaiting_credit` or `credited` for the derived vault receipt. `credited` requires the matching operation and immutable journal entry. For finalized attempts, the receipt read uses that attempt's slot as a minimum. A different signed transaction can fund the same receipt. Preserve both fields so receipt credit never implies that the supplied signature succeeded. Receipt absence without a finalized failure leaves the deposit unresolved.

Schema 23 adds optional deposit attempt history. Its capability is `depositHistoryVersion: 1`. The [protected runtime rollout](RELEASING.md#enable-protected-deposit-history) has a separate migration and verification step before serving with this capability. Existing deployments still use `depositStatusVersion: 1` for the original signed transaction.

With history enabled, the service validates the signed transaction for the unlocked policy, verifies PostgreSQL durability settings, and requires an acknowledged commit of the exact attempt before requesting relay. That record identifies the approved signature and derived receipt. It stores hashes of the nonce and message and cannot recreate the transaction. An attempt can be recorded even if the request stopped before relay. The same signed transaction can be submitted again while the client still holds it.

`GET /v3/deposits/recent` lists up to 20 recorded attempts for the unlocked policy. `POST /v3/deposits/recorded-status` accepts the public `signature` of an attempt from that policy, including one recorded before key recovery. It returns the separate attempt and receipt states using the same evidence checks as the original status endpoint. The lookup cannot relay the transaction or credit the ledger. An approval that never reached this gateway may be absent from history. Without exact signature finality, the attempt remains unresolved. Receipt credit can still be verified independently.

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

To rehearse an expiry release, apply migration 7 and use `[1, 2, 6, 7]`. This preserves existing hold and debit records. Call `releaseExpiredSourceMigration` with the approved command and the trusted local RPC. It checks the Clock sysvar and the exact receipt address at the same finalized slot. At or past the deadline, an empty receipt address allows the held amount to return to the available balance. An existing receipt goes through settlement. Missing or conflicting evidence keeps the hold in place.

Release and debit share one durable terminal record. A released nonce is retired from the rehearsal workflow. Any later migration requires a fresh nonce and fresh authorization. This assumes the source program and its Clock rules have been verified and all rehearsal signers submit the exact reviewed command. Run the [source hold tests](../tests/quantum-source-migration-rehearsal.test.ts) with `npm run build && node --test build/tests/quantum-source-migration-rehearsal.test.js`.

## Reconcile custody during a migration rehearsal

After reserving the source amount and before submission, use `captureMigrationCustodyBefore` to observe both canonical vaults and confirm the receipt is absent in the same finalized RPC context. After submission, `verifyMigrationCustodyTransfer` reads all three accounts together again at a later finalized slot. It checks the full receipt against the reviewed command and requires the source decrease and successor increase to equal the approved amount.

Use a controlled fixture with no independent activity between snapshots. The account readings represent net balance changes in that interval. The slot records the observation context. Classic SPL amounts are read as exact unsigned 64-bit integers, and native SOL readings outside the RPC client's safe integer range are rejected.

The [cross-ledger rehearsal](../tests/quantum-migration-ledger-replay.test.ts) uses synthetic account observations and independent PostgreSQL schemas. It verifies that source settlement can survive a successor journal failure and a restart, and that both ledgers reconcile with the observed test vaults after replay. Production use requires a trustworthy custody observation and integrated controls for any unrelated vault activity.

The [source program rehearsal](../tests/quantum-agility-migration.test.ts) runs the compiled vault in LiteSVM. It verifies custody changes, receipts, and transaction evidence emitted by the source program for SOL and classic SPL migrations, including the recorded token transfer. The successor program metadata in this fixture is synthetic.

### Keep custody evidence through a restart

Apply `[1, 2, 6, 7, 8]` to a dedicated source rehearsal schema. `reserveSourceMigration` saves both pool balances and finalized receipt absence with the hold. `settleSourceMigration` reads the same accounts at a later finalized slot and requires the exact source decrease and successor increase. It commits the after snapshot with the debit. A retry rechecks the exact receipt and uses the stored custody results, so later pool changes cannot overwrite the original evidence.

Version 8 preserves legacy rows for inspection. Rows without custody evidence cannot authorize settlement or a successor credit. An expired legacy hold can still be released when the finalized Clock and receipt absence support release. The two snapshots measure net changes in a controlled rehearsal. Offsetting movements or unrelated pool activity require separate transaction or custody records to reconcile.

### Verify custody from a finalized transaction

Apply `[1, 2, 6, 7, 8, 9]` to require transaction evidence for new debits in a source rehearsal. Reserve first and submit the reviewed migration by itself, with any compute budget instructions. Pass its signature as the final argument to `settleSourceMigration` after `minContextSlot`. The verifier uses the transaction's pre and post balances. A separate transfer that lands before or after the migration does not change that evidence.

The verifier matches the signed legacy or v0 message to the reviewed instruction and checks the exact receipt and both consumed proofs in one finalized observation. For classic SPL it requires the recorded checked token transfer and exact decimal-string amounts. SOL custody amounts must be exact integers in the RPC response. Version 9 saves the signature, transaction and receipt slots, and per-pool amounts with the debit. A retry uses the original result and rechecks the finalized receipt. Use a trusted archival RPC for transaction metadata, including the addresses resolved from any v0 lookup tables. [Solana transaction metadata reference](https://solana.com/developers/docs/rpc/json-structures)

### Recover the submission after an interruption

Schema version 10 adds a durable submission journal. After reserving the reviewed migration, pass its exact signed transaction bytes to `recordSourceMigrationSubmission`. Wait for the record to commit, then submit those same bytes. The journal binds the transaction signature to its hold and keeps earlier signatures when a fresh blockhash requires another signed attempt.

After a timeout or restart, reopen the same reviewed plan and call `settleSourceMigration` without a signature. It searches the recorded attempts for the verified finalized transaction. The source stays reserved while its outcome is unknown. If the process stopped before submission, use the original signed bytes or record a fresh signed attempt for that same plan while it is valid. Expiry still requires a finalized Clock at or after the signed deadline and receipt absence. An empty, non-executable System Program account at the receipt address is still uninitialized, including when it was prefunded.

Before upgrading an existing rehearsal schema to version 10, pause its workers and resolve its open holds with the previous version. Finalized legacy debits remain readable after the upgrade.

### Resume from a receipt address

Schema version 11 saves the exact reviewed command and successor commitment with each new hold. Use `resumeSourceMigration(sourceDb, rpc, receiptAddress)` after a restart. It recovers the plan from the pinned local ledger, checks recorded attempts, and reports whether the funds are reserved, debited, or released at expiry. A reserved result explains whether the hold is waiting for submission, finality, or evidence for an existing receipt.

An already recorded debit or expiry can be read without an RPC request. A successful finalized transaction with a missing required receipt is inconsistent evidence and keeps the funds reserved. Release still requires the finalized Clock and receipt absence in the same bank. Holds created before version 11 can use the original explicit plan after upgrading.

### Run recovery from a new process

Set `DATABASE_URL` to the isolated rehearsal ledger and `MIGRATION_RPC_URL` to its Solana RPC. Use the name of its existing version 11 schema and the receipt address.

```sh
npm run build
npm run --silent quantum:resume-migration -- --schema "$REHEARSAL_SCHEMA" --receipt "$MIGRATION_RECEIPT"
```

The command returns one JSON object with state `reserved`, `debited`, `expired`, or `not_found`. Add `--min-context-slot` to require that floor on new evidence reads. Exit code `2` means invalid inputs or configuration. Exit code `1` means recovery could not confirm an outcome. Retry using the same receipt address. The command uses the existing ledger and recorded attempts.

### Corroborate terminal outcomes

Version 12 requires a second finalized RPC observation for every new debit or expiry release. Set `MIGRATION_WITNESS_RPC_URL` to a different origin operated independently of `MIGRATION_RPC_URL` when running the command against an existing version 12 schema. Both providers must report the pinned rehearsal genesis.

For a debit, both providers verify the exact transaction, custody amounts, consumed proofs, and receipt. Their finalized receipt slots can differ. The earlier slot is the common evidence floor, and the ledger stores the later slot alongside it. For expiry, both providers must observe a Clock at or after the signed deadline and an absent receipt together. A receipt reported by either provider leaves the funds reserved. The Clock timestamps must agree at the same slot and follow slot order across different observations.

An unavailable or disagreeing provider leaves the hold available for retry with the same receipt address. Recorded terminal outcomes remain readable from the ledger. Earlier schema versions retain their existing evidence requirements.

### Corroborate successor credit

Successor rehearsal schema `[1, 2, 5, 13]` requires a committed source debit with two finalized observations before it creates a credit. Both receiving providers must verify the reviewed program, policy, vault, and active keys, including any recovery or rotation records. Each provider must see the same migration receipt in its account read at or after the later source observation slot.

The successor ledger records the source evidence floor, both receiving slots, and a fingerprint of the validated receiving configuration and key history. An unavailable provider, missing receipt, or differing evidence leaves the receiving balance unchanged. Retry with the same receipt and reviewed deployment. An existing credit can be reconciled from the ledger without another provider read, including credits recorded before schema 13.

### Resume successor credit by receipt

After the source debit settles, use the receipt address to resume credit on the existing pinned receiving ledger. The command recovers the original migration command and target from the source ledger. Keep the independently reviewed public successor configuration in a separate review file. This includes the expected domain and operator key information.

```sh
npm run build
npm run --silent quantum:resume-successor -- \
  --source-schema "$SOURCE_REHEARSAL_SCHEMA" \
  --successor-schema "$SUCCESSOR_REHEARSAL_SCHEMA" \
  --receipt "$MIGRATION_RECEIPT" \
  --review-file "$SUCCESSOR_REVIEW_FILE"
```

Set `DATABASE_URL` to the database containing both isolated schemas. Use source schema version 12 and successor schema version 13. Set `MIGRATION_RPC_URL` and `MIGRATION_WITNESS_RPC_URL` to two separately operated origins. Add `--min-context-slot` to raise the floor for new receiving observations.

The review file uses version `1` and the suite `ml-dsa-44` or `slh-dsa-sha2-128s`. It has a `review` object with `domain` and `operatorFingerprint` as 64 lowercase hex characters, and `ownerKeyRecord` and `operatorKeyRecord` as base58 account addresses. An SLH-DSA review can include a `continuation` with `kind` set to `recovery` or `rotation`. For recovery, supply `recovery` with `fromEpoch`, `toEpoch`, `activeOwnerKeyRecord` and `activeOwnerFingerprint`. For rotation, supply `rotation` with `activeOperatorKeyRecord`, `activeOperatorFingerprint` and an optional nested `recovery` object of the same form. Encode epochs as decimal strings. The file contains public review values.

| Result | Meaning |
| --- | --- |
| `not_found` | The source ledger has no hold for this receipt. |
| `awaiting_source` | The source hold is open. Use the source recovery command to confirm its outcome. |
| `source_expired` | The source ledger recorded expiry and released the held amount. |
| `awaiting_successor` | Neither finalized receiving observation contains the receipt. Retry against the same receiving ledger. |
| `credited` | The receiving ledger has a credit for this receipt. Retries return the same operation. |

For versions 12/13 and 14/15, the command reads the source ledger without changing it. It reconciles existing Solana evidence. A provider error or conflicting evidence exits with an error and leaves the receiving balance unchanged. An older source debit with no recorded witness cannot create a fresh credit under schema 13. Receipt uniqueness is scoped to the existing pinned successor ledger. Keep using that ledger for recovery.

### Pin the receiving ledger before the first hold

For a fresh isolated rehearsal, pair `SOURCE_MIGRATION_PINNED_SUCCESSOR_VERSIONS` (source version 14) with `SUCCESSOR_PINNED_LEDGER_VERSIONS` (receiver version 15). The receiver generates a persistent ledger ID. After pinning its deployment with `pinSuccessorReceiptRehearsal`, read the ID with `readSuccessorMigrationLedgerId` for that deployment. Pass the returned ID to `pinSourceMigrationRehearsal` before reserving the first hold.

Each new hold and credit stores the receiving ledger ID. Both credit paths check the ID against the committed source debit before consulting RPC or returning a recorded credit. A newly initialized receiver with the same program, keys, and vault has a different ID and cannot accept the receipt. The ID is checked again in the transaction that records the credit.

Use `--pinned-receiver` with both recovery commands. For earlier rehearsals, continue using their existing schema pair and leave out the flag. Version 14 refuses a source with existing holds, and version 15 refuses a receiver with existing credits.

A receiver backup retains its identity and schema name. Restore it as the same ledger only after fencing the original writer. This scheme protects against crediting a separately initialized receiver. Recovery from a backup still depends on maintaining one active writer.

### Fence new credits to a reviewed receiving writer

For a fresh isolated rehearsal, pair `SOURCE_MIGRATION_FENCED_WRITER_VERSIONS` (source version 19) with `SUCCESSOR_FENCED_WRITER_VERSIONS` (receiver version 20). Use independent primary PostgreSQL clusters reached over TCP. Both connections need access to their cluster identity through `pg_control_system()`. Pin the receiver with `pinSuccessorReceiptRehearsal`, then read its identity with `readSuccessorMigrationWriter(successorDb, deployment)`. Before the first hold, pass the writer to `pinSourceMigrationRehearsal(sourceDb, deployment, writer.ledgerId, writer)`. The source binds the receiving ledger to the reviewed cluster, database, schema, and server address and port.

Check receiving readiness at each step of a new migration:

1. Pass the separate `successorDb` connection as the final argument to `reserveSourceMigration(sourceDb, deployment, rpc, command, target, successorDb)`. The new hold requires the exact pinned receiving writer, an enabled mint with matching decimals, and room to record the full credit.
2. With the source hold in place, call `checkSourceMigrationReceivingReadiness(sourceDb, successorDb, deployment, command, target)` immediately before issuing the operator authorization. Check again before publishing the proof if that happens separately. Stop if either check fails. Once both matching proofs are public, any payer can relay the approved migration under the vault's on-chain rules.
3. Pass `successorDb` with the signed bytes to `recordSourceMigrationSubmission(sourceDb, deployment, rpc, command, target, signedTransaction, successorDb)`. Relay those exact bytes only after the call succeeds. Call it for each fresh signed attempt and for any relay of the same recorded signature after an outage.

A classic SPL migration also requires both ledgers to use the precision recorded in the initialized classic mint at finalized commitment. Pass `{ primary: rpc, minContextSlot }` as the final argument to `checkSourceMigrationReceivingReadiness` for these mints. The reserve and staging calls use their existing RPC connections. Before a new credit, both receiving RPC witnesses must agree on mint precision, and each reads the mint at or beyond its own receipt observation. Native SOL uses nine decimals.

A readiness check observes the writer and its capacity at that moment. Later writes or an outage can change either. These checks run in the isolated rehearsal tools. The live protected signer authorizes withdrawals only.

The fenced rehearsal can prepare a signing reference with `prepareReviewedMigrationAdmission` after the owner proof has finalized. It checks the pending hold, the reviewed receiving writer and mint, and one finalized view of the source policy, operator, Clock, owner proof, and receipt. The reference binds the exact on-chain authorization message and migration instruction, including the reviewed payer and account roles. Preparation returns reference data without signing, publishing proofs, or reserving additional funds. Use this evidence in the isolated signing rehearsal. The reference is an observation, and the on-chain payer and proof rules still govern relay.

Use `--fenced-receiver` with both recovery commands. Set `DATABASE_URL` to the authoritative source connection. Source recovery can settle a finalized submission or release an expired hold using source evidence while the receiver is unavailable. For successor recovery, also set `SUCCESSOR_DATABASE_URL` to the separately trusted receiving writer connection. Keep the existing RPC and review-file arguments. Use `--pinned-receiver` for the older version 14/15 pair, or the original commands for earlier rehearsals.

Before recording the one-time authorization for a new credit, successor recovery checks the receiving writer and asset again. The receiver records the source authorization with its credit and journal operation. A retry confirms an already committed credit only when the receipt, posted operation, and its exact credit journal entry all match. If the earlier authorization exists and the receiving credit cannot be verified, the command stops for investigation. Keep the source authorization record and original receiver available for reconciliation. A restored receiving copy cannot obtain a second authorization while the authoritative source retains the first.

Keep one authoritative source outside the receiver's backup and restore process. The source and receiver roles need permission to read `pg_catalog.pg_control_system()`. Use trusted direct connections and keep PostgreSQL `fsync` enabled. The write transactions require a synchronous WAL commit. A physical copy can retain PostgreSQL identity data, so keep restored copies read-only and preserve the source's authorization history. This rehearsal pins one writer for its lifetime. Review a replacement writer or unresolved credit separately against the original journals and finalized receipts.

### Retry a confirmed rollback on the receiving ledger

Source version 22 adds an append-only attempt journal to the fenced source ledger. Pair `SOURCE_MIGRATION_CONFIRMED_ROLLBACK_VERSIONS` with `SUCCESSOR_FENCED_WRITER_VERSIONS` and add `--confirmed-rollback` alongside `--fenced-receiver` on both recovery commands. Pause the rehearsal before upgrading a version 19 source. Earlier permits keep their original reconciliation rules.

The immutable receipt permit stays on the authoritative source. Before the receiver writes, the source commits one active attempt under that permit and checks PostgreSQL's commit acknowledgement. The original, verified receiver connection must acknowledge `ROLLBACK` before any `COMMIT` request for the source to record that attempt as rolled back. The source also requires a commit acknowledgement when it writes the rollback record. A later credit request can start another attempt under the same permit after repeating the custody and writer checks. The receiver records the same permit with the credited operation.

A disconnected connection, an unacknowledged rollback, a commit error, or a crash before the rollback record commits can leave the attempt unresolved. If the source committed the rollback record before losing its reply, the next request can use that durable record. An existing permit and active attempt after a lost commit reply require checking the exact existing credit on the pinned receiver. Keep the original receiver and authoritative source journal for investigation. Use these tools only on the isolated rehearsal ledgers.

### Journal the signed relay before publishing the operator proof

Source version 24 adds the durable signing admission. Resolve open holds before upgrading a version 22 rehearsal. Pair `SOURCE_MIGRATION_SIGNING_ADMISSION_VERSIONS` with the same version 20 receiving ledger and add `--signing-admission` to both recovery commands alongside the two fenced-source flags.

After the owner proof finalizes, prepare the reviewed instruction and sign the relay transaction with the intended Solana payer. Call `recordSourceMigrationSigningAdmission` with the exact bytes before publishing the operator proof. It rechecks the pending hold, owner authorization, and receiving writer. The source synchronously commits the wire hash, signature, signing reference, and its reviewed context, then returns the approved operator message. This rehearsal accepts static transaction accounts. Once the operator proof finalizes, `recordSourceMigrationSubmission` verifies both proofs and requires that durable admission for the exact wire. A re-signed transaction must obtain its own admission.

If an admitted transaction executes before staging, run source recovery by its receipt. Two independent finalized RPCs must agree on the exact signed transaction, custody transfer, consumed proofs, and retained receipt. Recovery journals that signature and debits the held balance in one source transaction. The successor then uses that committed debit to resume credit. If evidence is missing or disagrees while an outbound account exists, the source keeps the balance reserved for reconciliation.

### Retain verified receiving credit on the source

Pair source version 25 with receiver version 26 for a fresh isolated rehearsal. The source must have no existing credit permits and the receiver must have no existing migration credits. Existing rehearsals continue under their original versions. Add `--credit-evidence` to both recovery commands alongside the version 24 flags.

The source attempt commits to the corroborated receiving plan before the receiver writes. The receiver commits the exact source attempt ID with the receipt claim, credit operation, and journal. Recovery rereads those rows on the pinned original writer, checks the committed plan, and acknowledges the matching evidence record on the independent source. A source attempt has one outcome. After a lost commit reply, exact receiver evidence can confirm the credit or a durable acknowledged rollback can permit a new attempt.

A receiver restored to an earlier snapshot can retain its original database identity. If the receiver loses a credit the source confirmed, recovery stops for reconciliation. The original source evidence identifies the attempt and expected credit. Recover the receiver from its authoritative records before resuming.

## Rehearse a withdrawal from a compatible successor

The [compatible successor fixture](../tests/quantum-compatible-successor.test.ts) uses two independently built vaults in the same LiteSVM bank and two isolated PostgreSQL ledgers. It initializes the successor, enrolls fresh keys, reserves the source amount, and migrates under the reviewed successor commitment. The source records version 9 transaction evidence even when a later transfer changes the successor pool. Both ledgers reconcile against the actual migration receipt. The successor credits the receipt once and requires its own owner and operator proofs for the payout.

With `TEST_SUCCESSOR_DATABASE_URL` set to the second disposable PostgreSQL cluster on port 55440, the fixture also runs the version 19/20 workflow. It checks writer readiness before creating the migration proofs and again before relay, restarts both recovery commands, and verifies that the source authorization, receiver credit and final SOL payout reconcile.

The classic SPL case creates a six-decimal test mint and canonical token accounts with the compiled programs. It migrates an amount above JavaScript's safe integer range, rejects a witness report missing the token transfer instruction, then reconciles the captured transaction through both recovery commands. An independent deposit changes the pool after the migration. The credit uses the migration's exact token deltas and leaves the later deposit attributed separately. The case pays out through the successor's compiled token withdrawal and reconciles each ledger against custody.

Before signing, `verifyReviewedMigrationSuccessor` checks the reviewed executable, domain, canonical vault, and both sealed key records in one finalized account read. Pin the owner fingerprint from the intended recovery key and the operator fingerprint from the separate operator review. A classic SPL vault must have no delegate or custom close authority.

`creditReviewedMigrationSuccessor` requires the exact committed debit from the pinned source ledger. It reads the successor accounts and source receipt together at or after the debit's recorded finalized slot. Fresh database connections can resume from the debit and claim the receipt once. A missing debit, released hold, or changed successor policy, key, or vault prevents a new credit. If the successor changes after an earlier successful credit, use the ledger's recorded operation to reconcile that credit.

Both executables use ML-DSA-44. The fixture requests an explicit compute budget because checking the full successor executable uses more than the default single-instruction budget. CI builds the successor at the test-only program address. To reproduce locally with the ordinary vault artifacts and the test PostgreSQL instance on port 55439:

```sh
ZER0_QUANTUM_BUILD_PROGRAM_ID=7DYCAhqwQSKqqL1h8V1XmY1BTcMWxrASQYKNMy87jeg3 \
  cargo build-sbf --tools-version v1.54 --arch v3 \
  --manifest-path programs/zer0-quantum-vault/Cargo.toml \
  --sbf-out-dir target/rehearsal-successor -- --locked
npm run build
QUANTUM_REHEARSAL_SUCCESSOR_ELF=target/rehearsal-successor/zer0_quantum_vault.so \
  node --test build/tests/quantum-compatible-successor.test.js
```

## Review a hash-based successor

The rehearsal also supports distinct SLH-DSA-SHA2-128s successors. Descriptor version 2, suite 2 supports native SOL. Version 3 adds classic SPL tokens. Version 4 adds a permanent receipt for each owner recovery. Use `verifyReviewedSlhMigrationSuccessor` before signing. It checks the independently reviewed code hash, state, domain, canonical vault, and both key records in one finalized observation. A record must match its public-key-derived address and the reviewed SHA-256 fingerprint.

After settling the committed source debit, use `creditReviewedSlhMigrationSuccessor`. It observes the exact receipt and successor accounts together at or after the debit's finalized slot. The ledger credits the receipt once. Use the ML-DSA entry points for suite 1. Each entry point enforces its own account layouts and suite identifier.

### Resume credit after an owner recovery

A vault can receive a migration on Solana before its ledger credits the balance. If the owner then recovers to a new wallet, the original approval still identifies the same vault and policy. The verifier must prove how that policy went from the originally approved owner to the active owner before the ledger can credit it.

For a version 4 successor, pass the original target and review to `verifyReviewedSlhMigrationAfterRecovery` along with the original and current policy epochs and the independently verified active owner record and fingerprint. The verifier derives each receipt address from the config, policy and next epoch. It checks every key and wallet handoff in one finalized snapshot, reconstructs the original state commitment and verifies the active key. The result identifies the original owner record separately from the active wallet, active key and ordered receipt addresses. [Successor binding verifier](../src/quantum/migration-successor-binding.ts)

`creditReviewedSlhMigrationAfterRecovery` repeats the checks alongside the original migration receipt at or after the source debit's finalized slot. The credit stays with the same policy and uses the same one-time receipt identity. This path requires the original operator and accepts up to 91 recovery receipts in a single read. [Receipt credit](../src/quantum/successor-receipt-credit.ts)

The public test uses synthetic account data to verify two consecutive recoveries, reject broken links and confirm that the evidence names the current wallet. It runs without a validator or database. The successor and its migration credit path are local rehearsals.

```sh
npm run build
node --test build/tests/quantum-slh-recovery-binding.test.js
```

### Resume credit after an operator rotates

The reviewed version 4 program saves a permanent history account for each installed operator when it rotates the key. Only the current and replacement keys can authorize the change, and the program permanently bars a retired key from being installed again.

If the operator changes before credit, pass the original review and the independently verified active operator record and fingerprint to `verifyReviewedSlhMigrationAfterOperatorRotation`. It checks both history accounts, verifies the current operator pointer and key, and reconstructs the original configuration commitment. If the owner also recovered, pass their recovery review in the same request. The verifier proves both changes in a single finalized snapshot and still requires separate active owner and operator keys. A combined check accepts up to 88 owner recovery receipts.

`creditReviewedSlhMigrationAfterOperatorRotation` requires the same committed source debit and exact finalized migration receipt. It preserves the one-time credit identity even if the owner and operator rotate between retries. The lifecycle fixture uses synthetic finalized observations and disposable PostgreSQL schemas to verify that concurrent retries and a restart return one credit to the original policy. With the local PostgreSQL test instance running, use `npm run build && node --test build/tests/quantum-slh-operator-binding.test.js`. [Successor binding verifier](../src/quantum/migration-successor-binding.ts)
