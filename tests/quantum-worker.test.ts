import { test } from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import {
  Keypair, PublicKey, SYSVAR_CLOCK_PUBKEY, SystemProgram, type Connection, type GetAccountInfoConfig,
} from "@solana/web3.js";
import { serviceFixture } from "./quantum-service-support.js";
import { RecoveryKey } from "../src/quantum/crypto.js";
import { SOL_ASSET, WITHDRAW } from "../src/quantum/messages.js";
import { QuantumWorker } from "../src/quantum/worker.js";
import { QuantumVault } from "../src/quantum/vault.js";
import { loadCommand, storeCommand } from "../src/quantum/service.js";
import { quantumMessage } from "../src/quantum/messages.js";
import { encode58, tokenAddress, TOKEN_PROGRAM } from "../src/vault.js";

function gate() {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => { open = resolve; });
  return { promise, open };
}

test("queued protected SPL payouts recheck the finalized token account before each release step", async (t) => {
  const cases = [
    { step: "before signer", observation: "missing", signs: 0, proofs: 0, reason: /needs a Solana token account/ },
    { step: "after signer", observation: "frozen", signs: 1, proofs: 0, reason: /token account is frozen/ },
    { step: "after proofs", observation: "missing", signs: 1, proofs: 2, reason: /needs a Solana token account/ },
    { step: "stale bank", observation: "stale", signs: 0, proofs: 0, reason: /could not verify/ },
  ] as const;
  for (const example of cases) await t.test(example.step, async (subtest) => {
    const mint = Keypair.generate().publicKey;
    const f = await serviceFixture(undefined, [{ mint: mint.toBase58(), symbol: "TEST", decimals: 6 }]);
    subtest.after(() => f.close());
    const account = await f.enroll(), recipient = Keypair.generate().publicKey;
    subtest.after(() => account.key.destroy());
    const fundingReceipt = Keypair.generate().publicKey.toBase58();
    f.receipts.set(fundingReceipt, {
      policy: account.policy, asset: mint.toBase58(), amount: "1000", direction: 0,
      wallet: account.wallet, nonce: Buffer.alloc(32, 1),
    });
    await f.service.observeDeposit(fundingReceipt, account.policy);
    let observation: "available" | "missing" | "frozen" | "stale" = "available";
    const accountReads: (number | undefined)[] = [];
    f.rail.connection.getMultipleAccountsInfoAndContext = async (keys, config) => {
      assert.deepEqual(keys, [recipient, tokenAddress(recipient, mint)]);
      assert.notEqual(typeof config, "string");
      const opts = typeof config === "string" ? undefined : config;
      assert.equal(opts?.commitment, "finalized");
      accountReads.push(opts?.minContextSlot);
      const bank = opts?.minContextSlot ?? 100;
      const data = Buffer.alloc(165);
      mint.toBuffer().copy(data);
      recipient.toBuffer().copy(data, 32);
      data[108] = observation === "frozen" ? 2 : 1;
      return { context: { slot: observation === "stale" ? bank - 1 : bank }, value: [null,
        observation === "missing" ? null : { data, executable: false, owner: TOKEN_PROGRAM, lamports: 1 }] };
    };
    const intent = await f.service.prepareIntent(account.token, {
      action: "withdraw", recipient: recipient.toBase58(), asset: mint.toBase58(), amountAtoms: "100",
    });
    await f.service.executeIntent(account.token, intent.id,
      Buffer.from(account.key.sign(Buffer.from(intent.message, "base64"))).toString("base64"));
    const command = loadCommand(intent.command);
    const address = f.rail.receiptAddress(command.nonce, "out").toBase58();
    const { slot } = await f.rail.policyWithContext(account.policy);
    accountReads.length = 0;
    if (example.step === "before signer" || example.step === "stale bank") observation = example.observation;
    let signs = 0, proofs = 0, submits = 0;
    const proof = f.rail.proof.bind(f.rail), submit = f.rail.submit.bind(f.rail);
    f.rail.proof = async (...args) => {
      const result = await proof(...args);
      if (++proofs === 2 && example.step === "after proofs") observation = example.observation;
      return result;
    };
    subtest.mock.method(f.rail, "submit", async (...args: Parameters<typeof f.rail.submit>) => {
      submits++;
      return submit(...args);
    });
    const worker = new QuantumWorker(f.service, {
      publicKey: f.operator.publicKey,
      async sign(message) {
        if (++signs === 1 && example.step === "after signer") observation = example.observation;
        return f.operator.sign(message);
      },
    });
    const job = async () => (await f.db.pool.query(
      "SELECT phase,state,reason FROM payout_jobs JOIN operations USING(id) WHERE id=$1", [intent.id],
    )).rows[0];
    assert.equal(await worker.tick(), true);
    const blocked = await job();
    assert.equal(blocked.phase, "reserved");
    assert.equal(blocked.state, "pending");
    assert.match(blocked.reason, example.reason);
    assert.deepEqual(await f.service.ledger.balance(account.policy, mint.toBase58()), {
      privateAtoms: "900", reservedAtoms: "100",
    });
    assert.deepEqual([signs, proofs, submits], [example.signs, example.proofs, 0]);
    assert.equal(accountReads.length, example.step === "after proofs" ? 3 : example.step === "after signer" ? 2 : 1);
    assert.ok(accountReads.every((observed) => observed === slot));
    if (example.step === "stale bank") {
      // A stale receiving bank never refunds by itself. Finalized expiry can.
      f.rail.clockWithContext = async () => ({ unixTimestamp: Number(command.expiresAt), slot: slot + 1 });
      assert.equal(await worker.tick(), true);
      assert.equal((await job()).phase, "refunded");
      assert.deepEqual(await f.service.ledger.balance(account.policy, mint.toBase58()), {
        privateAtoms: "1000", reservedAtoms: "0",
      });
      assert.equal(accountReads.length, 1);
    } else if (example.step === "after proofs") {
      // Finalized receipt settlement is checked before any account-read gate.
      f.receipts.set(address, { policy: account.policy, asset: mint.toBase58(), amount: "100", direction: 1,
        wallet: recipient.toBase58(), nonce: command.nonce });
      assert.equal(await worker.tick(), true);
      assert.equal((await job()).phase, "released");
      assert.equal(submits, 0);
      assert.equal(accountReads.length, 3);
    } else {
      observation = "available";
      assert.equal(await worker.tick(), true);
      assert.equal((await job()).phase, "released");
      assert.equal(submits, 1);
    }
    assert.equal(await worker.tick(), false);
    assert.deepEqual((await f.db.pool.query(
      "SELECT event_type FROM journal WHERE operation_id=$1 ORDER BY sequence", [intent.id],
    )).rows.map(({ event_type }) => event_type), ["reserve", example.step === "stale bank" ? "refund" : "settle"]);
  });
});

