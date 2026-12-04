# Release verification

Use a reviewed commit and build both vaults with the pinned SBF toolchain. Preserve the compiler version, lockfiles, program address, exact ELF length, and SHA-256 in release evidence. Validate local ledger, SVM, and validator behavior using the tested release bytes.

A mainnet deployment requires observing the deployed bytes, upgrade authority, configuration, and operator identity from independently configured RPC providers. Use separate canary accounts and verify a deposit, transfer, recovery, and payout before announcing availability. Record the receipts and distinguish local tests from production evidence.

Publish source and verification artifacts associated with the tested commit. Run checks on every PR and create release notes from reviewed changes. Keep environment credentials, signing material, recovery backups, deployment hosts, and service configuration out of the repository and artifacts.

## Verify the backend candidate from GitHub main

The **Verify Qubit source** workflow archives the same Linux AMD64 container that passed its runtime checks. For successful runs on `main`, GitHub signs the bundle with the source commit and workflow identity. Download it from the run for the reviewed commit. Use that image for promotion so current base images or dependency registries cannot change the reviewed runtime.

Set `RUN_ID` and `RUN_ATTEMPT` from the successful run and `REVISION` to its reviewed full Git commit. Use a fresh directory with GitHub CLI, Docker and `jq`.

```bash
set -euo pipefail
repo=qubitsolana/solanaqubit
gh run view "$RUN_ID" --repo "$repo" --attempt "$RUN_ATTEMPT" --json conclusion,headBranch,headSha \
  | jq -e --arg revision "$REVISION" '.conclusion == "success" and .headBranch == "main" and .headSha == $revision'
gh run download "$RUN_ID" --repo "$repo" --name "backend-$REVISION-$RUN_ATTEMPT"
gh attestation verify qubit-backend.tar.gz --repo "$repo" \
  --signer-workflow "$repo/.github/workflows/verify.yml" \
  --source-ref refs/heads/main --source-digest "$REVISION" --deny-self-hosted-runners
tar -xzf qubit-backend.tar.gz
jq -e --arg revision "$REVISION" '.revision == $revision and .platform == "linux/amd64"' release.json
docker image load --input image.tar
image="qubit-backend:$REVISION"
image_id=$(docker image inspect --format '{{.Id}}' "$image")
test "$image_id" = "$(jq -r '.imageId' release.json)"
test "$(docker image inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$image_id")" = "$REVISION"
```

Record the image ID and source revision when promoting the candidate. Keep the prior verified image available for rollback. The protected runtime also needs the independently verified mainnet vault release, signer and host-provided configuration. Complete the protected rollout checks below before starting it.

## Verify the mainnet vault

The [v1 mainnet manifest](releases/mainnet-v1.json) pins the binary digest, vault configuration, and the operator's public verification key. The release ELF previously used in the staging test matched two independent finalized Solana RPC observations on December 3, 2026. The program had no upgrade authority.

With Node.js 24–26, run:

```sh
npm ci --ignore-scripts --include=optional
npm run build

QUBIT_RPC_PRIMARY_NAME=Solana \
QUBIT_RPC_PRIMARY_URL=https://api.mainnet-beta.solana.com \
QUBIT_RPC_SECONDARY_NAME=PublicNode \
QUBIT_RPC_SECONDARY_URL=https://solana-rpc.publicnode.com \
node scripts/verify-mainnet.mjs --manifest docs/releases/mainnet-v1.json --from-chain
```

The report includes the program and configuration IDs, signature suite, immutable program status, artifact digest, and the finalized slot observed at each provider. The public endpoints can be rate-limited. If needed, set the four environment variables for two other independently operated HTTPS RPCs.

Use `--artifact /path/to/reviewed.so` in place of `--from-chain` to compare a local release ELF against the same manifest and finalized program state. The `--from-chain` mode checks the deployed bytes against the pinned digest. Reproducing the ELF from source requires a separately verified build. Both modes use read-only RPC calls and need no wallet, signer, or database.

## Roll out the protected runtime

Run the candidate with `node build/src/quantum/cli.js --preflight` before stopping the active worker. It uses finalized RPC reads to verify the configured vault and fee budget, and authenticates a public descriptor from the separate signer. On mainnet, both providers must agree with the reviewed release, and the signer key and scope must match that release and the configured assets. Check database access, the payer and the HTTP listener separately during staging.

