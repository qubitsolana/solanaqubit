# Optional quantum activation procedure

Quantum protection is a separate, opt-in balance. The regular application stays the default. No existing balance, session or withdrawal is converted automatically.

## Release inputs

Keep an owner-controlled release manifest with the program and configuration addresses, deployment domain, prepared operator-key account and public key, operator epoch, exact ELF byte length and SHA-256. Keep fee-payer, program-allocation and operator-account keypair files private. They must be dedicated to this deployment. The operator signing seed belongs only in its isolated signer and encrypted backup, never in the application or fee-payer configuration.

Build the exact program address with `ZER0_QUANTUM_BUILD_PROGRAM_ID` using the pinned SBF toolchain. Run the tests against that ELF using `ZER0_QUANTUM_TEST_ELF`; verify the tested file's hash before uploading. Do not substitute the development-address binary or an automatically generated build keypair.

## On-chain deployment

1. Check the funded deployment wallet, current rent requirements and the complete release manifest. Use an explicit owner-only Solana CLI configuration; do not change the user's global CLI defaults.
2. Deploy the reviewed ELF to its dedicated address with an explicit resumable buffer, exact allocation size and `--final`. Leave feature verification and preflight enabled. The buffer key is retained privately until deployment finishes so a timeout can resume the same upload.
3. Verify the program and ProgramData addresses, immutable authority and exact deployed bytes. An existing account with different bytes or authority stops the process; it is not overwritten.
4. Create the prepared public operator-key account at the manifest address, then initialize the configuration using the dedicated payer and domain. Reuse and verify completed accounts after an interrupted attempt instead of allocating new identities.
5. Run `verifyQuantumRelease` against two independently configured RPC providers with the exact ELF and manifest. The ordinary runtime cannot accept a JSON file that merely claims this check passed.