test("a lower RPC epoch cannot refund a live post-recovery payout", async (t) => {
  const f = await serviceFixture();
  t.after(() => f.close());
  const account = await f.enroll(),
    next = RecoveryKey.generate();
  t.after(() => {
    account.key.destroy();
    next.destroy();
  });
  await f.credit(account.policy, "1000");
  const wallet = Keypair.generate().publicKey.toBase58();
  const recovery = await f.service.prepareRecovery({
    policy: account.policy,
    newWallet: wallet,
    publicKey: Buffer.from(next.publicKey).toString("base64"),
  });
  await f.service.completePlan(
    "recover",
    recovery.id,
    Buffer.from(
      account.key.sign(Buffer.from(recovery.message, "base64")),
    ).toString("base64"),
  );
  const challenge = await f.service.challenge(account.policy);
  const session = await f.service.login(
    challenge.id,
    Buffer.from(next.sign(Buffer.from(challenge.message, "base64"))).toString(
      "base64",
    ),
  );
  const intent = await f.service.prepareIntent(session.token, {
    action: "withdraw",
    recipient: wallet,
    asset: SOL_ASSET,
    amountAtoms: "100",
  });
  await f.service.executeIntent(
    session.token,
    intent.id,
    Buffer.from(next.sign(Buffer.from(intent.message, "base64"))).toString(
      "base64",
    ),
  );
  const latest = f.policies.get(account.policy)!;
  f.policies.set(account.policy, { ...latest, epoch: "0" });
  const worker = new QuantumWorker(f.service, {
    publicKey: f.operator.publicKey,
    async sign(message) {
      return f.operator.sign(message);
    },
  });
  await worker.tick();
  assert.deepEqual(await f.service.ledger.balance(account.policy, SOL_ASSET), {
    privateAtoms: "900",
    reservedAtoms: "100",
  });
  assert.equal(
    (
      await f.db.pool.query("SELECT phase FROM payout_jobs WHERE id=$1", [
        intent.id,
      ])
    ).rows[0].phase,
    "reserved",
  );
  assert.equal(
    [...f.receipts.values()].filter((r) => r.direction === 1).length,
    0,
  );
  f.policies.set(account.policy, latest);
  await worker.tick();
  assert.deepEqual(await f.service.ledger.balance(account.policy, SOL_ASSET), {
    privateAtoms: "900",
    reservedAtoms: "0",
  });
  assert.equal(
    [...f.receipts.values()].filter((r) => r.direction === 1).length,
    1,
  );
});

