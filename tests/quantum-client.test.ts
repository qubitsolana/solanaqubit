import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { ed25519 } from "@noble/curves/ed25519";
import { Keypair, PublicKey, Transaction } from "@solana/web3.js";
import {
  RecoveryKey,
  keyFingerprint,
  verifyQuantum,
} from "../src/quantum/crypto.js";
import {
  QuantumClient,
  type QuantumConfig,
  type QuantumTransport,
} from "../src/quantum/client.js";
import {
  RECOVER,
  SOL_ASSET,
  WITHDRAW,
  destinationRecoveryMessage,
  quantumMessage,
  commandJson,
  toBase64,
} from "../src/quantum/messages.js";
import { QuantumVault } from "../src/quantum/vault.js";
import type { Connection } from "@solana/web3.js";

const keyAddress = () => Keypair.generate().publicKey.toBase58();
function settings(): QuantumConfig {
  return {
    protocolVersion: 1,
    signatureSuite: "ml-dsa-44",
    algorithm: "ML-DSA-44",
    programId: keyAddress(),
    configId: keyAddress(),
    domain: toBase64(randomBytes(32)),
    network: "localnet",
    assets: [{ mint: SOL_ASSET, symbol: "SOL", decimals: 9 }],
  };
}

test("recovery key is independent, survives backup import, rejects corruption and stops signing after lock", () => {
  const key = RecoveryKey.generate(),
    exported = key.export(),
    restored = RecoveryKey.import(exported),
    message = randomBytes(100);
  assert.equal(key.locked, false);
  assert.deepEqual(key.publicKey, restored.publicKey);
  assert(verifyQuantum(key.publicKey, message, restored.sign(message)));
  assert(
    !verifyQuantum(key.publicKey, randomBytes(100), restored.sign(message)),
  );
  assert(!JSON.stringify(key).includes(exported));
  assert.throws(() => RecoveryKey.import(exported + "x"));
  assert.throws(() =>
    RecoveryKey.import(
      exported.replace(/.$/, exported.endsWith("0") ? "1" : "0"),
    ),
  );
  const copied = key.publicKey;
  copied.fill(0);
  assert(verifyQuantum(key.publicKey, message, key.sign(message)));
  key.destroy();
  restored.destroy();
  assert.equal(key.locked, true);
  assert.deepEqual(key.publicKey, restored.publicKey);
  assert.throws(() => key.sign(message), /locked/);
});

test("recovery client rejects a substituted destination or new public-key fingerprint before signing", async () => {
  for (const substitution of ["destination", "fingerprint"]) {
    const config = settings(),
      oldKey = RecoveryKey.generate(),
      next = RecoveryKey.generate(),
      policy = keyAddress(),
      newWallet = keyAddress(),
      record = keyAddress();
    let signatures = 0;
    const actual = oldKey.sign.bind(oldKey);
    oldKey.sign = (m) => {
      signatures++;
      return actual(m);
    };
    const command = {
      kind: RECOVER,
      policy,
      epoch: "7",
      nonce: randomBytes(32),
      asset: SOL_ASSET,
      amount: "0",
      destination: substitution === "destination" ? keyAddress() : newWallet,
      nextKey: record,
      nextKeyHash:
        substitution === "fingerprint"
          ? randomBytes(32)
          : keyFingerprint(next.publicKey),
      expiresAt: String(Math.floor(Date.now() / 1000) + 300),
    };
    const transport: QuantumTransport = async <T>() =>
      ({
        id: "12345678-1234-1234-1234-123456789abc",
        policy,
        keyRecord: record,
        publicKey: toBase64(next.publicKey),
        keyFingerprint: toBase64(keyFingerprint(next.publicKey)),
        command: commandJson(command),
        message: toBase64(
          quantumMessage(
            config.programId,
            config.configId,
            Buffer.from(config.domain, "base64"),
            command,
          ),
        ),
        expiresAt: command.expiresAt,
      }) as T;
    const client = new QuantumClient(config, transport);
    await assert.rejects(
      client.recover(oldKey, policy, newWallet, next),
      /changed/,
    );
    assert.equal(signatures, 0);
    oldKey.destroy();
    next.destroy();
  }
});