For a fresh installation, run `node build/src/quantum/cli.js --migrate` with the reviewed chain settings and the isolated database connection before starting the signer. This prepares the tables the signer needs to authorize withdrawals. Then start the signer and run preflight. Normal startup checks the chain and signer before applying migrations and registering assets. Reconciliation starts after the HTTP listener binds.

For the protected payout worker upgrade that separates account and payout locks, drain and stop the old worker before starting the replacement. The two versions use different advisory lock keys. The replacement resumes from durable payout reservations and finalized receipts.

The protected runtime polls deposits and payouts independently. It bounds individual RPC requests, stops both pollers on shutdown, and waits for active work and HTTP requests before closing the database. A submission whose outcome is still unknown stays reserved for receipt reconciliation after restart.

A protected payout reservation can be released after verified expiry or account recovery if a finalized receipt read shows it was never initialized. The receipt read must reach the slot that established expiry or recovery. A recorded finalized payout signature keeps the reservation pending if the receipt is temporarily unavailable. When the matching receipt appears, settlement preserves the recorded transaction signature.

The protected runtime keeps a 16-connection database budget per process. It reserves 12 connections for queries, three for account locks, and one for payout locks. Lock sessions use the same keys across processes. A session whose unlock could not be confirmed is discarded before another request can use it.

When a protected operation detects that its lock session disconnected, it cancels that operation's RPC requests and rolls back any ledger transaction that has not started committing. A submission that reached Solana before the disconnect stays reserved and is reconciled against its finalized receipt. Idle session failures allow the pool to reconnect without terminating the service.

A lost transaction connection is discarded and its result is reported as unresolved. Retried enrollment and recovery plans must verify the finalized wallet, key record and epoch before completing bookkeeping and clearing the stored allocation key.

### Enable protected deposit history

Use the reviewed, attested backend image and the existing protected database and signer settings. The default continues to use schema versions `[1, 2, 3, 4, 21]`. Drain the protected HTTP server and stop both reconciliation pollers before applying the additive migration. It creates an empty attempt table and index, but adding foreign keys needs locks on the existing account and asset tables. A competing lock times out after 1.5 seconds and rolls back the migration transaction. A successful retry uses the same packaged SQL and checksums.

Run the protected CLI with `ZER0_QUANTUM_DEPOSIT_HISTORY_ENABLED=true` and `--migrate`. The migrator requires the exact v21 checksums in `zer0_quantum` or an already completed installation. It verifies the primary and durability setting, then applies schema 23 and its checksum under the existing schema advisory lock in one acknowledged transaction. This command uses the usual read-only chain checks and does not start the signer or the serving process. After a lost command response, run verification or retry the same packaged migration to determine what committed.

With the same flag, run `node build/src/quantum/cli.js --verify-deposit-history` against the intended database using the serving login. This uses a read-only transaction to confirm the installed checksums, the primary and durability setting, the attempt table columns and keys, the history index, immutability triggers and runtime privileges. The command reports catalogue status and needs no RPC, payer or signer. With the flag enabled, `serve` requires this verification to pass and never applies schema 23 itself. Before exposing the upgraded backend, confirm `/v3/config` advertises `depositHistoryVersion: 1` alongside the existing exact transaction status capability. The frontend can check the authenticated recent and recorded-status endpoints without submitting a deposit.

Keep the additive migration and recorded attempts if you roll back. An older image can still serve the same ledger and exact in-tab deposit status. It will relay new deposits without recording history. Keep a verified image that supports schema 23 available for rollback once history is enabled, so new submissions keep their recoverable records.

## Rehearse an ordinary payment ledger migration

Use separate, disposable source and receiving schemas with `PAYMENT_MIGRATION_VERSIONS` from `src/migration.ts`. The ordinary and protected runtimes keep their existing schema versions. Migration 016 creates a ledger identity and records the sealed export and accepted approval.