test("an otherwise valid signed payout cannot exceed its ledger reservation", async (t) => {
  const f = await serviceFixture();
  t.after(() => f.close());
  const account = await f.enroll();
  t.after(() => account.key.destroy());
  await f.credit(account.policy, "1000");
  const recipient = Keypair.generate().publicKey.toBase58();
  const intent = await f.service.prepareIntent(account.token, {
    action: "withdraw",
    recipient,
    asset: SOL_ASSET,
    amountAtoms: "100",
  });
  await f.service.executeIntent(
    account.token,
    intent.id,
    Buffer.from(
      account.key.sign(Buffer.from(intent.message, "base64")),
    ).toString("base64"),
  );
  const row = (
    await f.db.pool.query("SELECT command FROM quantum_payouts WHERE id=$1", [
      intent.id,
    ])
  ).rows[0];
  const different = { ...loadCommand(row.command), amount: "200" };
  const signature = account.key.sign(
    quantumMessage(
      f.rail.program.toBase58(),
      f.rail.config.toBase58(),
      f.service.domain,
      different,
    ),
  );
  await f.db.pool.query(
    "UPDATE quantum_payouts SET command=$2,owner_signature=$3 WHERE id=$1",
    [intent.id, storeCommand(different), Buffer.from(signature)],
  );
  let signatures = 0;
  await new QuantumWorker(f.service, {
    publicKey: f.operator.publicKey,
    async sign(message) {
      signatures++;
      return f.operator.sign(message);
    },
  }).tick();
  assert.equal(signatures, 0);
  assert.equal(
    [...f.receipts.values()].filter((r) => r.direction === 1).length,
    0,
  );
  assert.deepEqual(await f.service.ledger.balance(account.policy, SOL_ASSET), {
    privateAtoms: "900",
    reservedAtoms: "100",
  });
});

