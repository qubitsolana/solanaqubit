import { LiteSVM, FailedTransactionMetadata } from "litesvm";
import { address, lamports, getTransactionDecoder } from "@solana/kit";
import { PublicKey, Transaction } from "@solana/web3.js";
import { fileURLToPath } from "node:url";
import { encode58 } from "../src/vault.js";

export function svmConnection(program: PublicKey, artifact = "zer0_vault.so") {
  const svm = new LiteSVM();
  svm.addProgramFromFile(
    address(program.toBase58()),
    artifact === "zer0_quantum_vault.so" && process.env.ZER0_QUANTUM_TEST_ELF
      ? process.env.ZER0_QUANTUM_TEST_ELF
      : fileURLToPath(new URL(`../../target/deploy/${artifact}`, import.meta.url)),
  );
  const signatures = new Set<string>();
  const knownAccounts = new Set<string>([program.toBase58()]);
  let airdropCount = 0;
  const computeUnits: bigint[] = [];
  function account(key: PublicKey) {
    const value = svm.getAccount(address(key.toBase58()));
    if (!value.exists) return null;
    return {
      data: Buffer.from(value.data),
      owner: new PublicKey(value.programAddress),
      lamports: Number(value.lamports),
      executable: value.executable,
      rentEpoch: 0,
    };
  }
  return {
    svm,
    computeUnits,
    expireBlockhash() {
      svm.expireBlockhash();
    },
    async getGenesisHash() {
      return "isolated-litesvm";
    },
    async requestAirdrop(key: PublicKey, value: number) {
      const result = svm.airdrop(
        address(key.toBase58()),
        lamports(BigInt(value)),
      );
      if (result instanceof FailedTransactionMetadata)
        throw new Error(String(result.err()));
      const id = `airdrop:${airdropCount++}`;
      signatures.add(id);
      return id;
    },
    async getSignatureStatuses(ids: string[]) {
      return {
        value: ids.map((id) =>
          signatures.has(id)
            ? { err: null, confirmationStatus: "finalized" }
            : null,
        ),
      };
    },
    async getAccountInfo(key: PublicKey) {
      return account(key);
    },
    async getAccountInfoAndContext(key: PublicKey) {
      return {
        context: { slot: Number(svm.getClock().slot) },
        value: account(key),
      };
    },
    async getProgramAccounts(
      owner: PublicKey,
      options?: {
        filters?: (
          | { dataSize: number }
          | { memcmp: { offset: number; bytes: string } }
        )[];
      },
    ) {
      return [...knownAccounts].flatMap((value) => {
        const pubkey = new PublicKey(value),
          a = account(pubkey);
        if (!a || !a.owner.equals(owner)) return [];
        for (const filter of options?.filters ?? []) {
          if ("dataSize" in filter && a.data.length !== filter.dataSize)
            return [];
          if ("memcmp" in filter) {
            const expected =
              filter.memcmp.bytes === "1"
                ? Buffer.from([0])
                : new PublicKey(filter.memcmp.bytes).toBuffer();
            if (
              !a.data
                .subarray(
                  filter.memcmp.offset,
                  filter.memcmp.offset + expected.length,
                )
                .equals(expected)
            )
              return [];
          }
        }
        return [{ pubkey, account: a }];
      });
    },
    async getMultipleAccountsInfo(keys: PublicKey[]) {
      return keys.map(account);
    },
    async getMultipleAccountsInfoAndContext(keys: PublicKey[]) {
      // The synchronous reads all come from this same simulator bank.
      return {
        context: { slot: Number(svm.getClock().slot) },
        value: keys.map(account),
      };
    },
    async getMinimumBalanceForRentExemption(size: number) {
      return Number(svm.minimumBalanceForRentExemption(BigInt(size)));
    },
    async getLatestBlockhash() {
      return {
        blockhash: svm.latestBlockhash(),
        lastValidBlockHeight: 1000000,
      };
    },
    async getBlockHeight() {
      return 1;
    },
    async sendRawTransaction(raw: Buffer) {
      for (const key of Transaction.from(raw).compileMessage().accountKeys)
        knownAccounts.add(key.toBase58());
      const transaction = getTransactionDecoder().decode(raw);
      const result = svm.sendTransaction(transaction);
      if (result instanceof FailedTransactionMetadata)
        throw new Error(
          `${String(result.err())}\n${result.meta().logs().join("\n")}`,
        );
      computeUnits.push(result.computeUnitsConsumed());
      const signature = encode58(Transaction.from(raw).signature!);
      signatures.add(signature);
      return signature;
    },
    async getTokenAccountBalance(key: PublicKey) {
      const value = account(key);
      if (!value) throw new Error("Token account absent");
      return { value: { amount: value.data.readBigUInt64LE(64).toString() } };
    },
  };
}
