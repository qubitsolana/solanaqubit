import { LiteSVM, FailedTransactionMetadata } from "litesvm";
import { address, lamports, getTransactionDecoder } from "@solana/kit";
import { PublicKey, Transaction } from "@solana/web3.js";
import { fileURLToPath } from "node:url";
import { encode58 } from "../src/vault.js";

export function svmConnection(program: PublicKey) {
  const svm = new LiteSVM();
  svm.addProgramFromFile(
    address(program.toBase58()),
    fileURLToPath(
      new URL("../../target/deploy/zer0_vault.so", import.meta.url),
    ),
  );
  const signatures = new Set<string>();
  let airdropCount = 0;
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
    async getMultipleAccountsInfo(keys: PublicKey[]) {
      return keys.map(account);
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
      const transaction = getTransactionDecoder().decode(raw);
      const result = svm.sendTransaction(transaction);
      if (result instanceof FailedTransactionMetadata)
        throw new Error(
          `${String(result.err())}\n${result.meta().logs().join("\n")}`,
        );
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