test("an expired payout refunds once when the finalized receipt PDA is uninitialized", async (t) => {
  const f = await serviceFixture();
  t.after(() => f.close());
  const account = await f.enroll();
  t.after(() => account.key.destroy());
  await f.credit(account.policy, "1000");
  const payout = await f.service.prepareIntent(account.token, {
    action: "withdraw", recipient: account.wallet, asset: SOL_ASSET, amountAtoms: "100",
  });
  await f.service.executeIntent(
    account.token, payout.id, Buffer.from(account.key.sign(Buffer.from(payout.message, "base64"))).toString("base64"),
  );
  const command = loadCommand(payout.command);
  const { slot: policySlot } = await f.rail.policyWithContext(account.policy);
  const clockSlot = policySlot + 4;
  const clockData = Buffer.alloc(40);
  clockData.writeBigUInt64LE(BigInt(clockSlot));
  clockData.writeBigInt64LE(BigInt(command.expiresAt), 32);
  const uninitialized = {
    owner: SystemProgram.programId, data: Buffer.alloc(0), executable: false, lamports: 10_000, rentEpoch: 0,
  };
  let finalObservation = { slot: clockSlot - 1, value: uninitialized };
  const receiptReads: (number | undefined)[] = [];
  let receiptAddress: PublicKey;
  const connection = {
    async getAccountInfoAndContext(address: PublicKey, options?: GetAccountInfoConfig | string) {
      if (address.equals(SYSVAR_CLOCK_PUBKEY)) {
        assert.equal(options, "finalized");
        return { context: { slot: clockSlot }, value: {
          ...uninitialized, owner: new PublicKey("Sysvar1111111111111111111111111111111111111"), data: clockData,
        } };
      }
      assert.ok(address.equals(receiptAddress));
      assert.ok(typeof options === "object" && options.commitment === "finalized");
      const { minContextSlot } = options;
      receiptReads.push(minContextSlot);
      if (minContextSlot === undefined) return { context: { slot: policySlot }, value: uninitialized };
      assert.equal(minContextSlot, clockSlot);
      return { context: { slot: finalObservation.slot }, value: finalObservation.value };
    },
  } as Connection;
  const reader = new QuantumVault(
    connection, f.rail.program.toBase58(), f.rail.config.toBase58(), f.rail.payer.toBase58(),
    async () => { throw new Error("The finalized receipt reader cannot submit transactions."); },
  );
  receiptAddress = reader.receiptAddress(command.nonce, "out");
  t.mock.method(f.rail, "receiptAddress", reader.receiptAddress.bind(reader));
  t.mock.method(f.rail, "findReceipt", reader.findReceipt.bind(reader));
  t.mock.method(f.rail, "clockWithContext", reader.clockWithContext.bind(reader));
  const proofs = t.mock.method(f.rail, "proof");
  const submissions = t.mock.method(f.rail, "submit");
  const signer = t.mock.fn(async (message: Uint8Array) => f.operator.sign(message));
  const worker = new QuantumWorker(f.service, { publicKey: f.operator.publicKey, sign: signer });
  const readState = async () => {
    const { rows: journal } = await f.db.pool.query(
      "SELECT event_type FROM journal WHERE operation_id=$1 ORDER BY sequence", [payout.id],
    );
    const { rows: [job] } = await f.db.pool.query(
      "SELECT phase,reason,public_signature FROM payout_jobs JOIN operations USING(id) JOIN quantum_payouts USING(id) WHERE id=$1",
      [payout.id],
    );
    return { job, journal, balance: await f.service.ledger.balance(account.policy, SOL_ASSET) };
  };
  const assertReserved = async () => {
    const pending = await readState();
    assert.equal(pending.job.phase, "reserved");
    assert.equal(pending.job.public_signature, null);
    assert.deepEqual(pending.journal, [{ event_type: "reserve" }]);
    assert.deepEqual(pending.balance, { privateAtoms: "900", reservedAtoms: "100" });
  };

  clockData.writeBigUInt64LE(BigInt(clockSlot - 1));
  assert.equal(await worker.tick(), true);
  await assertReserved();
  assert.deepEqual(receiptReads, [undefined]);
  clockData.writeBigUInt64LE(BigInt(clockSlot));
  for (const observation of [
    { slot: clockSlot - 1, value: uninitialized },
    { slot: clockSlot, value: { ...uninitialized, data: Buffer.of(1) } },
    { slot: clockSlot, value: { ...uninitialized, owner: f.rail.program } },
  ]) {
    finalObservation = observation;
    assert.equal(await worker.tick(), true);
    await assertReserved();
  }

  finalObservation = { slot: clockSlot, value: uninitialized };
  assert.equal(await worker.tick(), true);
  const terminal = await readState();
  assert.deepEqual(terminal, {
    job: {
      phase: "refunded", public_signature: null,
      reason: "This withdrawal expired before settlement. Funds remain in your quantum balance.",
    },
    journal: [{ event_type: "reserve" }, { event_type: "refund" }],
    balance: { privateAtoms: "1000", reservedAtoms: "0" },
  });
  assert.equal(await worker.tick(), false);
  assert.deepEqual(await readState(), terminal);
  assert.deepEqual(receiptReads, [
    undefined, undefined, clockSlot, undefined, clockSlot, undefined, clockSlot, undefined, clockSlot,
  ]);
  assert.equal(signer.mock.callCount(), 0);
  assert.equal(proofs.mock.callCount(), 0);
  assert.equal(submissions.mock.callCount(), 0);
});