test("recovery requires an open replacement key through approval", async (t) => {
  for (const scenario of [
    "locked before review",
    "locked during review",
    "open current key",
    "different wallet verified",
    "different wallet verification missing",
  ]) {
    await t.test(scenario, async (t) => {
      const requireNewWallet = scenario.startsWith("different wallet");
      const config = settings(),
        key = RecoveryKey.generate(),
        next = scenario === "open current key" ? key : RecoveryKey.generate(),
        policy = keyAddress(),
        newWallet = keyAddress(),
        record = keyAddress();
      t.after(() => {
        key.destroy();
        next.destroy();
      });
      const fingerprint = keyFingerprint(next.publicKey);
      const command = {
        kind: RECOVER,
        policy,
        epoch: "7",
        nonce: randomBytes(32),
        asset: SOL_ASSET,
        amount: "0",
        destination: newWallet,
        nextKey: record,
        nextKeyHash: fingerprint,
        expiresAt: String(Math.floor(Date.now() / 1000) + 300),
      };
      const message = quantumMessage(
        config.programId,
        config.configId,
        Buffer.from(config.domain, "base64"),
        command,
      );
      const requests: string[] = [];
      let signatures = 0;
      const sign = key.sign.bind(key);
      key.sign = (bytes) => {
        signatures++;
        return sign(bytes);
      };
      const result = { policy, wallet: newWallet, epoch: "8" };
      const transport: QuantumTransport = async <T>(path: string, body?: unknown) => {
        requests.push(path);
        if (path === "/v3/recovery/prepare") {
          assert.equal((body as { requireNewWallet?: boolean }).requireNewWallet, requireNewWallet ? true : undefined);
          await Promise.resolve();
          if (scenario === "locked during review") next.destroy();
          return {
            id: "12345678-1234-1234-1234-123456789abc",
            policy,
            keyRecord: record,
            publicKey: toBase64(next.publicKey),
            keyFingerprint: toBase64(fingerprint),
            command: commandJson(command),
            message: toBase64(message),
            expiresAt: command.expiresAt,
            ...(scenario === "different wallet verified" ? { newWalletVerified: true } : {}),
          } as T;
        }
        assert.equal(path, "/v3/recovery/complete");
        return result as T;
      };
      const client = new QuantumClient(config, transport);

      if (scenario === "open current key" || scenario === "different wallet verified") {
        assert.deepEqual(
          await client.recover(key, policy, newWallet, next, { requireNewWallet }),
          result,
        );
        assert.deepEqual(requests, [
          "/v3/recovery/prepare",
          "/v3/recovery/complete",
        ]);
        assert.equal(signatures, 1);
      } else if (requireNewWallet) {
        await assert.rejects(client.recover(key, policy, newWallet, next, { requireNewWallet }), /could not verify a different/);
        assert.deepEqual(requests, ["/v3/recovery/prepare"]);
        assert.equal(signatures, 0);
      } else {
        if (scenario === "locked before review") next.destroy();
        await assert.rejects(
          client.recover(key, policy, newWallet, next),
          /replacement recovery key is locked/,
        );
        assert.deepEqual(
          requests,
          scenario === "locked before review" ? [] : ["/v3/recovery/prepare"],
        );
        assert.equal(signatures, 0);
      }
    });
  }
});

