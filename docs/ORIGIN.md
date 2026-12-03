# Source origin and notices

The payment service, journal, vault programs, and protected account implementation in this release were written as a separate implementation. The existing application's observed contracts and the earlier use of the Solana Foundation's Private Channels project informed its compatibility requirements. This source release does not include the Private Channels runtime, program implementation, or audit reports.

The service uses standard Solana SDK and SPL Token conventions, Anchor account constraints, PostgreSQL, and JOSE tokens. Their respective licenses apply. The ML-DSA-44 test corpus comes from Project Wycheproof. Its upstream revision, digest, and Apache-2.0 license are retained under `programs/zer0-quantum-vault/test-vectors/`.

Existing public deployments should be assessed against their own program addresses, artifacts, and release evidence. Previously published audits of other implementations do not establish coverage of Qubit source.