test("a recorded payout submission stays reserved until its matching receipt settles with the recorded signature", async (t) => {
  const f = await serviceFixture();
  t.after(() => f.close());
  const account = await f.enroll();
  t.after(() => account.key.destroy());
  await f.credit(account.policy, "1000");
  const payout = await f.service.prepareIntent(account.token, {
    action: "withdraw", recipient: account.wallet, asset: SOL_ASSET, amountAtoms: "100",
  });
  await f.service.executeIntent(
    account.token, payout.id, Buffer.from(account.key.sign(Buffer.from(payout.message, "base64"))).toString("base64"),
  );
  const command = loadCommand(payout.command);
  const receipt = f.rail.receiptAddress(command.nonce, "out").toBase58();
  const publicSignature = encode58(Buffer.alloc(64, 56));
  const policySlot = (await f.rail.policyWithContext(account.policy)).slot;
  let unixTimestamp = Number(command.expiresAt) - 1;
  t.mock.method(f.rail, "clockWithContext", async () => ({ unixTimestamp, slot: policySlot + 1 }));

  const submit = f.rail.submit.bind(f.rail);
  const submissions = t.mock.method(f.rail, "submit", async (...args: Parameters<typeof submit>) => {
    await submit(...args);
    return publicSignature;
  });
  const proofs = t.mock.method(f.rail, "proof");
  const signer = t.mock.fn(async (message: Uint8Array) => f.operator.sign(message));
  const worker = () => new QuantumWorker(f.service, { publicKey: f.operator.publicKey, sign: signer });
  const findReceipt = f.rail.findReceipt.bind(f.rail);
  let receiptResponse: "unavailable" | "absent" | "visible" = "unavailable";
  let postSubmitReadFailed = false;
  t.mock.method(f.rail, "findReceipt", async (address: string, minContextSlot?: number) => {
    assert.equal(address, receipt);
    if (receiptResponse === "visible") return findReceipt(address, minContextSlot);
    if (receiptResponse === "unavailable" && f.receipts.has(address)) {
      postSubmitReadFailed = true;
      throw new Error("The finalized receipt response was temporarily unavailable.");
    }
    return null;
  });
  const readState = async () => {
    const { rows: journal } = await f.db.pool.query(
      "SELECT event_type FROM journal WHERE operation_id=$1 ORDER BY sequence", [payout.id],
    );
    const { rows: [job] } = await f.db.pool.query(
      "SELECT phase,state,public_signature,settlement_signature FROM payout_jobs JOIN operations USING(id) JOIN quantum_payouts USING(id) WHERE id=$1",
      [payout.id],
    );
    return { job, journal, balance: await f.service.ledger.balance(account.policy, SOL_ASSET) };
  };

  assert.equal(await worker().tick(), true);
  assert.equal(postSubmitReadFailed, true);
  assert.ok(f.receipts.has(receipt));
  const pending = await readState();
  assert.equal(pending.job.state, "pending");
  assert.equal(pending.job.public_signature, publicSignature);
  assert.equal(pending.job.settlement_signature, null);
  assert.deepEqual(pending.journal, [{ event_type: "reserve" }]);
  assert.deepEqual(pending.balance, { privateAtoms: "900", reservedAtoms: "100" });
  assert.equal(signer.mock.callCount(), 1);
  assert.equal(proofs.mock.callCount(), 2);
  assert.equal(submissions.mock.callCount(), 1);

  // A new worker sees a finalized time beyond expiry, but no receipt yet.
  unixTimestamp += 2;
  receiptResponse = "absent";
  const restarted = worker();
  assert.equal(await restarted.tick(), true);
  assert.deepEqual(await readState(), pending);
  assert.equal(signer.mock.callCount(), 1);
  assert.equal(proofs.mock.callCount(), 2);
  assert.equal(submissions.mock.callCount(), 1);

  receiptResponse = "visible";
  assert.equal(await restarted.tick(), true);
  const settled = await readState();
  assert.deepEqual(settled, {
    job: { phase: "released", state: "released", public_signature: publicSignature, settlement_signature: publicSignature },
    journal: [{ event_type: "reserve" }, { event_type: "settle" }],
    balance: { privateAtoms: "900", reservedAtoms: "0" },
  });
  assert.equal(await restarted.tick(), false);
  assert.deepEqual(await readState(), settled);
  assert.equal(signer.mock.callCount(), 1);
  assert.equal(proofs.mock.callCount(), 2);
  assert.equal(submissions.mock.callCount(), 1);
});