test("opt-in recovery gets the replacement wallet signature before authorizing the move", async (t) => {
  for (const scenario of [
    "confirmed", "missing requirement", "wallet changed", "wrong signer", "wrong message", "adapter mutates message",
  ] as const) {
    await t.test(scenario, async (subtest) => {
      const config = settings();
      const key = RecoveryKey.generate();
      const next = RecoveryKey.generate();
      subtest.after(() => {
        key.destroy();
        next.destroy();
      });
      const policy = keyAddress();
      const replacementSeed = Buffer.alloc(32, 74);
      const newWallet = Keypair.fromSeed(replacementSeed).publicKey.toBase58();
      const planId = "12345678-1234-1234-1234-123456789abc";
      const fingerprint = keyFingerprint(next.publicKey);
      const command = {
        kind: RECOVER,
        policy,
        epoch: "7",
        nonce: randomBytes(32),
        asset: SOL_ASSET,
        amount: "0",
        destination: newWallet,
        nextKey: keyAddress(),
        nextKeyHash: fingerprint,
        expiresAt: String(Math.floor(Date.now() / 1000) + 300),
      };
      const message = quantumMessage(config.programId, config.configId, Buffer.from(config.domain, "base64"), command);
      const walletMessage = destinationRecoveryMessage(planId, message, newWallet);
      const walletSignature = ed25519.sign(walletMessage, replacementSeed);
      const events: string[] = [];
      const sign = key.sign.bind(key);
      key.sign = (data) => {
        events.push("recovery key");
        return sign(data);
      };
      let connected = newWallet;
      const destinationSigner = {
        address: () => connected,
        signMessage: async (data: Uint8Array) => {
          events.push("wallet");
          assert.deepEqual(data, walletMessage);
          if (scenario === "wallet changed") connected = keyAddress();
          if (scenario === "wrong signer") return ed25519.sign(data, Buffer.alloc(32, 75));
          if (scenario === "wrong message") return ed25519.sign(Uint8Array.of(...data, 0), replacementSeed);
          if (scenario === "adapter mutates message") {
            const last = data.length - 1;
            data[last] = data[last]! ^ 1;
            return ed25519.sign(data, replacementSeed);
          }
          return walletSignature;
        },
      };
      const result = { policy, wallet: newWallet, epoch: "8" };
      const transport: QuantumTransport = async <T>(path: string, body?: unknown) => {
        if (path === "/v3/recovery/prepare") {
          events.push("prepare");
          assert.equal((body as { requireDestinationProof: boolean }).requireDestinationProof, true);
          return {
            id: planId,
            policy,
            keyRecord: command.nextKey,
            publicKey: toBase64(next.publicKey),
            keyFingerprint: toBase64(fingerprint),
            command: commandJson(command),
            message: toBase64(message),
            expiresAt: command.expiresAt,
            newWalletVerified: true,
            destinationProofRequired: scenario !== "missing requirement",
          } as T;
        }
        assert.equal(path, "/v3/recovery/complete");
        events.push("complete");
        assert.equal((body as { destinationSignature: string }).destinationSignature, toBase64(walletSignature));
        return result as T;
      };
      const client = new QuantumClient(config, transport);
      const recover = () => client.recover(key, policy, newWallet, next, { destinationSigner });

      if (scenario === "confirmed") {
        assert.deepEqual(await recover(), result);
        assert.deepEqual(events, ["prepare", "wallet", "recovery key", "complete"]);
      } else if (scenario === "missing requirement") {
        await assert.rejects(recover(), /require confirmation/);
        assert.deepEqual(events, ["prepare"]);
      } else if (scenario === "wallet changed") {
        await assert.rejects(recover(), /replacement wallet changed/);
        assert.deepEqual(events, ["prepare", "wallet"]);
      } else {
        await assert.rejects(recover(), /replacement wallet signature could not be verified/i);
        assert.deepEqual(events, ["prepare", "wallet"]);
      }
    });
  }
});

test("an altered quantum login challenge never receives a recovery-key signature", async () => {
  const config = settings(),
    key = RecoveryKey.generate(),
    policy = keyAddress();
  let signatures = 0;
  key.sign = () => {
    signatures++;
    return new Uint8Array(2420);
  };
  const expiresAt = new Date(Date.now() + 300000).toISOString();
  const transport: QuantumTransport = async <T>() =>
    ({
      id: "12345678-1234-1234-1234-123456789abc",
      policy,
      epoch: "1",
      expiresAt,
      message: toBase64(new TextEncoder().encode("Sign a withdrawal instead")),
    }) as T;
  await assert.rejects(
    new QuantumClient(config, transport).signIn(key, policy),
    /does not match/,
  );
  assert.equal(signatures, 0);
  key.destroy();
});

