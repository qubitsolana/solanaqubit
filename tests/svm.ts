import { LiteSVM, FailedTransactionMetadata } from "litesvm";
import { address, lamports, getTransactionDecoder } from "@solana/kit";
import { PublicKey, Transaction, type VersionedTransactionResponse } from "@solana/web3.js";
import { fileURLToPath } from "node:url";
import { encode58, TOKEN_PROGRAM } from "../src/vault.js";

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
  let captureNext = false;
  let captured: VersionedTransactionResponse | null = null;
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
  function balances(keys: PublicKey[]) {
    const accounts = keys.map(account);
    const lamports = accounts.map((value) => value?.lamports ?? 0);
    const tokens = accounts.flatMap((value, accountIndex) => {
      if (!value?.owner.equals(TOKEN_PROGRAM) || value.data.length !== 165 || value.data[108] !== 1)
        return [];
      const mint = new PublicKey(value.data.subarray(0, 32));
      const mintAccount = account(mint);
      if (!mintAccount?.owner.equals(TOKEN_PROGRAM) || mintAccount.data.length !== 82) return [];
      return [{
        accountIndex, mint: mint.toBase58(),
        owner: new PublicKey(value.data.subarray(32, 64)).toBase58(),
        programId: TOKEN_PROGRAM.toBase58(),
        uiTokenAmount: {
          amount: value.data.readBigUInt64LE(64).toString(), decimals: mintAccount.data[44]!,
          uiAmount: null,
        },
      }];
    });
    return { lamports, tokens };
  }
  return {
    svm,
    computeUnits,
    captureNextTransaction() { captureNext = true; },
    async getTransaction(signature: string) {
      return captured?.transaction.signatures[0] === signature ? captured : null;
    },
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
      const legacy = Transaction.from(raw);
      const message = legacy.compileMessage();
      for (const key of message.accountKeys)
        knownAccounts.add(key.toBase58());
      const before = captureNext ? balances(message.accountKeys) : null;
      const slot = Number(svm.getClock().slot);
      captureNext = false;
      const transaction = getTransactionDecoder().decode(raw);
      const result = svm.sendTransaction(transaction);
      if (result instanceof FailedTransactionMetadata)
        throw new Error(
          `${String(result.err())}\n${result.meta().logs().join("\n")}`,
        );
      computeUnits.push(result.computeUnitsConsumed());
      const signature = encode58(legacy.signature!);
      signatures.add(signature);
      if (before) {
        const after = balances(message.accountKeys);
        const innerInstructions = result.innerInstructions().map((entries, index) => ({
          index,
          instructions: entries.map((entry) => {
            const instruction = entry.instruction();
            return {
              programIdIndex: instruction.programIdIndex(),
              accounts: Array.from(instruction.accounts()),
              data: encode58(instruction.data()),
              stackHeight: entry.stackHeight(),
            };
          }),
        }));
        captured = {
          slot, version: "legacy", transaction: {
            message, signatures: legacy.signatures.map(({ signature }) => encode58(signature!)),
          },
          meta: {
            err: null, fee: before.lamports.reduce((total, value) => total + value, 0) -
              after.lamports.reduce((total, value) => total + value, 0),
            preBalances: before.lamports, postBalances: after.lamports,
            preTokenBalances: before.tokens, postTokenBalances: after.tokens, innerInstructions,
          },
        };
      }
      return signature;
    },
    async getTokenAccountBalance(key: PublicKey) {
      const value = account(key);
      if (!value) throw new Error("Token account absent");
      return { value: { amount: value.data.readBigUInt64LE(64).toString() } };
    },
  };
}