test("recovery completes during an operator wait and reconciles the invalidated payout once", async (t) => {
  for (const paid of [false, true]) {
    await t.test(paid ? "matching finalized receipt settles" : "finalized absence refunds", async (subtest) => {
      const f = await serviceFixture();
      subtest.after(() => f.close());
      const account = await f.enroll(), replacement = RecoveryKey.generate();
      subtest.after(() => {
        account.key.destroy();
        replacement.destroy();
      });
      await f.credit(account.policy, "1000");
      const payout = await f.service.prepareIntent(account.token, {
        action: "withdraw", recipient: account.wallet, asset: SOL_ASSET, amountAtoms: "100",
      });
      await f.service.executeIntent(
        account.token, payout.id, Buffer.from(account.key.sign(Buffer.from(payout.message, "base64"))).toString("base64"),
      );
      const command = loadCommand(payout.command);
      const address = f.rail.receiptAddress(command.nonce, "out").toBase58();
      const newWallet = Keypair.generate().publicKey.toBase58();
      const recovery = await f.service.prepareRecovery({
        policy: account.policy, newWallet, publicKey: Buffer.from(replacement.publicKey).toString("base64"),
      });
      const recoverySignature = Buffer.from(account.key.sign(Buffer.from(recovery.message, "base64"))).toString("base64");

      let recoverySlot: number | undefined;
      const receiptReads: (number | undefined)[] = [];
      const findReceipt = f.rail.findReceipt.bind(f.rail);
      subtest.mock.method(f.rail, "findReceipt", async (lookup: string, minContextSlot?: number) => {
        assert.equal(lookup, address);
        receiptReads.push(minContextSlot);
        if (recoverySlot !== undefined) assert.equal(minContextSlot, recoverySlot);
        return findReceipt(lookup, minContextSlot);
      });
      const clock = f.rail.clockWithContext.bind(f.rail);
      let clockReadsAfterRecovery = 0;
      subtest.mock.method(f.rail, "clockWithContext", async () => {
        if (recoverySlot !== undefined) {
          clockReadsAfterRecovery++;
          throw new Error("Clock RPC unavailable after recovery");
        }
        return clock();
      });
      const proofs = subtest.mock.method(f.rail, "proof");
      const submissions = subtest.mock.method(f.rail, "submit");
      const signerEntered = gate(), resumeSigner = gate();
      const competingClaim = gate();
      const lock = f.service.lock.bind(f.service);
      let payoutClaims = 0;
      subtest.mock.method(f.service, "lock", <T>(
        policy: string,
        work: () => Promise<T>,
        scope?: "account" | "payout",
      ) => {
        if (scope === "payout" && ++payoutClaims === 2) competingClaim.open();
        return lock(policy, work, scope);
      });
      let signatures = 0;
      const worker = new QuantumWorker(f.service, {
        publicKey: f.operator.publicKey,
        async sign(message) {
          signatures++;
          signerEntered.open();
          await resumeSigner.promise;
          return f.operator.sign(message);
        },
      });
      const workerTask = worker.tick();
      // The gates establish overlap. This deadline only breaks a deadlock if
      // recovery incorrectly waits for the paused payout worker.
      const deadline = new AbortController();
      const deadlock = delay(10_000, undefined, { signal: deadline.signal, ref: false }).then(() => {
        throw new Error("Recovery did not finish while the payout signer was paused.");
      });
      let recoveryTask: Promise<unknown> | undefined;
      let competingTick: Promise<boolean> | undefined;
      try {
        await Promise.race([signerEntered.promise, deadlock, workerTask.then(() => {
          throw new Error("The payout worker exited before calling the signer.");
        })]);
        competingTick = worker.tick();
        await Promise.race([competingClaim.promise, deadlock, competingTick.then(() => {
          throw new Error("A second worker exited before claiming the pending payout.");
        })]);
        const task = f.service.completePlan("recover", recovery.id, recoverySignature);
        recoveryTask = task;
        const result = await Promise.race([task, deadlock]);
        assert.equal(result.epoch, "1");
        assert.equal(result.wallet, newWallet);
        recoverySlot = (await f.rail.policyWithContext(account.policy)).slot;
        assert.deepEqual(await f.service.ledger.balance(account.policy, SOL_ASSET), { privateAtoms: "900", reservedAtoms: "100" });
        if (paid) f.receipts.set(address, {
          policy: account.policy, asset: SOL_ASSET, amount: "100",
          direction: 1, wallet: account.wallet, nonce: command.nonce,
        });
      } finally {
        deadline.abort();
        resumeSigner.open();
        await Promise.allSettled([workerTask, recoveryTask, competingTick]);
      }
      assert.equal(await workerTask, true);
      assert.equal(await competingTick, true);
      assert.ok(recoverySlot);
      assert.deepEqual(receiptReads, [undefined, recoverySlot]);
      assert.equal(clockReadsAfterRecovery, 0);
      assert.equal(proofs.mock.calls.filter((call) => call.arguments[1].kind === WITHDRAW).length, 0);
      assert.equal(submissions.mock.callCount(), 0);

      const readTerminalState = async () => {
        const { rows: journal } = await f.db.pool.query(
          "SELECT event_type FROM journal WHERE operation_id=$1 ORDER BY sequence", [payout.id],
        );
        const { rows: [job] } = await f.db.pool.query(
          "SELECT phase,reason FROM payout_jobs JOIN operations USING(id) WHERE id=$1", [payout.id],
        );
        return { job, journal, balance: await f.service.ledger.balance(account.policy, SOL_ASSET) };
      };
      const terminal = await readTerminalState();
      assert.deepEqual(terminal, {
        job: {
          phase: paid ? "released" : "refunded",
          reason: paid ? null : "This withdrawal was cancelled by account recovery. Funds remain in your quantum balance.",
        },
        journal: [{ event_type: "reserve" }, { event_type: paid ? "settle" : "refund" }],
        balance: { privateAtoms: paid ? "900" : "1000", reservedAtoms: "0" },
      });
      assert.equal(await worker.tick(), false);
      assert.deepEqual(await readTerminalState(), terminal);
      assert.equal(signatures, 1);
    });
  }
});
