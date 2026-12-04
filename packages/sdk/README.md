# Solana Qubit SDK

TypeScript clients for Qubit's private payment service and optional protected accounts. The protected account client uses an ML-DSA-44 key for post-quantum authorization and recovery. The SDK checks authorization details before prompting a wallet or signing with a recovery key.

| Entry point | Use |
| --- | --- |
| `@qubitsolana/solana-qubit-sdk` | `PaymentClient` for ordinary wallet authorization |
| `@qubitsolana/solana-qubit-sdk/quantum` | `QuantumClient` and supported protected-account configuration |
| `@qubitsolana/solana-qubit-sdk/recovery-key` | Generate, import, back up, and lock a separate recovery key |
| `@qubitsolana/solana-qubit-sdk/quantum/messages` | Inspect the versioned protected-account command format |

The clients receive a transport from your application. `PaymentClient` speaks the compatible `/v2` API and `QuantumClient` speaks `/v3`. Use the configuration from the intended Qubit deployment and keep its credentials server-side. Recovery key material belongs on the user's device. Store the encrypted or offline backup together with the protected account address and verified deployment details. Applications should check feature availability against their deployment before showing payment or recovery controls.

`QuantumClient` uses the deployment and asset configuration supplied at construction for every approval. To switch to another verified deployment, create a new client and start a new approval. Existing client instances keep their original configuration for authorization.

Use `payment(key, "send", protectedAccountAddress, mint, amountAtoms)` to move funds to another protected account inside Qubit. To pay a regular Solana wallet, choose Payout to Solana and call `payment(key, "withdraw", walletAddress, mint, amountAtoms)`. The SDK stops a protected send to a regular wallet before requesting an intent or signing.

For recovery after a Solana wallet compromise, call `recover(currentKey, policy, newWallet, replacementKey, { requireNewWallet: true })`. A compatible service checks the destination against the finalized linked wallet before the client asks for a recovery signature. Deliberate key-only rotations can use the existing call without this option.

To verify control of a replacement wallet, pass `{ destinationSigner }` when calling `recover`. The signer exposes `address()` and `signMessage(message)`. It must be connected to the reviewed replacement address and sign the off-chain confirmation for that particular recovery request. The SDK verifies that signature before authorizing the move with the separate recovery key. This option requires service support and also checks that the destination differs from the linked wallet.

## Build and package

From the repository root, install the reviewed workspace dependencies and pack only the SDK subpackage. The pack step compiles the shared client modules and emits JavaScript and TypeScript declarations.

```sh
npm ci --ignore-scripts --include=optional
cd packages/sdk
npm pack
```

The package is ESM and supports Node.js 24–26. [GitHub releases](https://github.com/qubitsolana/solanaqubit/releases) carry the installable SDK archive and its SHA-256 checksum.
