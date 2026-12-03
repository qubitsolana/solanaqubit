# Release verification

Use a reviewed commit and build both vaults with the pinned SBF toolchain. Preserve the compiler version, lockfiles, program address, exact ELF length, and SHA-256 in release evidence. Validate local ledger, SVM, and validator behavior using the tested release bytes.

A mainnet deployment requires observing the deployed bytes, upgrade authority, configuration, and operator identity from independently configured RPC providers. Use separate canary accounts and verify a deposit, transfer, recovery, and payout before announcing availability. Record the receipts and distinguish local tests from production evidence.

Publish source and verification artifacts associated with the tested commit. Run checks on every PR and create release notes from reviewed changes. Keep environment credentials, signing material, recovery backups, deployment hosts, and service configuration out of the repository and artifacts.