1. Review the receiving vault's finalized genesis, program, vault configuration and immutable release digest. Register its complete mint and decimal list. Read the receiver identity with `readMigrationReceiver` against that independent review.
2. Stop source transaction admission and pause new deposits at the vault. Record the finalized pause slot and reconcile receipts against a finalized scan at or after that slot. Resolve signed submissions, payouts and reservations before freezing the source. The database fence and its pending-deposit records cover app submissions. The ordinary observer does not pin its scan to the pause slot, so chain reconciliation requires separate evidence.
3. Freeze the source and use `exportFrozen` with the reviewed receiver. The export seals the source ledger in frozen mode and pins the checkpoint to the first receiver selected. Review the checkpoint and the asset liabilities, then sign `snapshotMessage(snapshot)` with the approved operator. Previously signed v1 snapshots can still be inspected. An import requires a fresh v2 approval for its named receiver.
4. Supply the independently reviewed source checkpoint, receiver and approver to `importApproved`. Read finalized custody from the reviewed receiving vault for every approved mint, including assets with zero liabilities. The import records one approval and its balances atomically and leaves the receiver frozen.
5. Review backing and writer isolation separately before activation. A restored copy carries the original ledger identity. Fence the original and any other copy before a restore can serve writes. The live legacy service needs its own drain, export and custody reconciliation before this procedure can be used for a production cutover.

### Check the legacy deposit cutoff

Select the last independently reconciled public block as the exclusive lower anchor. Take finalized mint gate reads after the per-mint pauses and choose an inclusive cutoff that covers every recorded read slot. Verify the deployed escrow artifact, instance and mint profiles before recording the review. Keep the deposit gate closed throughout the review. The selected pause leaves withdrawals available for the drain.

Record the pinned sources in a `LegacyDepositCutoverReview` JSON file. Include the escrow program, instance and release digest, public genesis and both archive provider names, lower and upper block anchors, the separately reviewed private chain checkpoint, and the covered mints with each exact pause position and private mint authority.