test("the quantum client uses the deployment selected at construction", async () => {
  const config = settings();
  const original = {
    programId: config.programId,
    configId: config.configId,
    domain: config.domain,
  };
  const replacement = {
    programId: keyAddress(),
    configId: keyAddress(),
    domain: toBase64(randomBytes(32)),
  };
  const key = RecoveryKey.generate();
  const policy = keyAddress();
  const wallet = keyAddress();
  const epoch = "1";
  const id = "12345678-1234-1234-1234-123456789abc";
  const expiresAt = new Date(Date.now() + 300000).toISOString();
  let signatures = 0;
  let binding = replacement;
  key.sign = () => {
    signatures++;
    return new Uint8Array(2420);
  };
  const transport: QuantumTransport = async <T>(path: string) => {
    if (path === "/v3/auth/challenge") {
      await Promise.resolve();
      Object.assign(config, replacement);
      const message = new TextEncoder().encode(
        JSON.stringify({
          purpose: "zer0-quantum-session-v1",
          ...binding,
          policy,
          epoch,
          id,
          expiresAt,
        }),
      );
      return { id, epoch, expiresAt, message: toBase64(message) } as T;
    }
    assert.equal(path, "/v3/auth/verify");
    return { policy, wallet, epoch } as T;
  };

  try {
    const client = new QuantumClient(config, transport);
    await assert.rejects(client.signIn(key, policy), /does not match/);
    assert.equal(signatures, 0);

    binding = original;
    assert.deepEqual(await client.signIn(key, policy), {
      policy,
      wallet,
      epoch,
    });
    assert.equal(signatures, 1);
  } finally {
    key.destroy();
  }
});

test("protected sends reject regular wallets before requesting or signing, and public payout stays explicit", async (t) => {
  const config = settings();
  const key = RecoveryKey.generate();
  t.after(() => key.destroy());
  const policyFor = (label: string) => PublicKey.findProgramAddressSync(
    [Buffer.from(label)], new PublicKey(config.programId),
  )[0].toBase58();
  const account = { policy: policyFor("sender"), wallet: keyAddress(), epoch: "1", balances: [], operations: [] };
  const protectedRecipient = policyFor("recipient");
  const publicRecipient = keyAddress();
  const amountAtoms = "42";
  const requests: { path: string; body: unknown }[] = [];
  const messages = new Map<string, Uint8Array>();
  const result = { operation: { id: "fixture:payment" } };
  let signatures = 0;
  const sign = key.sign.bind(key);
  key.sign = (message) => {
    signatures++;
    return sign(message);
  };
  const transport: QuantumTransport = async <T>(path: string, body?: unknown) => {
    requests.push({ path, body });
    if (path === "/v3/account") return account as T;
    if (path === "/v3/intents") {
      const { action, recipient, asset, amountAtoms } = body as {
        action: "send" | "withdraw"; recipient: string; asset: string; amountAtoms: string;
      };
      if (action === "withdraw") {
        assert.equal(recipient, publicRecipient);
        const id = "12345678-1234-1234-1234-123456789abc";
        const command = {
          kind: WITHDRAW, policy: account.policy, epoch: account.epoch, nonce: randomBytes(32),
          asset, amount: amountAtoms, destination: recipient, nextKey: SOL_ASSET, nextKeyHash: new Uint8Array(32),
          expiresAt: String(Math.floor(Date.now() / 1000) + 300),
        };
        const message = quantumMessage(config.programId, config.configId, Buffer.from(config.domain, "base64"), command);
        messages.set(id, message);
        return { id, command: commandJson(command), message: toBase64(message), expiresAt: command.expiresAt } as T;
      }
      assert.equal(action, "send");
      assert.equal(recipient, protectedRecipient);
      const id = "12345678-1234-1234-1234-123456789abd";
      const expiresAt = new Date(Date.now() + 300_000).toISOString();
      const message = new TextEncoder().encode(JSON.stringify({
        purpose: "zer0-quantum-send-v1", programId: config.programId, configId: config.configId,
        domain: config.domain, policy: account.policy, epoch: account.epoch, id, recipient, asset, amountAtoms, expiresAt,
      }));
      messages.set(id, message);
      return { id, message: toBase64(message), expiresAt } as T;
    }
    assert.equal(path, "/v3/intents/execute");
    const execution = body as { id: string; signature: string };
    const message = messages.get(execution.id);
    assert.ok(message);
    assert.ok(verifyQuantum(key.publicKey, message, Buffer.from(execution.signature, "base64")));
    return result as T;
  };
  const client = new QuantumClient(config, transport);
  await client.account();
  requests.length = 0;

  await assert.rejects(client.payment(key, "send", publicRecipient, SOL_ASSET, amountAtoms), {
    message: "Use a Qubit protected account address for this send. For a regular Solana wallet, choose Payout to Solana.",
  });
  await assert.rejects(client.payment(key, "withdraw", protectedRecipient, SOL_ASSET, amountAtoms), /regular Solana wallet/);
  assert.deepEqual(requests, []);
  assert.equal(signatures, 0);

  assert.deepEqual(await client.payment(key, "send", protectedRecipient, SOL_ASSET, amountAtoms), result);
  assert.deepEqual(await client.payment(key, "withdraw", publicRecipient, SOL_ASSET, amountAtoms), result);
  assert.deepEqual(requests.filter(({ path }) => path === "/v3/intents").map(({ body }) => body), [
    { action: "send", recipient: protectedRecipient, asset: SOL_ASSET, amountAtoms },
    { action: "withdraw", recipient: publicRecipient, asset: SOL_ASSET, amountAtoms },
  ]);
  assert.equal(signatures, 2);
});

