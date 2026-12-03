# Mainnet protected accounts

Solana Qubit uses post-quantum signatures for optional protected accounts. A separate ML-DSA-44 key authorizes payments from the protected balance and can rotate access to another Solana wallet. A public payout requires both the account owner's authorization and the operator's authorization. Standard USDC payments continue to use the regular account flow.

The protected vault was finalized on Solana mainnet on December 1, 2026. The [program deployment](https://explorer.solana.com/address/8PfwEDrRCiNy3LyUxgSWVzZb5c4t6afFwnQ7ZW37AyeU) has no upgrade authority. The verified program image is 747,520 bytes with SHA-256 `9532276fb6b9da5da457815cac998a4ec729bdb252de5d5e9df3e431a14198cf`.

The funded SOL test exercised the [deposit](https://explorer.solana.com/tx/5ZRggNY3LYQ62Ttzhg39RYoKor88kwbHsUXnxsTheqjura4wwbztJcjycaHKJ238s7r8pDstEVYZytCCPU1T5MPz), a payment between protected accounts, [recovery to a different wallet](https://explorer.solana.com/tx/xAsZZuuKJpwbHhrpWWRhrEzmsnGqxg42SGaskyemFvYppEtoykbYBMXX14wtXEtPhxY7aFf4Zxy8mfLREtjwLmy), and the [final payout](https://explorer.solana.com/tx/3FzvLS6WLjr7xV37KKkbPJz3GE4An2zwXwnMbEu1vcnNUN6eJFgteRMnE72AYPTsuHM7ycr36GNDJq3Lf4sZhyuU). The recovery check also verified that the old session and old key could no longer authorize protected actions.

See the [custody and authorization model](PROTOCOL.md), [release verification procedure](RELEASING.md), and [protected wallet guide](https://solanaqubit.com/docs/quantum-protection).