Prepare `LegacyDepositCutoverEvidence` in a private directory. Include the two sequences of full finalized `getBlock` JSON records with their requested slots, each provider's finalized mint account read within the covered range, the escrow indexer's committed slot, and finalized private mint transactions indexed by their source event IDs. Use JSON instruction encoding and retain inner instruction metadata and loaded addresses when present. The verifier follows parent links, compares transaction order and checks the net amount credited for each deposit. [Solana block RPC](https://solana.com/developers/docs/rpc/http/getblock)

Run the verifier with the reviewed inputs and, once available, the exact v2 snapshot.

```sh
npm run build
node build/src/check-legacy-deposit-cutover.js --review review.json --evidence evidence.json --snapshot frozen-snapshot.json
```

The output contains cutoff slots, a deposit count and a digest. The optional snapshot adds a separate approval message bound to both the evidence and the snapshot. Keep that approval with the frozen export. Review the lower anchor and archive provenance before relying on the output. Confidential deposits and independently handled refunds require separate reconciliation. Verify drained payouts, actual custody, writer fencing and the receiving balances before activation.

### Verify terminal legacy withdrawals

Use independently reconciled starting anchors on both chains. Resolve earlier burns before those anchors so every open withdrawal is represented in the checked history. Establish the highest assigned or released nonce at the public lower anchor from the reviewed prior history. Every nonce in the new window must exceed that baseline. Review the deployed private withdrawal program and the exact mapping from each burn event ID to its escrow release nonce. The indexer assigns that nonce after the burn.

Stop private writer admission for the final snapshot. The checked-in private block RPC serves stored blocks and its commitment parameter alone does not establish a writer fence. Verify the cutoff against independent authorized observations of the fenced private ledger. Keep the escrow deposit gate closed and drain withdrawals before closing the release gate. Archive the public history through both final mint gate reads.

Supply a `LegacyWithdrawalCutoverReview` with the earlier deposit review, the extended escrow cutoff, the reviewed prior nonce ceiling, the independent private archive range, the reviewed withdrawal program release, each final mint pause, and the exact burn-to-nonce list. Supply a `LegacyWithdrawalCutoverEvidence` with both escrow archives, both private archives, the deposit observations, both final mint gate reads per asset, and the withdrawal indexer's committed slot. The existing deposit review is reverified from the same public archives, and deposit credits in the private archive must agree with it.

```sh
node build/src/check-legacy-deposit-cutover.js --withdrawals --review payment-review.json --evidence payment-evidence.json --snapshot frozen-snapshot.json
```

The verifier requires each burn to have one matching payout or one private refund. A payout matches the burn's public destination and amount against the finalized escrow instruction. A refund restores the burned principal to the initiator's private token account. The separate withdrawal fee is retained. The verifier uses archived release coverage and the closed gates to check that a refund has no matching payout in the checked interval. It rejects unresolved burns, extra outcomes, reopened gates and unsupported scoped evidence.

Keep the combined approval message with the exact frozen snapshot. Use the inventory check below to reconcile the balance rows. Review custody, pending operations, and the source and receiving writer state before moving custody or activating the receiver.

### Reconcile the frozen source balances

Drain the private writer and fence every path that can commit to the source database, including administrative storage writes. From the same frozen account table and committed block tip, each of two independent operators checks the deployed source release, the database deployment ID and writer epoch, and the complete token account inventory. Include all rows owned by the source token programs and each reviewed mint's withdrawal configuration account. Preserve the account address, program owner, lamports, executable flag and raw account data. Treat these files as sensitive ledger data and keep them outside the source repository.

Record the fence, both observer names and signing keys, the assigned source ledger and checkpoint UUIDs, the exact receiving deployment and ledger, and each private mint's authority and treasury profile in a `LegacySourceBalanceReview`. Each observer independently computes and signs `legacySourceInventoryMessage(inventory, observerName)` after confirming the complete capture. Store the normalized `LegacySourceInventory` and both detached signatures as `LegacySourceBalanceEvidence`. The deployment ID is the 16 database bytes in lowercase hex. Record the writer epoch and lamports as decimal strings and raw account data as canonical base64.

```sh
node build/src/check-legacy-deposit-cutover.js --withdrawals \
  --review payment-review.json --evidence payment-evidence.json \
  --inventory-review inventory-review.json --inventory-evidence inventory-evidence.json \
  --snapshot frozen-snapshot.json
```

The check verifies the two signed observations against the exact private archive tip and reconciles all reviewed mint supply to the frozen token holdings. The prepared v2 snapshot must preserve every wallet's exact base-unit balance under the corresponding public mint. Any treasury balance follows its reviewed treasury wallet and is counted separately in the output. The supported profiles are plain SPL Token mints and associated accounts, or Token-2022 mints with only PermanentDelegate and associated accounts with only ImmutableOwner. Resolve unsupported, frozen, delegated, or non-associated positive holdings before using this path.

The output binds the payment cutoff, frozen inventory, and exact snapshot in one approval message. Observer signatures attest what the operators captured. Confirm the database fence and completeness at capture time and verify finalized escrow backing separately. The ordinary import accepts its own signed v2 snapshot. Apply balances, move custody and activate the receiver only after the corresponding operational reviews.

### Reconcile finalized escrow custody

Choose paired opening checkpoints on the public and private chains after the reviewed escrow token accounts exist. At those checkpoints, confirm that the private supply matches escrow custody and that no payments remain unresolved across the opening boundary. Keep the private opening supply evidence with the review. The stricter cutoff rejects a public-window deposit that was credited at or before the private opening checkpoint.

Supply a `LegacyEscrowCustodyReview` with the opening private supply per mint, reviewed mint freeze authorities and two pinned observers. Each observer independently verifies the opening boundary and obtains the raw public mint and escrow token account rows at the exact opening and closing finalized banks. Record each bank's genesis, committed slot and blockhash. Solana RPC `minContextSlot` provides a lower bound on the read slot. Sign `legacyEscrowCustodyObservationMessage` only after verifying the exact read context and checkpoint provenance.

```sh
node build/src/check-legacy-deposit-cutover.js --withdrawals \
  --review payment-review.json --evidence payment-evidence.json \
  --inventory-review inventory-review.json --inventory-evidence inventory-evidence.json \
  --custody-review custody-review.json --custody-evidence custody-evidence.json \
  --snapshot frozen-snapshot.json
```

For each classic SPL Token escrow mint, the check compares opening custody plus verified net deposits minus finalized payout debits with closing custody and frozen private supply, including treasury holdings. Refunded burns contribute zero. The approval message binds both escrow banks, verified payments and frozen balances to the exact receiving snapshot. This compares custody endpoints and reviewed payment flows. Verify any separately routed escrow activity, the actual custody transfer and the receiving vault independently before importing or activating.

### Stage a custody-verified receiving import

The legacy receiving schema adds migration 017 to the ordinary payment migration schema. Start with a separate unused isolated schema on migration 016 and register its exact mint list. Use `readMigrationReceiver` to read its identity against the reviewed deployment manifest. Pin the final review to that identity and the frozen source checkpoint.

Store the reviewed payment, source inventory, escrow, transfer, source program and receiving vault in a `LegacyPaymentMigrationReview`. Collect the corresponding `LegacyPaymentMigrationEvidence` from the two archived chains and the signed bank observations. The two public archive witnesses must cover the full transfer interval after the escrow cutoff. For each positive classic SPL mint they must show one successful transaction that keeps deposits blocked, releases the exact liability to the canonical receiver token account, and restores the withdrawal block within the same transaction.

Use the same finalized escrow cutoff bank for the opening receiving observation. Include the raw mint and both custody token accounts for every approved mint, the source and receiver Program and ProgramData accounts, the paused receiving configuration and its mint policies. The receiver starts empty and ends exactly backed. The source ends empty for those mints. Sign the exact opening and closing observations with both approved observers after verifying their provenance and the reviewed program artifacts.

```sh
node build/src/legacy-payment-migration-cli.js check --review review.json --evidence evidence.json --snapshot snapshot.json
node build/src/legacy-payment-migration-cli.js pin --review review.json --schema receiving_schema
node build/src/legacy-payment-migration-cli.js apply --review review.json --evidence evidence.json --snapshot snapshot.json --approval approval.txt --schema receiving_schema
```

`check` emits the exact message for the approved signer. Store the detached signature in `approval.txt`. Set `DATABASE_URL` or `DATABASE_URL_FILE` for the pinned receiving database. Set `TREASURY_WALLET` to its reviewed treasury for `apply`. The importer rechecks the archives, account observations and signature, then commits the balances and receipts in one transaction. An exact retry returns the existing migration ID. The receiving ledger stays frozen until a separate activation check verifies current custody and writer isolation.

Bind the receiving runtime to the exact ledger with `LEGACY_PAYMENT_SCHEMA` and `LEGACY_PAYMENT_REVIEW_FILE`. The review must match the pinned policy and asset inventory. The runtime checks the Solana genesis, program, vault configuration, asset decimals and settlement operator against that review.

The activation evidence extends the same finalized public archive after the custody transfer. It requires a fresh paused receiving bank, the expected backing and a fresh signed source retirement observation. Once the ledger enters serving mode, the API waits for worker checks from the current activation. New deposits also require a current finalized observation that the receiving vault has opened deposits. Previously finalized deposit receipts can still be credited while new deposits are paused.

### Activate or freeze the receiving ledger

Before starting the observation clock, prepare a signed import reference from the full historical evidence, the original snapshot and the detached import approval. Keep these files in the private review workspace.

```sh
node build/src/legacy-payment-migration-cli.js prepare-activation-import --review review.json --evidence evidence.json --snapshot snapshot.json --approval approval.txt > activation-import.json
```

Use the resulting reference as `--evidence` for activation and the post-import witness commands. The reference retains the historical receiving banks and their observer signatures. The offline witness reconstructs the original import approval and checks its signature and both banks. `activation-check` and `activate` also check the recorded receiver receipt and the database clock. Keep the full historical evidence for audit and for callers using the full `--evidence` path.

Collect the activation evidence after import. Have both pinned source observers sign the retired source's unchanged checkpoint and the operational fence. Have both pinned custody observers sign the fresh finalized receiving bank and its observation time. The activation file combines those records as `sourceFence` and `publicBank`. The receiving vault is paused during this review. The public archives must extend its recorded transfer without any intervening writes to the custody accounts.

```sh
node build/src/legacy-payment-migration-cli.js activation-check --review review.json --evidence activation-import.json --snapshot snapshot.json --activation activation.json --schema receiving_schema
node build/src/legacy-payment-migration-cli.js activate --review review.json --evidence activation-import.json --snapshot snapshot.json --activation activation.json --approval activate.txt --schema receiving_schema
node build/src/legacy-payment-migration-cli.js freeze --review review.json --migration-id MIGRATION_ID --schema receiving_schema
```

Sign the message emitted by `activation-check` and save its detached signature in `activate.txt`. Submit both observations within five minutes. `activate` checks the receiving database clock, exact imported balances and proof, then writes the activation receipt and serving state atomically. Use a dedicated receiving schema and a privileged migration role. Treat the on-chain operator, serving role and migration role as separate authorities.

Emergency freeze closes new payment admissions on that receiver. Reconcile previously admitted on-chain work against its receipts. An exact repeat of the activation command reports the recorded state, including a later emergency freeze.

Use a PostgreSQL 16 or later service login with read access to the migration and activation records. Give ledger workers the usual payment-table grants and column-level `UPDATE (singleton)` on `deployment_state` for row locking. Keep ownership, schema creation and writes to migration and activation metadata with the migration role. Check grants inherited by the service login and roles it can assume. [PostgreSQL row locking](https://www.postgresql.org/docs/16/sql-select.html) · [Privilege inspection](https://www.postgresql.org/docs/16/functions-info.html)

### Check archive providers

Run the offline provider check for `public` and `private` before collecting a migration archive. Use known finalized reference transactions on each reviewed genesis. Keep their provenance separate from the provider responses you will test, and confirm the reference scope against the operational exclusions before collecting any responses. Reference blocks may fall outside the migration window.

| Chain | Required references |
| --- | --- |
| `public` | `v1` with inline resource limits, `v0-lookups` with a resolved account used by the message, and `token-cpi` with a classic SPL TransferChecked inner instruction and exact token balance changes |
| `private` | `private-credit` with a deposit mint recognized by the reviewed private credit parser |

For each known signature, save a trusted raw capture as an object with `genesis` and `block`. These fields hold the JSON-RPC envelopes for `getGenesisHash` with ID `genesis` and a full finalized `getBlock` with the slot as its ID. Assemble the objects printed by `reference` into a JSON array. Review that array and keep it with the independent provenance record.

```sh
node build/src/legacy-rpc-probe-cli.js reference public --review review.json --kind v1 --signature SIGNATURE --input trusted-v1.json
node build/src/legacy-rpc-probe-cli.js plan public --review review.json --references public-references.json
node build/src/legacy-rpc-probe-cli.js check public --review review.json --references public-references.json --input public-providers.json
```

Run the same commands with `private` and its reference kind for the private chain. The plan gives the exact finalized block requests. Save both tested providers' raw envelopes as an array with two `{ "provider": ..., "genesis": ..., "blocks": [...] }` entries. Preserve the original JSON integers. The check compares the reviewed parent and block hashes, both full provider receipts and a digest of each reviewed reference transaction. Its output lists the checked slots and reference digests without printing the transaction body. A successful check confirms the sampled capabilities. Provider independence and complete migration-window evidence still require separate review. [Solana getBlock](https://solana.com/developers/docs/rpc/http/getblock)

### Prepare RPC capture files

Generate request templates and normalize saved responses offline with the same reviewed migration manifest. The command reads files and prints JSON. Before collecting any responses, confirm the scope against the operational exclusions. Keep requests, captures and normalized evidence in the private review workspace.

```sh
node build/src/legacy-rpc-evidence-cli.js plan STAGE --review review.json
node build/src/legacy-rpc-evidence-cli.js normalize STAGE --review review.json --input capture.json
```

| Stage | Scope |
| --- | --- |
| `public-cutoff` | Public archive opening through the escrow cutoff |
| `private-cutoff` | Reviewed private archive interval |
| `custody-transfer` | Escrow cutoff through the reviewed transfer checkpoint |
| `activation-window` | Transfer checkpoint through the fresh activation bank |
| `escrow-open`, `escrow-cutoff` | Public mint and escrow holding at the opening or cutoff bank |
| `receiving-open`, `receiving-close`, `activation-close` | Both custody holdings, reviewed mints and policies, receiver configuration, and source and receiver program accounts at the selected bank |

Add `--anchor fresh.json` to both `activation-window` and `activation-close`, with the same reviewed `{ "slot": ..., "blockhash": ... }`.

For an archive stage, save two captures as an array. Each capture has `provider`, `genesis` and `blocks`. Use the two provider labels from the plan and keep each provider's responses independently sourced. `genesis` is the raw JSON-RPC envelope for `getGenesisHash`. `blocks` contains raw `getBlock` envelopes with the requested slot as their response ID. Follow `result.parentSlot` from the upper checkpoint back to the lower one, and check the lower header separately. Include full blocks only above the lower checkpoint. The request accepts legacy, v0 and v1 compiled transactions. If a required block is unavailable or its format exceeds the supported version, stop the capture. Preserve raw JSON so full-width v1 priority fees survive normalization. [Solana getBlock](https://solana.com/developers/docs/rpc/http/getblock)

Agave RPC 4.2.2 fixed older releases that could mislabel v1 and lose its inline config. The migration still requires legacy-format signatures for its approved atomic custody release. [Solana v1 guidance](https://solana.com/upgrades/larger-transaction-sizes)

For every block, both captures must agree on the ordered transaction signatures, compiled messages, resolved lookup addresses, v1 inline configuration and finalized outcomes. The comparison also checks execution evidence used to reconcile custody, including inner instruction data and exact token balances. A provider that omitted this metadata cannot corroborate a receipt that includes it. Check provenance and the v1 reference transaction on each provider before trusting the agreement. [Solana RPC JSON structures](https://solana.com/developers/docs/rpc/json-structures)

Transaction validation errors identify the finalized slot and the zero-based transaction index in its block. Malformed records also identify the provider by its position in the review.

For a custody bank, save one object with `genesis`, `block` and `batches`. Save the raw genesis and block header envelopes from the plan. Each batch has the ordered `addresses` from its request and the raw JSON-RPC `response`. The normalizer checks `context.slot` on every batch. `minContextSlot` sets a lower bound. An exact historical bank requires retained account-state receipts or a reviewed historical snapshot. Preserve the unmodified JSON numbers from RPC so large lamport values remain exact. [Solana getMultipleAccounts](https://solana.com/developers/docs/rpc/http/getmultipleaccounts)

The normalized archive pair and bank objects feed the migration evidence and witness commands. Observers verify where each capture came from before signing. A provider label in a saved response does not establish its provenance.

### Prepare observer signatures

Run the witness command on each observer's independently captured input. It reads local JSON and emits the reviewed observer's exact `message` as JSON. Sign the decoded message string and store the detached signature with that observer name. Keep the account captures and evidence files in the private review workspace.

```sh
node build/src/legacy-migration-witness-cli.js STAGE --review review.json --input observation.json --observer OBSERVER
```

For stages that verify an earlier import, add `--evidence evidence.json --snapshot snapshot.json`.
For `source-retirement`, `activation-custody`, and `activation-bank`, you can pass the signed activation import reference as `--evidence` instead.

| Stage | Input | Earlier evidence |
| --- | --- | --- |
| `source-inventory` | Frozen source inventory | The exact source review |
| `escrow-custody` | Opening and closing escrow banks | The reviewed opening checkpoints |
| `receiving-custody` | Opening and closing receiving banks | Verified cutoff, inventory, escrow and transfer evidence |
| `source-retirement` | Source fence observation | Signed import reference or full import evidence |
| `activation-custody` | Fresh closing bank and follow-up archives | Signed import reference or full import evidence |
| `activation-bank` | Fresh public observation with both custody signatures | Signed import reference or full import evidence |

Use the `activation-custody` signatures before preparing the `activation-bank` observation. The second message binds the capture time to the verified bank and recorded transfer. The receiving ledger applies the trusted clock window when checking activation.

## Local verification

Use Node.js 24–26, Docker for the disposable PostgreSQL database, and Agave 4.2.2 with SBF platform-tools v1.54. The named Compose project starts a database on port 55439. The validator suite connects over loopback using a dedicated CLI configuration and fresh test keys. It refuses public-chain genesis hashes. Use a disposable runner or isolated test network because Agave opens RPC and faucet listeners on all interfaces. [Agave validator RPC configuration](https://github.com/anza-xyz/agave/blob/v4.2.2/test-validator/src/lib.rs#L1106-L1117)

```sh
npm ci --ignore-scripts --include=optional
docker compose -p qubit-source-test up -d --wait
cargo build-sbf --tools-version v1.54 --manifest-path programs/zer0-vault/Cargo.toml --sbf-out-dir target/deploy -- --locked
cargo build-sbf --tools-version v1.54 --arch v3 --manifest-path programs/zer0-quantum-vault/Cargo.toml --sbf-out-dir target/deploy -- --locked
npm test
python3 scripts/test-rpc.py
docker compose -p qubit-source-test down -v
```

The standard local builds use development addresses. The protected program reads an explicit program address at build time for reviewed release binaries.

To rehearse the legacy custody transfer with compiled instructions, provide the reviewed legacy escrow ELF and its independently recorded SHA-256. The test runs both programs in LiteSVM with generated authorities and compares the actual CPI records and token balance changes with the transfer verifier.

```sh
LEGACY_ESCROW_REHEARSAL_ELF=/path/to/reviewed-escrow.so \
LEGACY_ESCROW_REHEARSAL_SHA256=REVIEWED_SHA256 \
node --test build/tests/compiled-legacy-transfer.test.js
```
