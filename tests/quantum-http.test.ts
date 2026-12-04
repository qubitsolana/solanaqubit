import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { Keypair, PublicKey, SystemProgram, Transaction, type AccountInfo, type Connection, type SignatureStatus } from "@solana/web3.js";
import { getBase58Decoder } from "@solana/kit";
import type { Operation } from "../src/domain.js";
import { RecoveryKey } from "../src/quantum/crypto.js";
import { SOL_ASSET, destinationRecoveryMessage, parseCommand } from "../src/quantum/messages.js";
import { createQuantumApplication } from "../src/quantum/server.js";
import { loadCommand, type QuantumAsset } from "../src/quantum/service.js";
import { QuantumVault } from "../src/quantum/vault.js";
import { QuantumWorker } from "../src/quantum/worker.js";
import { tokenAddress, TOKEN_PROGRAM } from "../src/vault.js";
import { serviceFixture } from "./quantum-service-support.js";
import { signed } from "./support.js";

async function quantumHttpFixture(t: TestContext, assets?: QuantumAsset[], versions?: readonly number[]) {
  const f = await serviceFixture(versions, assets);
  t.after(() => f.close());
  const server = createQuantumApplication(f.service, "http://localhost:3000");
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const request = async (
    path: string,
    data?: unknown,
    token?: string,
    origin = "http://localhost:3000",
  ) => {
    const response = await fetch(base + path, {
      method: data === undefined ? "GET" : "POST",
      headers: {
        Origin: origin,
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      ...(data === undefined ? {} : { body: JSON.stringify(data) }),
    });
    return { status: response.status, body: (await response.json()) as any };
  };
  return { f, request, server };
}

function classicReceivingAccount(owner: PublicKey, mint: PublicKey): AccountInfo<Buffer> {
  const data = Buffer.alloc(165);
  mint.toBuffer().copy(data);
  owner.toBuffer().copy(data, 32);
  data[108] = 1;
  return { data, executable: false, owner: TOKEN_PROGRAM, lamports: 2_000_000 };
}

test("quantum HTTP accepts only separate-key authorization and isolates account data", async (t) => {
  const { f, request } = await quantumHttpFixture(t);
  const account = await f.enroll();
  t.after(() => account.key.destroy());
  assert.equal((await request("/v3/config")).body.algorithm, "ML-DSA-44");
  assert.equal(
    (
      await request(
        "/v3/config",
        undefined,
        undefined,
        "https://attacker.invalid",
      )
    ).status,
    403,
  );
  assert.equal((await request("/v3/account")).status, 401);
  assert.equal(
    (await request("/v3/account", undefined, "legacy-wallet-token")).status,
    401,
  );
  const challenge = (
    await request("/v3/auth/challenge", { policy: account.policy })
  ).body;
  assert.equal(
    (
      await request("/v3/auth/verify", {
        id: challenge.id,
        signature: Buffer.alloc(64).toString("base64"),
      })
    ).status,
    400,
  );
  const login = await request("/v3/auth/verify", {
    id: challenge.id,
    signature: Buffer.from(
      account.key.sign(Buffer.from(challenge.message, "base64")),
    ).toString("base64"),
  });
  assert.equal(login.status, 200);
  assert.equal(
    (await request("/v3/account", undefined, login.body.token)).body.policy,
    account.policy,
  );
  assert.equal(
    (await request("/v3/auth/logout", {}, login.body.token)).status,
    200,
  );
  assert.equal(
    (await request("/v3/account", undefined, login.body.token)).status,
    401,
  );
});

test("protected deposit status verifies the exact signed attempt without submitting or crediting it", async (t) => {
  const mint = Keypair.generate().publicKey.toBase58();
  const { f, request } = await quantumHttpFixture(t, [{ mint, symbol: "USDC", decimals: 6 }]);
  const account = await f.enroll(), other = await f.enroll(), payer = Keypair.generate();
  t.after(() => { account.key.destroy(); other.key.destroy(); });
  assert.equal((await request("/v3/config")).body.depositStatusVersion, 1);
  const vault = new QuantumVault(
    f.rail.connection, f.rail.program.toBase58(), f.rail.config.toBase58(), f.rail.payer.toBase58(), f.rail.submit,
  );
  t.mock.method(f.rail, "depositInstruction", vault.depositInstruction.bind(vault));
  t.mock.method(f.rail, "receiptAddress", vault.receiptAddress.bind(vault));
  f.rail.connection.getLatestBlockhash = async () => ({
    blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 200,
  });
  const built = await request("/v3/deposits/build", {
    asset: mint, amountAtoms: "5000000", payer: payer.publicKey.toBase58(),
  }, account.token);
  assert.equal(built.status, 200);
  const tx = Transaction.from(Buffer.from(built.body.transaction, "base64"));
  tx.sign(payer);
  const signature = getBase58Decoder().decode(tx.signature!);
  const receipt = built.body.receipt as string;
  const approval = { transaction: tx.serialize().toString("base64"), signature };
  const otherAttempt = new Transaction({ feePayer: payer.publicKey, recentBlockhash: Keypair.generate().publicKey.toBase58() })
    .add(...tx.instructions);
  otherAttempt.sign(payer);
  const otherSignature = getBase58Decoder().decode(otherAttempt.signature!);
  assert.notEqual(otherSignature, signature);
  const otherApproval = { transaction: otherAttempt.serialize().toString("base64"), signature: otherSignature };
  const statusRequest = (token = account.token, review = approval) => request("/v3/deposits/status", review, token);
  const observedSignatures = new Map<string, SignatureStatus>();
  let signatureReads = 0;
  let broadcasts = 0;
  f.rail.connection.getSignatureStatuses = async (signatures, config) => {
    signatureReads++;
    assert.equal(signatures.length, 1);
    assert.ok([signature, otherSignature].includes(signatures[0]!));
    assert.equal(config?.searchTransactionHistory, true);
    return { context: { slot: 44 }, value: [observedSignatures.get(signatures[0]!) ?? null] };
  };
  f.rail.connection.sendRawTransaction = async (wire) => {
    broadcasts++;
    assert.equal(Buffer.from(wire).toString("base64"), approval.transaction);
    return signature;
  };
  const canonical = { policy: account.policy, asset: mint, amount: "5000000", direction: 0,
    wallet: payer.publicKey.toBase58(), nonce: tx.instructions[0]!.data.subarray(8, 40) };
  const receiptReads: (number | undefined)[] = [];
  let appearsAtFailureSlot = false;
  let disconnectSession = false;
  t.mock.method(f.rail, "findReceipt", async (address: string, minContextSlot?: number) => {
    assert.equal(address, receipt);
    receiptReads.push(minContextSlot);
    if (disconnectSession) await f.service.logout(account.token);
    return appearsAtFailureSlot && minContextSlot === 42 ? canonical : f.receipts.get(address) ?? null;
  });

  assert.equal((await request("/v3/deposits/status", approval)).status, 401);
  assert.equal((await statusRequest(other.token)).status, 400);
  assert.equal((await request("/v3/deposits/status", { ...approval, signature: "1".repeat(64) }, account.token)).status, 400);
  assert.equal((await request("/v3/deposits/status", undefined, account.token)).status, 404);
  assert.equal(signatureReads, 0);
  assert.deepEqual(receiptReads, []);
  const initial = await statusRequest();
  assert.equal(initial.status, 200);
  assert.deepEqual(initial.body, { policy: account.policy, payer: canonical.wallet, receipt, signature,
    asset: mint, amountAtoms: "5000000", attemptState: "unresolved", receiptState: "not_observed" });
  assert.equal(broadcasts, 0);

  const liveSubmission = await request("/v3/deposits/submit", approval, account.token);
  assert.deepEqual(liveSubmission.body, { signature, receipt });
  assert.equal(broadcasts, 1);
  observedSignatures.set(signature, { confirmationStatus: "confirmed", slot: 42, confirmations: 1, err: "AccountNotFound" });
  assert.equal((await statusRequest()).body.attemptState, "unresolved");
  observedSignatures.set(signature, { confirmationStatus: "finalized", slot: 45, confirmations: null, err: "AccountNotFound" });
  assert.equal((await statusRequest()).status, 503);
  observedSignatures.set(signature, { confirmationStatus: "finalized", slot: 42, confirmations: null, err: "AccountNotFound" });
  const failed = (await statusRequest()).body;
  assert.equal(failed.attemptState, "finalized_failure");
  assert.equal(failed.receiptState, "not_observed");
  assert.equal(receiptReads.at(-1), 42);
  appearsAtFailureSlot = true;
  const otherAwaiting = (await statusRequest()).body;
  assert.equal(otherAwaiting.attemptState, "finalized_failure");
  assert.equal(otherAwaiting.receiptState, "awaiting_credit");
  appearsAtFailureSlot = false;
  f.receipts.set(receipt, { ...canonical, amount: "5000001" });
  assert.equal((await statusRequest()).status, 503);
  f.receipts.set(receipt, canonical);
  assert.equal((await statusRequest()).body.receiptState, "awaiting_credit");
  assert.equal((await f.service.ledger.balance(account.policy, mint)).privateAtoms, "0");
  const credited = await request("/v3/deposits/observe", { receipt }, account.token);
  assert.equal(credited.status, 200);
  assert.equal((await statusRequest()).body.attemptState, "finalized_failure");
  assert.equal((await statusRequest()).body.receiptState, "credited");
  assert.equal((await statusRequest(account.token, otherApproval)).body.attemptState, "unresolved");
  observedSignatures.set(otherSignature, { confirmationStatus: "finalized", slot: 43, confirmations: null, err: null });
  const confirmedOtherAttempt = (await statusRequest(account.token, otherApproval)).body;
  assert.equal(confirmedOtherAttempt.signature, otherSignature);
  assert.equal(confirmedOtherAttempt.receipt, receipt);
  assert.equal(confirmedOtherAttempt.attemptState, "finalized_success");
  assert.equal(confirmedOtherAttempt.receiptState, "credited");
  assert.equal(receiptReads.at(-1), 43);
  assert.equal((await f.service.ledger.balance(account.policy, mint)).privateAtoms, "5000000");
  assert.equal(broadcasts, 1);
  await f.db.pool.query("UPDATE operations SET owner=$2 WHERE id=$1", [`deposit:${receipt}`, other.policy]);
  assert.equal((await statusRequest()).status, 503);
  await f.db.pool.query("UPDATE operations SET owner=$2 WHERE id=$1", [`deposit:${receipt}`, account.policy]);
  await f.db.pool.query("ALTER TABLE journal DISABLE TRIGGER immutable_journal");
  await f.db.pool.query("DELETE FROM journal WHERE event_id=$1", [`deposit:${receipt}:credit`]);
  assert.equal((await statusRequest()).status, 503);
  await f.db.pool.query("ALTER TABLE journal ENABLE TRIGGER immutable_journal");
  disconnectSession = true;
  assert.equal((await statusRequest()).status, 401);
});

test("protected activity keeps the exact asset and shows mixed transfers only to their authorized accounts", async (t) => {
  const tokenMint = Keypair.generate().publicKey.toBase58();
  const { f, request } = await quantumHttpFixture(t, [
    { mint: SOL_ASSET, symbol: "SOL", decimals: 9 },
    { mint: tokenMint, symbol: "USDC", decimals: 6 },
  ]);
  const payer = await f.enroll();
  const payee = await f.enroll();
  const other = await f.enroll();
  f.rail.connection.getMultipleAccountsInfoAndContext = async () => ({
    context: { slot: 100 },
    value: [null, classicReceivingAccount(new PublicKey(payee.wallet), new PublicKey(tokenMint))],
  });
  t.after(() => {
    for (const account of [payer, payee, other]) account.key.destroy();
  });
  await f.credit(payer.policy, "2000000000");
  async function activity(token: string): Promise<Operation[]> {
    const response = await request("/v3/account", undefined, token);
    assert.equal(response.status, 200);
    return response.body.operations;
  }

  const receipt = Keypair.generate().publicKey.toBase58();
  const depositId = `deposit:${receipt}`;
  await f.db.pool.query(
    `INSERT INTO pending_deposits(receipt,owner,mint,amount,signature)
     VALUES($1,$2,$3,'5000000','synthetic-deposit-signature')`,
    [receipt, payer.policy, tokenMint],
  );
  const pendingActivity = await activity(payer.token);
  const pending = pendingActivity.find(({ id }) => id === depositId);
  assert.equal(pending?.mint, tokenMint);
  assert.equal(pending?.status, "submitted");
  assert.equal(pending?.amountAtoms, "5000000");
  assert.ok(pendingActivity.some(({ mint, amountAtoms, status }) =>
    mint === SOL_ASSET && amountAtoms === "2000000000" && status === "credited"));
  assert.deepEqual(await activity(payee.token), []);

  f.receipts.set(receipt, {
    policy: payer.policy,
    asset: tokenMint,
    direction: 0,
    amount: "5000000",
    wallet: payer.wallet,
    nonce: Buffer.alloc(32, 7),
  });
  const deposit = await request("/v3/deposits/observe", { receipt }, payer.token);
  assert.equal(deposit.status, 200);
  assert.equal(deposit.body.operation.mint, tokenMint);
  const matchingDeposits = (await activity(payer.token)).filter(({ id }) => id === depositId);
  assert.equal(matchingDeposits.length, 1);
  assert.equal(matchingDeposits[0]?.status, "credited");
  assert.equal(matchingDeposits[0]?.mint, tokenMint);

  const send = await f.service.prepareIntent(payer.token, {
    action: "send", recipient: payee.policy, asset: SOL_ASSET, amountAtoms: "1500000000",
  });
  const payout = await f.service.prepareIntent(payer.token, {
    action: "withdraw", recipient: payee.wallet, asset: tokenMint, amountAtoms: "1250000",
  });
  for (const plan of [send, payout]) {
    const execute = await request("/v3/intents/execute", {
      id: plan.id,
      signature: Buffer.from(payer.key.sign(Buffer.from(plan.message, "base64"))).toString("base64"),
    }, payer.token);
    assert.equal(execute.status, 200);
    assert.equal(execute.body.operation.mint, plan.asset);
  }

  const outgoing = await activity(payer.token);
  const outgoingSend = outgoing.find(({ id }) => id === send.id);
  assert.equal(outgoingSend?.mint, SOL_ASSET);
  assert.equal(outgoingSend.recipient, payee.policy);
  const outgoingPayout = outgoing.find(({ id }) => id === payout.id);
  assert.equal(outgoingPayout?.mint, tokenMint);
  assert.equal(outgoingPayout.amountAtoms, "1250000");
  assert.equal(outgoingPayout.status, "pending");
  const incoming = await activity(payee.token);
  assert.deepEqual(incoming, [outgoingSend]);
  assert.equal(incoming[0]?.owner, payer.policy);
  assert.deepEqual(await activity(other.token), []);

  const status = await request("/v3/intents/status", { id: payout.id }, payer.token);
  assert.equal(status.status, 200);
  assert.equal(status.body.operation.mint, tokenMint);
});

test("protected SPL payouts require a live canonical receiving account before review and before reserve", async (t) => {
  const mint = Keypair.generate().publicKey;
  const recipient = Keypair.generate().publicKey;
  const { f, request } = await quantumHttpFixture(t, [
    { mint: SOL_ASSET, symbol: "SOL", decimals: 9 },
    { mint: mint.toBase58(), symbol: "FIXTURE", decimals: 6 },
  ]);
  const payer = await f.enroll();
  t.after(() => payer.key.destroy());
  await f.credit(payer.policy);
  const depositId = "fixture:protected-spl-payout";
  await f.service.ledger.deposit({
    id: depositId, owner: payer.policy, recipient: payer.policy, mint: mint.toBase58(), amount: "1000",
  }, depositId);
  const active = classicReceivingAccount(recipient, mint);
  const frozen = { ...active, data: Buffer.from(active.data) };
  frozen.data[108] = 2;
  let tokenAccount: AccountInfo<Buffer> | null = null;
  let walletAccount: AccountInfo<Buffer> | null = null;
  let available = true;
  let logOutAfterLookup = false;
  let lookups = 0;
  f.rail.connection.getMultipleAccountsInfoAndContext = async (keys, config) => {
    lookups++;
    assert.deepEqual(keys, [recipient, tokenAddress(recipient, mint)]);
    assert.deepEqual(config, { commitment: "finalized" });
    if (!available) throw new Error("Synthetic RPC failure");
    if (logOutAfterLookup) await f.service.logout(payer.token);
    return { context: { slot: 101 }, value: [walletAccount, tokenAccount] };
  };
  const prepared = (asset = mint.toBase58()) => request("/v3/intents", {
    action: "withdraw", recipient: recipient.toBase58(), asset, amountAtoms: "100",
  }, payer.token);
  const approval = (plan: { id: string; message: string }) => ({
    id: plan.id, signature: Buffer.from(payer.key.sign(Buffer.from(plan.message, "base64"))).toString("base64"),
  });
  const execute = (payload: ReturnType<typeof approval>) => request("/v3/intents/execute", payload, payer.token);
  const expectReviewFailure = async (code: string, status = 400) => {
    const reply = await prepared();
    assert.equal(reply.status, status);
    assert.equal(reply.body.code, code);
  };
  await expectReviewFailure("receiving_account_missing");
  tokenAccount = frozen;
  await expectReviewFailure("receiving_account_frozen");
  tokenAccount = classicReceivingAccount(recipient, Keypair.generate().publicKey);
  await expectReviewFailure("invalid_receiving_account");
  tokenAccount = { ...active, owner: SystemProgram.programId };
  await expectReviewFailure("invalid_receiving_account");
  tokenAccount = active;
  walletAccount = { owner: SystemProgram.programId, data: Buffer.alloc(1), executable: false, lamports: 1 };
  await expectReviewFailure("invalid_destination");
  walletAccount = null;
  available = false;
  await expectReviewFailure("receiving_account_unverified", 503);
  assert.equal((await f.db.pool.query("SELECT id FROM quantum_intents")).rowCount, 0);

  available = true;
  const review = await prepared();
  assert.equal(review.status, 200);
  const payout = approval(review.body);
  const priorLookups = lookups;
  const invalid = await execute({ ...payout, signature: Buffer.alloc(2420).toString("base64") });
  assert.equal(invalid.status, 401);
  assert.equal(lookups, priorLookups);
  tokenAccount = null;
  assert.equal((await execute(payout)).body.code, "receiving_account_missing");
  tokenAccount = frozen;
  assert.equal((await execute(payout)).body.code, "receiving_account_frozen");
  const status = await request("/v3/intents/status", { id: payout.id }, payer.token);
  assert.equal(status.body.state, "open");
  assert.equal((await f.db.pool.query("SELECT id FROM payout_jobs")).rowCount, 0);
  assert.equal((await f.db.pool.query("SELECT id FROM quantum_payouts")).rowCount, 0);
  assert.deepEqual(await f.service.ledger.balance(payer.policy, mint.toBase58()), { privateAtoms: "1000", reservedAtoms: "0" });

  tokenAccount = active;
  const queued = await execute(payout);
  assert.equal(queued.status, 200);
  assert.equal(queued.body.operation.status, "pending");
  const afterQueue = lookups;
  tokenAccount = frozen;
  assert.deepEqual(await execute(payout), queued);
  assert.equal(lookups, afterQueue);
  assert.equal((await f.db.pool.query("SELECT id FROM payout_jobs")).rowCount, 1);
  assert.deepEqual(await f.service.ledger.balance(payer.policy, mint.toBase58()), { privateAtoms: "900", reservedAtoms: "100" });

  const sol = await prepared(SOL_ASSET);
  assert.equal(sol.status, 200);
  assert.equal((await execute(approval(sol.body))).status, 200);
  assert.equal(lookups, afterQueue);
  tokenAccount = active;
  const unused = approval((await prepared()).body);
  await f.db.pool.query("UPDATE quantum_intents SET expires_at=now()-interval '1 second' WHERE id=$1", [unused.id]);
  const beforeExpiryRetry = lookups;
  tokenAccount = null;
  assert.equal((await execute(unused)).body.code, "expired_intent");
  assert.equal(lookups, beforeExpiryRetry);

  tokenAccount = active;
  const interrupted = approval((await prepared()).body);
  logOutAfterLookup = true;
  assert.equal((await execute(interrupted)).status, 401);
  assert.equal((await f.db.pool.query("SELECT id FROM operations WHERE id=$1", [interrupted.id])).rowCount, 0);
});

test("legacy protected schema supports SOL and applies SPL preflight without an expiry seal", async (t) => {
  const mint = Keypair.generate().publicKey;
  const { f, request } = await quantumHttpFixture(t, [
    { mint: SOL_ASSET, symbol: "SOL", decimals: 9 },
    { mint: mint.toBase58(), symbol: "FIXTURE", decimals: 6 },
  ], [1, 2, 3]);
  const payer = await f.enroll();
  const recipient = await f.enroll();
  t.after(() => { payer.key.destroy(); recipient.key.destroy(); });
  assert.deepEqual((await f.db.pool.query("SELECT version FROM schema_migrations ORDER BY version")).rows,
    [1, 2, 3].map(version => ({ version })));
  const config = await request("/v3/config");
  assert.equal(config.body.paymentStatusVersion, undefined);
  assert.equal(config.body.paymentHistoryVersion, undefined);
  await f.credit(payer.policy);
  const depositId = "fixture:legacy-spl-payout";
  await f.service.ledger.deposit({
    id: depositId, owner: payer.policy, recipient: payer.policy, mint: mint.toBase58(), amount: "1000",
  }, depositId);

  const owner = new PublicKey(recipient.wallet);
  const active = classicReceivingAccount(owner, mint);
  let tokenAccount: AccountInfo<Buffer> | null = active;
  let lookups = 0;
  f.rail.connection.getMultipleAccountsInfoAndContext = async (keys) => {
    lookups++;
    assert.deepEqual(keys, [owner, tokenAddress(owner, mint)]);
    return { context: { slot: 101 }, value: [null, tokenAccount] };
  };
  const prepare = async (action: "send" | "withdraw", asset: string) => {
    const reply = await request("/v3/intents", {
      action, asset, recipient: action === "send" ? recipient.policy : recipient.wallet, amountAtoms: "100",
    }, payer.token);
    assert.equal(reply.status, 200);
    return {
      id: reply.body.id as string,
      signature: Buffer.from(payer.key.sign(Buffer.from(reply.body.message, "base64"))).toString("base64"),
    };
  };
  const execute = (approval: Awaited<ReturnType<typeof prepare>>) =>
    request("/v3/intents/execute", approval, payer.token);

  const sent = await execute(await prepare("send", SOL_ASSET));
  assert.equal(sent.status, 200);
  assert.equal(sent.body.operation.status, "confirmed");
  const sol = await execute(await prepare("withdraw", SOL_ASSET));
  assert.equal(sol.status, 200);
  assert.equal(sol.body.operation.status, "pending");
  assert.equal(lookups, 0);
  assert.deepEqual(await f.service.ledger.balance(payer.policy, SOL_ASSET), { privateAtoms: "800", reservedAtoms: "100" });

  const plan = await prepare("withdraw", mint.toBase58());
  tokenAccount = null;
  assert.equal((await execute(plan)).body.code, "receiving_account_missing");
  assert.deepEqual(await f.service.ledger.balance(payer.policy, mint.toBase58()), { privateAtoms: "1000", reservedAtoms: "0" });
  tokenAccount = active;
  const queued = await execute(plan);
  assert.equal(queued.status, 200);
  assert.equal(queued.body.operation.status, "pending");
  assert.equal(lookups, 3);
  tokenAccount = null;
  assert.deepEqual(await execute(plan), queued);
  assert.equal(lookups, 3);
  assert.deepEqual(await f.service.ledger.balance(payer.policy, mint.toBase58()), { privateAtoms: "900", reservedAtoms: "100" });

  tokenAccount = active;
  const expired = await prepare("withdraw", mint.toBase58());
  await f.db.pool.query("UPDATE quantum_intents SET expires_at=now()-interval '1 second' WHERE id=$1", [expired.id]);
  assert.equal((await execute(expired)).body.code, "expired_intent");
  assert.equal(lookups, 4);
  assert.equal((await request("/v3/intents/status", { id: expired.id }, payer.token)).status, 404);
  assert.equal((await f.db.pool.query("SELECT id FROM payout_jobs")).rowCount, 2);
});

test("protected send validates recipients before preparing approval and preserves public payout", async (t) => {
  const { f, request } = await quantumHttpFixture(t);
  const sender = await f.enroll();
  const recipient = await f.enroll();
  t.after(() => {
    sender.key.destroy();
    recipient.key.destroy();
  });

  const publicWallet = Keypair.generate().publicKey.toBase58();
  const missing = f.rail.policyAddress(Buffer.alloc(32, 1)).toBase58();
  const foreign = f.rail.policyAddress(Buffer.alloc(32, 2)).toBase58();
  const unavailable = f.rail.policyAddress(Buffer.alloc(32, 3)).toBase58();
  const connection = {
    async getAccountInfoAndContext(address: PublicKey) {
      assert.notEqual(address.toBase58(), publicWallet);
      if (address.toBase58() === unavailable) throw new Error("RPC timed out");
      return {
        context: { slot: 100 },
        value: address.toBase58() === foreign
          ? { owner: f.rail.config, data: Buffer.alloc(145), executable: false, lamports: 1 }
          : null,
      };
    },
  } as Connection;
  const vault = new QuantumVault(
    connection,
    f.rail.program.toBase58(),
    f.rail.config.toBase58(),
    f.rail.payer.toBase58(),
    f.rail.submit,
  );
  const originalLookup = f.rail.policyWithContext.bind(f.rail);
  const lookup = t.mock.method(f.rail, "policyWithContext", (address: string) =>
    address === sender.policy || address === recipient.policy
      ? originalLookup(address)
      : vault.policyWithContext(address),
  );
  const prepare = (action: "send" | "withdraw", address: string) =>
    request("/v3/intents", {
      action, recipient: address, asset: SOL_ASSET, amountAtoms: "1",
    }, sender.token);

  for (const address of [publicWallet, missing, foreign]) {
    const result = await prepare("send", address);
    assert.equal(result.status, 400);
    assert.equal(result.body.code, "protected_recipient_required");
    assert.match(result.body.error, /Payout to Solana/);
  }
  assert.equal(lookup.mock.calls.some((call) => call.arguments[0] === publicWallet), false);

  const outage = await prepare("send", unavailable);
  assert.equal(outage.status, 503);
  assert.equal(outage.body.code, "service_unavailable");
  assert.equal((await f.db.pool.query("SELECT id FROM quantum_intents")).rowCount, 0);

  const protectedSend = await prepare("send", recipient.policy);
  assert.equal(protectedSend.status, 200);
  assert.equal(protectedSend.body.review.recipient, recipient.policy);
  const payout = await prepare("withdraw", publicWallet);
  assert.equal(payout.status, 200);
  assert.equal(payout.body.command.destination, publicWallet);
});

test("exact protected payment replays survive a lost response and intent expiry", async (t) => {
  for (const action of ["send", "withdraw"] as const) {
    await t.test(action, async (subtest) => {
      const { f, request, server } = await quantumHttpFixture(subtest);
      const sender = await f.enroll();
      const recipient = await f.enroll();
      subtest.after(() => {
        sender.key.destroy();
        recipient.key.destroy();
      });
      await f.credit(sender.policy, "1000");

      const payout = action === "withdraw";
      const prepare = async () => {
        const reply = await request("/v3/intents", {
          action, recipient: payout ? recipient.wallet : recipient.policy,
          asset: SOL_ASSET, amountAtoms: "100",
        }, sender.token);
        assert.equal(reply.status, 200);
        const { id, message } = reply.body;
        const signature = Buffer.from(sender.key.sign(Buffer.from(message, "base64"))).toString("base64");
        return { id, signature };
      };
      const execute = (approval: Awaited<ReturnType<typeof prepare>>) =>
        request("/v3/intents/execute", approval, sender.token);
      const expire = (id: string) => f.db.pool.query(
        "UPDATE quantum_intents SET expires_at=now()-interval '1 second' WHERE id=$1", [id],
      );
      const ledgerEffects = async (id: string) => (await f.db.pool.query(
        `SELECT
          (SELECT count(*)::int FROM operations WHERE id=$1) AS operations,
          (SELECT count(*)::int FROM journal WHERE operation_id=$1) AS events,
          (SELECT count(*)::int FROM payout_jobs WHERE id=$1) AS jobs,
          (SELECT count(*)::int FROM quantum_payouts WHERE id=$1) AS proofs`, [id],
      )).rows[0];

      const approval = await prepare();
      let lostStatus: number | undefined;
      server.prependOnceListener("request", (req, res) => {
        assert.equal(req.url, "/v3/intents/execute");
        res.end = () => {
          // The handler commits before attempting to write the response.
          lostStatus = res.statusCode;
          req.socket.destroy();
          return res;
        };
      });
      await assert.rejects(execute(approval), /fetch failed/);
      assert.equal(lostStatus, 200);
      await expire(approval.id);
      const replies = await Promise.all([execute(approval), execute(approval)]);
      for (const reply of replies) {
        assert.equal(reply.status, 200);
        assert.equal(reply.body.operation.id, approval.id);
        assert.equal(reply.body.operation.status, payout ? "pending" : "confirmed");
      }
      assert.deepEqual(replies[0], replies[1]);
      assert.deepEqual(await ledgerEffects(approval.id), {
        operations: 1, events: 1, jobs: Number(payout), proofs: Number(payout),
      });

      const expired = await prepare();
      await expire(expired.id);
      const rejected = await execute(expired);
      assert.equal(rejected.status, 400);
      assert.equal(rejected.body.code, "expired_intent");
      assert.deepEqual(await ledgerEffects(expired.id), { operations: 0, events: 0, jobs: 0, proofs: 0 });
      assert.deepEqual(await f.service.ledger.balance(sender.policy, SOL_ASSET), {
        privateAtoms: "900", reservedAtoms: payout ? "100" : "0",
      });
      assert.deepEqual(await f.service.ledger.balance(recipient.policy, SOL_ASSET), {
        privateAtoms: payout ? "0" : "100", reservedAtoms: "0",
      });

      if (payout) {
        const worker = new QuantumWorker(f.service, {
          publicKey: f.operator.publicKey,
          async sign(message) { return f.operator.sign(message); },
        });
        assert.equal(await worker.tick(), true);
        assert.equal(await worker.tick(), false);
        const settled = await execute(approval);
        assert.equal(settled.status, 200);
        assert.equal(settled.body.operation.id, approval.id);
        assert.equal(settled.body.operation.status, "released");
        assert.deepEqual(await ledgerEffects(approval.id), { operations: 1, events: 2, jobs: 1, proofs: 1 });
        assert.deepEqual(await f.service.ledger.balance(sender.policy, SOL_ASSET), {
          privateAtoms: "900", reservedAtoms: "0",
        });
      }
    });
  }
});

test("quantum HTTP verifies a different linked wallet only when requested", async (t) => {
  const { f, request } = await quantumHttpFixture(t);
  const account = await f.enroll();
  const rotationKey = RecoveryKey.generate();
  const replacementKey = RecoveryKey.generate();
  t.after(() => {
    account.key.destroy();
    rotationKey.destroy();
    replacementKey.destroy();
  });
  const linked = {
    policy: account.policy,
    newWallet: account.wallet,
    publicKey: Buffer.from(rotationKey.publicKey).toString("base64"),
  };
  const planCount = async () =>
    Number((await f.db.pool.query(
      "SELECT count(*) FROM quantum_plans WHERE kind='recover'",
    )).rows[0].count);
  const prepare = (data: unknown) => request("/v3/recovery/prepare", data);
  const complete = (plan: { id: string; message: string }, key: RecoveryKey) =>
    request("/v3/recovery/complete", {
      id: plan.id,
      signature: Buffer.from(key.sign(Buffer.from(plan.message, "base64"))).toString("base64"),
    });
  const rejected = await prepare({ ...linked, requireNewWallet: true });
  assert.equal(rejected.status, 400);
  assert.equal(rejected.body.code, "same_recovery_wallet");
  assert.doesNotMatch(JSON.stringify(rejected.body), new RegExp(account.wallet));
  for (const requireNewWallet of ["true", null, 1]) {
    const invalid = await prepare({ ...linked, requireNewWallet });
    assert.equal(invalid.status, 400);
    assert.equal(invalid.body.code, "invalid_recovery_mode");
  }
  assert.equal(await planCount(), 0);

  const legacy = await prepare(linked);
  assert.equal(legacy.status, 200);
  assert.equal(legacy.body.command.destination, account.wallet);
  assert.equal(legacy.body.command.epoch, "0");
  assert.equal("newWalletVerified" in legacy.body, false);
  const rotated = await complete(legacy.body, account.key);
  assert.equal(rotated.status, 200);
  assert.equal(rotated.body.wallet, account.wallet);
  assert.equal(rotated.body.epoch, "1");
  assert.equal(await planCount(), 1);

  const explicitLegacy = await prepare({ ...linked, requireNewWallet: false });
  assert.equal(explicitLegacy.status, 200);
  assert.equal("newWalletVerified" in explicitLegacy.body, false);
  const newWallet = Keypair.generate().publicKey.toBase58();
  const moved = await prepare({
    policy: account.policy,
    newWallet,
    publicKey: Buffer.from(replacementKey.publicKey).toString("base64"),
    requireNewWallet: true,
  });
  assert.equal(moved.status, 200);
  assert.equal(moved.body.newWalletVerified, true);
  assert.equal(moved.body.command.destination, newWallet);
  assert.equal(moved.body.command.epoch, "1");
  assert.doesNotMatch(JSON.stringify(moved.body), new RegExp(account.wallet));
  const result = await complete(moved.body, rotationKey);
  assert.equal(result.status, 200);
  assert.equal(result.body.wallet, newWallet);
  assert.equal(result.body.epoch, "2");
});

test("quantum HTTP requires proof from the destination wallet for opted-in recovery and replay", async (t) => {
  const { f, request } = await quantumHttpFixture(t);
  const account = await f.enroll();
  const nextKey = RecoveryKey.generate();
  const destination = Keypair.generate();
  const wrongWallet = Keypair.generate();
  t.after(() => {
    account.key.destroy();
    nextKey.destroy();
  });

  const input = {
    policy: account.policy,
    newWallet: destination.publicKey.toBase58(),
    publicKey: Buffer.from(nextKey.publicKey).toString("base64"),
    requireDestinationProof: true,
  };
  const prepare = (extra = {}) => request("/v3/recovery/prepare", { ...input, ...extra });
  const complete = (data: unknown) => request("/v3/recovery/complete", data);
  const invalidMode = await prepare({ requireDestinationProof: "true" });
  assert.equal(invalidMode.status, 400);
  assert.equal(invalidMode.body.code, "invalid_recovery_mode");
  const sameWallet = await prepare({ newWallet: account.wallet, requireNewWallet: false });
  assert.equal(sameWallet.status, 400);
  assert.equal(sameWallet.body.code, "same_recovery_wallet");
  // This canonical curve point is not a signing wallet.
  const point = new Uint8Array(32);
  point[0] = 1;
  const invalidWallet = await prepare({ newWallet: new PublicKey(point).toBase58() });
  assert.equal(invalidWallet.status, 400);
  assert.equal(invalidWallet.body.code, "invalid_destination_wallet");

  const first = await prepare();
  const second = await prepare();
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  assert.equal(first.body.destinationProofRequired, true);
  assert.equal(first.body.newWalletVerified, true);
  assert.equal(parseCommand(first.body.command).destination, input.newWallet);
  const { rows: [stored] } = await f.db.pool.query(
    "SELECT command FROM quantum_plans WHERE id=$1",
    [first.body.id],
  );
  assert.equal(stored.command.destinationProofRequired, true);
  assert.deepEqual(stored.command.command, first.body.command);
  // Legacy workers must fail closed when handed this stored plan.
  assert.throws(() => loadCommand(stored.command), { code: "invalid_encoding" });

  const proofText = (plan: { id: string; message: string }) => new TextDecoder().decode(
    destinationRecoveryMessage(plan.id, Buffer.from(plan.message, "base64"), input.newWallet),
  );
  const createKey = t.mock.method(f.rail, "createKey");
  const recover = t.mock.method(f.rail, "recover");
  const authorization = {
    id: first.body.id,
    signature: Buffer.from(account.key.sign(Buffer.from(first.body.message, "base64"))).toString("base64"),
  };
  const missing = await complete({ ...authorization, requireDestinationProof: false });
  assert.equal(missing.status, 400);
  assert.equal(missing.body.code, "invalid_encoding");
  const truncated = await complete({
    ...authorization,
    destinationSignature: Buffer.alloc(63).toString("base64"),
  });
  assert.equal(truncated.status, 400);
  assert.equal(truncated.body.code, "invalid_encoding");
  for (const incorrect of [
    signed(wrongWallet, proofText(first.body)),
    signed(destination, proofText(second.body)),
  ]) {
    const rejected = await complete({ ...authorization, destinationSignature: incorrect });
    assert.equal(rejected.status, 401);
    assert.equal(rejected.body.code, "invalid_destination_signature");
  }
  assert.equal(createKey.mock.callCount(), 0);
  assert.equal(recover.mock.callCount(), 0);
  assert.equal((await f.service.session(account.token)).wallet, account.wallet);

  const approved = { ...authorization, destinationSignature: signed(destination, proofText(first.body)) };
  const result = await complete(approved);
  assert.equal(result.status, 200);
  assert.deepEqual(result.body, { policy: account.policy, wallet: input.newWallet, epoch: "1" });
  await assert.rejects(f.service.session(account.token), { code: "unauthorized" });
  assert.equal((await complete(authorization)).status, 400);
  const idempotent = await complete(approved);
  assert.equal(idempotent.status, 200);
  assert.deepEqual(idempotent.body, result.body);
  assert.equal(createKey.mock.callCount(), 1);
  assert.equal(recover.mock.callCount(), 1);
});
