import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair } from "@solana/web3.js";
import {
  PaymentClient,
  type ClientDeployment,
  type Transport,
} from "../src/client.js";

test("client refuses a changed payment before prompting the wallet", async () => {
  const owner = Keypair.generate().publicKey.toBase58(),
    recipient = Keypair.generate().publicKey.toBase58();
  const d: ClientDeployment = {
    domain: "qubit.example",
    network: "localnet",
    mint: Keypair.generate().publicKey.toBase58(),
    programId: Keypair.generate().publicKey.toBase58(),
    configId: Keypair.generate().publicKey.toBase58(),
    withdrawFeeAtoms: "0",
  };
  let prompts = 0;
  const expiresAt = new Date(Date.now() + 100000).toISOString();
  const api: Transport = async <T>() =>
    ({
      id: "original",
      expiresAt,
      message:
        "Solana zer0 payment authorization\nDomain: qubit.example\n" +
        JSON.stringify({
          version: 1,
          network: "localnet",
          action: "send",
          owner,
          recipient,
          mint: d.mint,
          amountAtoms: "999",
          feeAtoms: "0",
          id: "original",
          expiresAt,
        }),
    }) as T;
  const client = new PaymentClient(d, api, {
    address: () => owner,
    async signMessage() {
      prompts++;
      return new Uint8Array(64);
    },
    async signTransaction(t) {
      return t;
    },
  });
  await assert.rejects(
    client.payment("send", recipient, "10"),
    /differs from the review/,
  );
  assert.equal(prompts, 0);
});
test("client signs only the exact review and checks wallet changes after approval", async () => {
  const owner = Keypair.generate().publicKey.toBase58(),
    recipient = Keypair.generate().publicKey.toBase58();
  let connected = owner;
  const d: ClientDeployment = {
    domain: "qubit.example",
    network: "localnet",
    mint: Keypair.generate().publicKey.toBase58(),
    programId: Keypair.generate().publicKey.toBase58(),
    configId: Keypair.generate().publicKey.toBase58(),
    withdrawFeeAtoms: "0",
  };
  let submissions = 0;
  const expiresAt = new Date(Date.now() + 100000).toISOString();
  const api: Transport = async <T>(path: string) => {
    if (path.endsWith("execute")) {
      submissions++;
      return {} as T;
    }
    return {
      id: "original",
      expiresAt,
      message:
        "Solana zer0 payment authorization\nDomain: qubit.example\n" +
        JSON.stringify({
          version: 1,
          network: "localnet",
          action: "send",
          owner,
          recipient,
          mint: d.mint,
          amountAtoms: "10",
          feeAtoms: "0",
          id: "original",
          expiresAt,
        }),
    } as T;
  };
  const client = new PaymentClient(d, api, {
    address: () => connected,
    async signMessage() {
      connected = recipient;
      return new Uint8Array(64);
    },
    async signTransaction(t) {
      return t;
    },
  });
  await assert.rejects(
    client.payment("send", recipient, "10"),
    /Wallet changed/,
  );
  assert.equal(submissions, 0);
});

test("a wallet cannot mutate a reviewed deposit in place", async () => {
  const { Connection, Transaction } = await import("@solana/web3.js");
  const { VaultClient } = await import("../src/vault.js");
  const key = Keypair.generate(),
    mint = Keypair.generate().publicKey.toBase58(),
    program = Keypair.generate().publicKey.toBase58(),
    config = Keypair.generate().publicKey.toBase58();
  const vault = new VaultClient(
      new Connection("http://127.0.0.1:18991"),
      program,
      config,
    ),
    nonce = new Uint8Array(32);
  const tx = new Transaction({
    feePayer: key.publicKey,
    recentBlockhash: Keypair.generate().publicKey.toBase58(),
  }).add(
    vault.depositInstruction(
      key.publicKey.toBase58(),
      mint,
      "10",
      Buffer.from(nonce),
    ),
  );
  let submissions = 0;
  const api: Transport = async <T>(path: string) => {
    if (path.endsWith("submit")) submissions++;
    return {
      transaction: tx
        .serialize({ requireAllSignatures: false, verifySignatures: false })
        .toString("base64"),
      receipt: vault
        .depositAddress(key.publicKey.toBase58(), Buffer.from(nonce))
        .toBase58(),
      lastValidBlockHeight: 100,
    } as T;
  };
  const client = new PaymentClient(
    {
      domain: "test.invalid",
      network: "localnet",
      mint,
      programId: program,
      configId: config,
      withdrawFeeAtoms: "0",
    },
    api,
    {
      address: () => key.publicKey.toBase58(),
      async signMessage() {
        return new Uint8Array(64);
      },
      async signTransaction(value) {
        value.instructions[0]!.data.writeBigUInt64LE(11n, 40);
        value.sign(key);
        return value;
      },
    },
  );
  await assert.rejects(client.deposit("10"), /different or unsigned/);
  assert.equal(submissions, 0);
});