test("a wallet cannot mutate the reviewed quantum deposit in place", async () => {
  const config = settings(),
    key = RecoveryKey.generate(),
    policy = keyAddress(),
    wallet = Keypair.generate(),
    id = "12345678-1234-1234-1234-123456789abc";
  const expiresAt = new Date(Date.now() + 300000).toISOString();
  let submitted = false;
  const vault = new QuantumVault(
    {} as Connection,
    config.programId,
    config.configId,
    wallet.publicKey.toBase58(),
    async () => "",
  );
  const nonce = randomBytes(32),
    ix = vault.depositInstruction(
      policy,
      SOL_ASSET,
      "10",
      nonce,
      wallet.publicKey,
    );
  const tx = new Transaction({
    feePayer: wallet.publicKey,
    recentBlockhash: keyAddress(),
  }).add(ix);
  const transport: QuantumTransport = async <T>(path: string) => {
    if (path === "/v3/auth/challenge")
      return {
        id,
        epoch: "1",
        expiresAt,
        message: toBase64(
          new TextEncoder().encode(
            JSON.stringify({
              purpose: "zer0-quantum-session-v1",
              programId: config.programId,
              configId: config.configId,
              domain: config.domain,
              policy,
              epoch: "1",
              id,
              expiresAt,
            }),
          ),
        ),
      } as T;
    if (path === "/v3/auth/verify")
      return { policy, wallet: wallet.publicKey.toBase58(), epoch: "1" } as T;
    if (path === "/v3/deposits/build")
      return {
        transaction: tx
          .serialize({ requireAllSignatures: false, verifySignatures: false })
          .toString("base64"),
        receipt: vault.receiptAddress(nonce, "in", wallet.publicKey).toBase58(),
      } as T;
    submitted = true;
    throw new Error("Unexpected submission");
  };
  const client = new QuantumClient(config, transport);
  await client.signIn(key, policy);
  await assert.rejects(
    client.deposit(SOL_ASSET, "10", {
      address: () => wallet.publicKey.toBase58(),
      async signTransaction(transaction) {
        transaction.instructions[0]!.data[40] = 11;
        transaction.sign(wallet);
        return transaction;
      },
    }),
    /changed/,
  );
  assert.equal(submitted, false);
  key.destroy();
});
