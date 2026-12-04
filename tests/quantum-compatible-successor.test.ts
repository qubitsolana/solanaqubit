import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { address } from "@solana/kit";
import {
  ComputeBudgetProgram, Keypair, PublicKey, SYSVAR_CLOCK_PUBKEY, SystemProgram, Transaction,
  type GetMultipleAccountsConfig, type GetVersionedTransactionConfig, type TransactionResponse,
} from "@solana/web3.js";
import { Database, type Tx } from "../src/database.js";
import { Ledger } from "../src/ledger.js";
import { RecoveryKey, keyFingerprint, verifyQuantum } from "../src/quantum/crypto.js";
import {
  MIGRATE,
  REGISTER,
  SOL_ASSET,
  WITHDRAW,
  quantumMessage,
  type QuantumCommand,
} from "../src/quantum/messages.js";
import {
  captureMigrationCustodyBefore,
  verifyMigrationCustodyTransfer,
} from "../src/quantum/migration-custody.js";
import {
  creditReviewedMigrationSuccessor,
  verifyReviewedMigrationSuccessor,
} from "../src/quantum/migration-successor-binding.js";
import {
  migrationInstruction,
  migrationStateHash,
  migrationTargetHash,
  type MigrationTarget,
} from "../src/quantum/migration.js";
import { migrationInstructionCommitment } from "../src/quantum/migration-signing-admission.js";
import {
  checkSourceMigrationReceivingReadiness,
  pinSourceMigrationRehearsal,
  prepareReviewedMigrationAdmission,
  recordSourceMigrationSigningAdmission,
  readSettledSourceMigration,
  recordSourceMigrationSubmission,
  reserveSourceMigration,
  resumeSourceMigration,
  settleSourceMigration,
  SOURCE_MIGRATION_CORROBORATION_VERSIONS,
  SOURCE_MIGRATION_FENCED_WRITER_VERSIONS,
  SOURCE_MIGRATION_PINNED_SUCCESSOR_VERSIONS,
  SOURCE_MIGRATION_SIGNING_ADMISSION_VERSIONS,
  SOURCE_MIGRATION_CREDIT_EVIDENCE_VERSIONS,
  type SourceMigrationHold,
} from "../src/quantum/source-migration-rehearsal.js";
import {
  creditSuccessorReceipt, pinSuccessorReceiptRehearsal, readSuccessorMigrationLedgerId,
  readSuccessorMigrationWriter, resumeReviewedSuccessorByReceipt, SUCCESSOR_CORROBORATION_VERSIONS,
  SUCCESSOR_FENCED_WRITER_VERSIONS, SUCCESSOR_PINNED_LEDGER_VERSIONS, SUCCESSOR_CREDIT_EVIDENCE_VERSIONS,
  type SuccessorReceiptRehearsal,
  type SuccessorReceiptCredit,
} from "../src/quantum/successor-receipt-credit.js";
import { recordSuccessorCreditRollback } from "../src/quantum/successor-writer-authority.js";
import { QuantumVault } from "../src/quantum/vault.js";
import { encode58, tokenAddress } from "../src/vault.js";
import { fencedSplFixture } from "./quantum-fenced-spl-fixture.js";
import { quantumFixture } from "./quantum-fixture.js";

// This executable is the existing ML-DSA-44 vault compiled at a separate,
// test-only address. This rehearsal does not introduce a different algorithm.
const SUCCESSOR_PROGRAM = new PublicKey(
  "7DYCAhqwQSKqqL1h8V1XmY1BTcMWxrASQYKNMy87jeg3",
);

const SUCCESSOR_ELF = process.env.QUANTUM_REHEARSAL_SUCCESSOR_ELF;
const LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest();
const DATABASE = "postgresql://zer0_candidate:local-test-only@127.0.0.1:55439/zer0_candidate";
const SUCCESSOR_DATABASE = process.env.TEST_SUCCESSOR_DATABASE_URL;
function checkedSuccessorDatabase(): string {
  const location = new URL(SUCCESSOR_DATABASE!);
  assert.ok(["postgres:", "postgresql:"].includes(location.protocol));
  assert.ok(["127.0.0.1", "localhost"].includes(location.hostname));
  assert.equal(location.port, "55440");
  assert.equal(location.pathname, "/zer0_candidate");
  assert.equal(location.search + location.hash, "");
  return location.toString();
}
const runChild = promisify(execFile);
const recoveryCli = fileURLToPath(new URL("../src/quantum/resume-migration-cli.js", import.meta.url));
const successorCli = fileURLToPath(new URL("../src/quantum/resume-successor-cli.js", import.meta.url));

type RecordedTransaction = TransactionResponse & { version: "legacy" };

async function expectMigrationCommitFault(
  db: Database,
  fault: "aborted" | "lost",
  operation: () => Promise<unknown>,
  writeQuery?: string,
) {
  const atomic = db.atomic.bind(db);
  const lost = new Error("fixture lost the migration commit response");
  let observedCommand: string | undefined;
  db.atomic = (work, options) => {
    if (!options?.requireCommitAcknowledgement) return atomic(work, options);
    let restore: (() => void) | undefined;
    return atomic(async (tx) => {
      let interrupted = writeQuery === undefined;
      const query = tx.query;
      restore = () => { tx.query = query; };
      tx.query = function (this: Tx, ...args: unknown[]) {
        if (writeQuery && typeof args[0] === "string" && args[0].includes(writeQuery)) interrupted = true;
        const reply = Reflect.apply(query, this, args);
        if (!interrupted || args[0] !== "COMMIT") return reply;
        return Promise.resolve(reply).then((value: { command: string }) => {
          observedCommand = value.command;
          if (fault === "lost") throw lost;
          return value;
        });
      } as typeof tx.query;
      const result = await work(tx);
      if (interrupted && fault === "aborted") await assert.rejects(tx.query("SELECT 1 / 0"), { code: "22012" });
      return result;
    }, options).finally(() => restore?.());
  };
  try {
    await assert.rejects(operation, fault === "aborted"
      ? /database did not acknowledge the transaction commit/i : lost);
    assert.equal(observedCommand, fault === "aborted" ? "ROLLBACK" : "COMMIT");
  } finally {
    db.atomic = atomic;
  }
}

async function serveMigrationEvidence(
  t: TestContext,
  bank: Pick<Awaited<ReturnType<typeof quantumFixture>>["bank"], "getGenesisHash" | "getMultipleAccountsInfoAndContext">,
  records: ReadonlyMap<string, RecordedTransaction>,
  expectedAccounts: string[],
  minimumSlot: number,
  mintAccount?: string,
  expiryReceipt?: string,
) {
  const requests: string[] = [];
  const mintRequests: number[] = [];
  const errors: unknown[] = [];
  const server = createServer(async (request, response) => {
    let id: string | number | null = null;
    let result: unknown;
    try {
      assert.equal(request.method, "POST");
      request.setEncoding("utf8");
      let body = "";
      for await (const part of request) body += part;
      const rpc = JSON.parse(body) as { id: string | number; method: string; params: unknown[] };
      id = rpc.id;
      requests.push(rpc.method);

      switch (rpc.method) {
        case "getGenesisHash":
          result = await bank.getGenesisHash();
          break;
        case "getTransaction": {
          const [signature, options] = rpc.params;
          assert.equal(typeof signature, "string");
          assert.deepEqual(options, { commitment: "finalized", maxSupportedTransactionVersion: 0 });
          const record = records.get(signature as string);
          if (!record) {
            result = null;
            break;
          }
          const { message, signatures } = record.transaction;
          result = {
            ...record,
            transaction: { signatures, message: {
              header: message.header, recentBlockhash: message.recentBlockhash,
              accountKeys: message.accountKeys.map((key) => key.toBase58()),
              instructions: message.instructions,
            } },
          };
          break;
        }
        case "getMultipleAccounts": {
          const [accounts, options] = rpc.params;
          const readsMint = mintAccount !== undefined && Array.isArray(accounts) &&
            accounts.length === 1 && accounts[0] === mintAccount;
          const readsExpiry = expiryReceipt && Array.isArray(accounts) && accounts.length === 2;
          const expected = readsMint ? [mintAccount] : readsExpiry
            ? [SYSVAR_CLOCK_PUBKEY.toBase58(), expiryReceipt] : expectedAccounts;
          assert.deepEqual(accounts, expected);
          assert.deepEqual(options, { commitment: "finalized", encoding: "base64", minContextSlot: minimumSlot });
          const observation = await bank.getMultipleAccountsInfoAndContext(expected.map((key) => new PublicKey(key)));
          if (readsMint) {
            assert.equal(observation.context.slot, minimumSlot);
            mintRequests.push(observation.context.slot);
          }
          result = {
            context: observation.context,
            value: observation.value.map((account) => account && {
              ...account, owner: account.owner.toBase58(), data: [account.data.toString("base64"), "base64"],
            }),
          };
          break;
        }
        default:
          assert.fail(`Unexpected migration recovery request ${rpc.method}`);
      }
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
    } catch (error) {
      errors.push(error);
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32603, message: "Fixture RPC error" } }));
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    assert.deepEqual(errors, []);
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return { url: `http://127.0.0.1:${address.port}`, requests, mintRequests };
}

async function enrollCompiledSuccessor(
  t: TestContext, f: Awaited<ReturnType<typeof quantumFixture>>, asset = SOL_ASSET,
) {
  const user = RecoveryKey.generate();
  const operator = RecoveryKey.generate();
  t.after(() => {
    f.user.destroy();
    f.operator.destroy();
    user.destroy();
    operator.destroy();
  });
  assert.notEqual(f.vault.program.toBase58(), SUCCESSOR_PROGRAM.toBase58());
  const elf = await readFile(SUCCESSOR_ELF!);
  assert.deepEqual(elf.subarray(0, 4), Buffer.from([0x7f, 0x45, 0x4c, 0x46]));
  f.bank.svm.addProgramWithLoader(
    address(SUCCESSOR_PROGRAM.toBase58()),
    elf,
    address(LOADER.toBase58()),
  );

  // Read the metadata generated by loading the executable. Do not fabricate
  // ProgramData, configuration, policy or pool bytes with setAccount.
  const [programDataAddress] = PublicKey.findProgramAddressSync(
    [SUCCESSOR_PROGRAM.toBuffer()], LOADER,
  );
  const executable = await f.connection.getAccountInfo(SUCCESSOR_PROGRAM);
  const programData = await f.connection.getAccountInfo(programDataAddress);
  assert.ok(executable && programData);
  assert.ok(executable.executable && executable.owner.equals(LOADER));
  assert.ok(!programData.executable && programData.owner.equals(LOADER));
  assert.equal(executable.data.length, 36);
  assert.equal(executable.data.readUInt32LE(), 2);
  assert.deepEqual(executable.data.subarray(4), programDataAddress.toBuffer());
  assert.equal(programData.data.readUInt32LE(), 3);
  assert.equal(programData.data[12], 0, "successor upgrade authority must be absent");
  assert.deepEqual(programData.data.subarray(45, 45 + elf.length), elf);
  assert.ok(programData.data.subarray(45 + elf.length).every((byte) => byte === 0));

  const [config] = PublicKey.findProgramAddressSync(
    [Buffer.from("config"), f.payer.publicKey.toBuffer()], SUCCESSOR_PROGRAM,
  );
  const successor = new QuantumVault(
    f.connection,
    SUCCESSOR_PROGRAM.toBase58(),
    config.toBase58(),
    f.payer.publicKey.toBase58(),
    f.submit,
  );
  const operatorRecord = await successor.createKey(operator.publicKey);
  const domain = randomBytes(32);
  await successor.initialize(operatorRecord, domain);
  const keyRecord = await successor.createKey(user.publicKey);
  const nonce = randomBytes(32);
  const policy = successor.policyAddress(nonce).toBase58();
  const wallet = Keypair.generate().publicKey;
  const sign = (key: RecoveryKey, command: QuantumCommand) => key.sign(
    quantumMessage(successor.program.toBase58(), successor.config.toBase58(), domain, command),
  );
  const enrollment: QuantumCommand = {
    kind: REGISTER, policy, epoch: "0", nonce, asset: SOL_ASSET, amount: "0",
    destination: wallet.toBase58(), nextKey: keyRecord,
    nextKeyHash: keyFingerprint(user.publicKey), expiresAt: f.expiry(),
  };
  await successor.register(
    await successor.proof(keyRecord, enrollment, sign(user, enrollment)),
    new PublicKey(policy),
  );

  // Validate typed enrollment and the sealed key before committing the exact
  // target state to the source owner's migration authorization.
  const actualConfig = await successor.configuration();
  const actualPolicy = await successor.policy(policy);
  const actualKey = await successor.publicKey(actualPolicy.keyRecord);
  assert.equal(actualConfig.operatorKey, operatorRecord);
  assert.deepEqual(Buffer.from(actualConfig.domain), domain);
  assert.equal(actualPolicy.keyRecord, keyRecord);
  assert.equal(actualPolicy.wallet, wallet.toBase58());
  assert.equal(actualPolicy.epoch, "0");
  assert.deepEqual(Buffer.from(actualKey), Buffer.from(user.publicKey));
  assert.notDeepEqual(Buffer.from(actualKey), Buffer.from(f.user.publicKey));
  const configuration = await f.connection.getAccountInfo(config);
  const state = await f.connection.getAccountInfo(new PublicKey(policy));
  assert.ok(configuration && state);
  assert.ok(configuration.owner.equals(SUCCESSOR_PROGRAM));
  assert.ok(state.owner.equals(SUCCESSOR_PROGRAM));
  const target: MigrationTarget = {
    program: successor.program.toBase58(), config: successor.config.toBase58(),
    policy, vault: asset === SOL_ASSET ? successor.solPool().toBase58() : tokenAddress(successor.config, new PublicKey(asset)).toBase58(),
    codeHash: hash(elf), codeLength: elf.length,
    stateHash: migrationStateHash(configuration.data, state.data),
    keyFingerprint: keyFingerprint(user.publicKey),
    protocolVersion: 2, suiteId: 1,
  };
  const review = {
    domain, ownerKeyRecord: keyRecord, operatorKeyRecord: operatorRecord,
    operatorFingerprint: keyFingerprint(operator.publicKey),
  };
  const deployment: SuccessorReceiptRehearsal = {
    mode: "rehearsal", genesisHash: await f.bank.getGenesisHash(),
    sourceProgramId: f.vault.program.toBase58(), sourceConfigId: f.vault.config.toBase58(),
    successorProgramId: target.program, successorConfigId: target.config,
  };
  return { successor, policy, keyRecord, operatorRecord, user, operator, sign, programDataAddress, target, review, deployment, elf };
}

const rehearsals = [
  {
    title: "compiled vaults reconcile a real migration and a payout requiring the successor keys",
    handoff: false, pinnedReceiver: false,
  },
  {
    title: "independent finalized views corroborate source settlement and exactly one compiled successor credit",
    handoff: true, pinnedReceiver: false,
  },
  {
    title: "a compiled migration receipt credits its pinned receiving ledger only",
    handoff: true, pinnedReceiver: true,
  },
  {
    title: "a compiled migration and payout use one credit authorization across fenced PostgreSQL writers",
    handoff: true, pinnedReceiver: true, fencedWriter: true,
  },
  {
    title: "a compiled migration journals the exact signed relay before releasing the operator proof",
    handoff: true, pinnedReceiver: true, fencedWriter: true, signingAdmission: true,
  },
  {
    title: "a compiled admitted migration finalizes before staging and resumes without another relay",
    handoff: true, pinnedReceiver: true, fencedWriter: true, signingAdmission: true, unstaged: true,
  },
  {
    title: "a compiled migration retains exact successor credit evidence on the independent source",
    handoff: true, pinnedReceiver: true, fencedWriter: true, signingAdmission: true, creditEvidence: true,
  },
];
for (const { title, handoff, pinnedReceiver, fencedWriter = false, signingAdmission = false, unstaged = false,
  creditEvidence = false } of rehearsals) test(
  title,
  {
    timeout: 180_000,
    skip: SUCCESSOR_ELF
      ? fencedWriter && SUCCESSOR_DATABASE === undefined ? "Requires the second disposable PostgreSQL cluster." : false
      : "Requires the explicitly supplied QUANTUM_REHEARSAL_SUCCESSOR_ELF test artifact.",
  },
  async (t) => {
    const receivingDatabase = fencedWriter ? checkedSuccessorDatabase() : DATABASE;
    const receiverFlags = fencedWriter ? ["--fenced-receiver"] : pinnedReceiver ? ["--pinned-receiver"] : [];
    if (signingAdmission) receiverFlags.push("--confirmed-rollback", "--signing-admission");
    if (creditEvidence) receiverFlags.push("--credit-evidence");
    const f = await quantumFixture();
    const {
      successor, policy, keyRecord, operatorRecord, user, operator, sign, programDataAddress, target, review, deployment, elf,
    } = await enrollCompiledSuccessor(t, f);
    await assert.rejects(verifyReviewedMigrationSuccessor(
      f.bank, deployment, { ...target, keyFingerprint: keyFingerprint(f.user.publicKey) },
      review, SOL_ASSET,
    ), /owner key fingerprint/);
    const reviewed = await verifyReviewedMigrationSuccessor(
      f.bank, deployment, target, review, SOL_ASSET,
    );
    assert.equal(reviewed.targetHash, migrationTargetHash(target).toString("hex"));
    assert.equal(reviewed.programDataId, programDataAddress.toBase58());
    const amount = "2000000";
    const depositNonce = randomBytes(32);
    await f.submit([
      f.vault.depositInstruction(f.policy, SOL_ASSET, "5000000", depositNonce),
    ]);
    const command: QuantumCommand = {
      kind: MIGRATE, policy: f.policy, epoch: "0", nonce: randomBytes(32),
      asset: SOL_ASSET, amount, destination: target.vault, nextKey: target.program,
      nextKeyHash: migrationTargetHash(target), expiresAt: f.expiry(),
    };
    const suffix = randomBytes(6).toString("hex");
    const sourceVersions = creditEvidence ? SOURCE_MIGRATION_CREDIT_EVIDENCE_VERSIONS
      : signingAdmission ? SOURCE_MIGRATION_SIGNING_ADMISSION_VERSIONS
      : fencedWriter ? SOURCE_MIGRATION_FENCED_WRITER_VERSIONS
      : pinnedReceiver ? SOURCE_MIGRATION_PINNED_SUCCESSOR_VERSIONS
      : handoff ? SOURCE_MIGRATION_CORROBORATION_VERSIONS : [1, 2, 6, 7, 8, 9];
    const successorVersions = creditEvidence ? SUCCESSOR_CREDIT_EVIDENCE_VERSIONS
      : fencedWriter ? SUCCESSOR_FENCED_WRITER_VERSIONS
      : pinnedReceiver ? SUCCESSOR_PINNED_LEDGER_VERSIONS
      : handoff ? SUCCESSOR_CORROBORATION_VERSIONS : [1, 2, 5];
    const sourceDb = new Database(DATABASE, `qubit_source_rehearsal_${suffix}`, sourceVersions);
    const successorDb = new Database(receivingDatabase, `qubit_successor_rehearsal_${suffix}`, successorVersions);
    const otherSuccessorDb = pinnedReceiver
      ? new Database(receivingDatabase, `qubit_successor_rehearsal_${suffix}_other`, successorVersions)
      : null;
    const databases = otherSuccessorDb ? [sourceDb, successorDb, otherSuccessorDb] : [sourceDb, successorDb];
    t.after(async () => {
      try {
        await Promise.all(databases.map((db) => db.pool.query(`DROP SCHEMA IF EXISTS ${db.schema} CASCADE`)));
      } finally {
        await Promise.all(databases.map((db) => db.close()));
      }
    });
    const validate = (value: unknown) => new PublicKey(value as string).toBase58();
    const sourceLedger = new Ledger(sourceDb, deployment.sourceConfigId, validate);
    const successorLedger = new Ledger(successorDb, deployment.successorConfigId, validate);
    const otherSuccessorLedger = otherSuccessorDb ? new Ledger(otherSuccessorDb, deployment.successorConfigId, validate) : null;
    await Promise.all(databases.map((db) => db.migrate()));
    if (pinnedReceiver) {
      await assert.rejects(readSuccessorMigrationLedgerId(successorDb, deployment), /not pinned/);
    }
    await Promise.all([
      pinSuccessorReceiptRehearsal(successorDb, deployment),
      sourceLedger.addAsset(SOL_ASSET, "SOL", 9),
      successorLedger.addAsset(SOL_ASSET, "SOL", 9),
    ]);
    if (otherSuccessorDb && otherSuccessorLedger) {
      await pinSuccessorReceiptRehearsal(otherSuccessorDb, deployment);
      await otherSuccessorLedger.addAsset(SOL_ASSET, "SOL", 9);
      const [reviewedLedgerId, otherLedgerId] = await Promise.all([
        readSuccessorMigrationLedgerId(successorDb, deployment),
        readSuccessorMigrationLedgerId(otherSuccessorDb, deployment),
      ]);
      assert.notEqual(reviewedLedgerId, otherLedgerId);
      const writer = fencedWriter ? await readSuccessorMigrationWriter(successorDb, deployment) : undefined;
      const otherWriter = fencedWriter ? await readSuccessorMigrationWriter(otherSuccessorDb, deployment) : undefined;
      await assert.rejects(pinSourceMigrationRehearsal(sourceDb, deployment), /receiving ledger/i);
      await pinSourceMigrationRehearsal(sourceDb, deployment, reviewedLedgerId, writer);
      await pinSourceMigrationRehearsal(sourceDb, deployment, reviewedLedgerId, writer);
      await assert.rejects(
        pinSourceMigrationRehearsal(sourceDb, deployment, otherLedgerId, otherWriter),
        /pinned to a different receiving (ledger|writer)/i,
      );
    } else {
      await pinSourceMigrationRehearsal(sourceDb, deployment);
    }
    const depositAddress = f.vault.receiptAddress(depositNonce, "in").toBase58();
    const deposit = await f.vault.receipt(depositAddress);
    assert.equal(deposit.policy, f.policy);
    assert.equal(deposit.asset, SOL_ASSET);
    assert.equal(deposit.direction, 0);
    await sourceLedger.deposit({
      id: "compatible:source-deposit", owner: f.policy, recipient: f.policy,
      mint: SOL_ASSET, amount: deposit.amount,
    }, depositAddress);
    const receivingWriterDb = fencedWriter ? successorDb : undefined;
    if (creditEvidence) {
      const unpaired = new Database(receivingDatabase, successorDb.schema, SUCCESSOR_FENCED_WRITER_VERSIONS);
      t.after(() => unpaired.close());
      await assert.rejects(checkSourceMigrationReceivingReadiness(sourceDb, unpaired, deployment, command, target),
        /schemas must both use credit evidence/i);
    }
    const signingReview = {
      sourceDomain: f.domain,
      ownerProof: f.vault.proofAddress(f.keyRecord, command.nonce).toBase58(),
      operatorKeyRecord: f.operatorRecord,
      payer: f.payer.publicKey.toBase58(),
    };
    const prepareAdmission = (receiver: Database, reviewedCommand = command, review = signingReview) =>
      prepareReviewedMigrationAdmission(sourceDb, receiver, deployment, f.bank, reviewedCommand, target, review);
    if (receivingWriterDb)
      await assert.rejects(prepareAdmission(receivingWriterDb), /source hold is required/i);
    const hold = await reserveSourceMigration(sourceDb, deployment, f.bank, command, target, receivingWriterDb);
    assert.deepEqual(await sourceLedger.balance(f.policy, SOL_ASSET), {
      privateAtoms: "3000000", reservedAtoms: amount,
    });
    const before = await captureMigrationCustodyBefore(
      f.bank, deployment, command, target, Math.max(hold.observedAbsentSlot, reviewed.finalizedSlot),
    );
    if (receivingWriterDb) {
      assert.deepEqual(
        await checkSourceMigrationReceivingReadiness(sourceDb, receivingWriterDb, deployment, command, target),
        await readSuccessorMigrationWriter(receivingWriterDb, deployment),
      );
      await assert.rejects(prepareAdmission(receivingWriterDb), /finalized migration proof/i);
    }
    const ownerProof = await f.vault.proof(f.keyRecord, command, f.sign(f.user, command));
    let admission: Awaited<ReturnType<typeof prepareAdmission>> | undefined;
    if (receivingWriterDb && otherSuccessorDb) {
      const wrongDomain = Buffer.from(signingReview.sourceDomain);
      wrongDomain[0]! ^= 1;
      await assert.rejects(prepareAdmission(receivingWriterDb, { ...command, amount: "1" }), /plan|conflict/i);
      await assert.rejects(prepareAdmission(receivingWriterDb, command, {
        ...signingReview, sourceDomain: wrongDomain,
      }), /signing domain/i);
      await assert.rejects(prepareAdmission(receivingWriterDb, command, {
        ...signingReview, operatorKeyRecord: f.keyRecord,
      }), /source operator/i);
      await assert.rejects(prepareAdmission(otherSuccessorDb), /different receiving/i);
      const stale = { ...signingReview, minContextSlot: Number(f.bank.svm.getClock().slot) + 1 };
      await assert.rejects(prepareAdmission(receivingWriterDb, command, stale), /observation is.*stale/i);
      const unrelated = { ...command, nonce: randomBytes(32) };
      const unrelatedProof = await f.vault.proof(f.keyRecord, unrelated, f.sign(f.user, unrelated));
      await assert.rejects(prepareAdmission(receivingWriterDb, command, {
        ...signingReview, ownerProof: unrelatedProof.toBase58(),
      }), /proof does not match/i);
      admission = await prepareAdmission(receivingWriterDb);
      assert.equal(admission.receiptAddress, hold.receiptAddress);
      assert.equal(admission.ownerProof, ownerProof.toBase58());
      assert.equal(admission.operatorProof, f.vault.proofAddress(f.operatorRecord, command.nonce).toBase58());
      assert.ok(admission.finalizedSlot >= hold.observedAbsentSlot);
      assert.match(admission.reference, /^[0-9a-f]{64}$/);
      assert.equal((await prepareAdmission(receivingWriterDb)).reference, admission.reference);
      assert.deepEqual(admission.message, quantumMessage(deployment.sourceProgramId, deployment.sourceConfigId, f.domain, command));
    }
    async function publishOperatorProof(vault = f.vault, message = admission?.message) {
      const signature = message ? f.operator.sign(message) : f.sign(f.operator, command);
      if (message) assert.ok(verifyQuantum(f.operator.publicKey, message, signature));
      return vault.proof(f.operatorRecord, command, signature);
    }
    const operatorProof = signingAdmission ? new PublicKey(admission!.operatorProof) : await publishOperatorProof();
    const instruction = migrationInstruction(f.vault, command, ownerProof, operatorProof, target);
    if (admission) {
      assert.equal(migrationInstructionCommitment(instruction), admission.instructionHash);
      const changed = migrationInstruction(f.vault, command, ownerProof, operatorProof, target);
      changed.keys[0] = { ...changed.keys[0]!, isSigner: false };
      assert.notEqual(migrationInstructionCommitment(changed), admission.instructionHash);
      changed.keys[0] = instruction.keys[0]!;
      changed.data[0]! ^= 1;
      assert.notEqual(migrationInstructionCommitment(changed), admission.instructionHash);
    }
    f.bank.svm.warpToSlot(f.bank.svm.getClock().slot + 1n);
    const migrationInstructions = [
      ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }),
      admission?.instruction ?? instruction,
    ];
    const migrate = () => f.submit(migrationInstructions);
    // Capture the balances around the actual signed transaction in the local bank.
    const records = new Map<string, RecordedTransaction>();
    const transactionReads: string[] = [];
    const sourceRpc = {
      ...f.bank,
      async getTransaction(signature: string, options?: GetVersionedTransactionConfig) {
        assert.equal(options?.commitment, "finalized");
        transactionReads.push(signature);
        return records.get(signature) ?? null;
      },
    };
    const witnessRpc = {
      async getGenesisHash() { return f.bank.getGenesisHash(); },
      async getAccountInfoAndContext(key: PublicKey) { return f.bank.getAccountInfoAndContext(key); },
      async getMultipleAccountsInfoAndContext(keys: PublicKey[]) {
        return f.bank.getMultipleAccountsInfoAndContext(keys);
      },
      async getTransaction(signature: string, options?: GetVersionedTransactionConfig) {
        assert.equal(options?.commitment, "finalized");
        return records.get(signature) ?? null;
      },
    };
    const send = f.bank.sendRawTransaction.bind(f.bank);
    const capture = t.mock.method(f.bank, "sendRawTransaction", async (raw: Buffer) => {
      const tx = Transaction.from(raw);
      const message = tx.compileMessage();
      const balances = async () => (await f.bank.getMultipleAccountsInfo(message.accountKeys))
        .map((account) => account?.lamports ?? 0);
      const slot = Number(f.bank.svm.getClock().slot);
      const preBalances = await balances();
      const signature = await send(raw);
      const postBalances = await balances();
      const total = (values: number[]) => values.reduce((sum, value) => sum + value, 0);
      records.set(signature, {
        slot, version: "legacy",
        transaction: { message, signatures: tx.signatures.map(({ signature }) => encode58(signature!)) },
        meta: { err: null, fee: total(preBalances) - total(postBalances), preBalances, postBalances },
      });
      return signature;
    });
    const unrelatedLamports = 1_000;
    const stagedSignatures = async () => (await sourceDb.pool.query<{ signature: string }>(
      "SELECT signature FROM source_migration_submission_attempts WHERE receipt_address=$1 ORDER BY signature",
      [hold.receiptAddress],
    )).rows.map(({ signature }) => signature);
    const [migrationSignature, migrationCu, unrelatedSignature] = await (async () => {
      try {
        let signature: string;
        if (handoff) {
          const settleUnrecorded = settleSourceMigration(sourceDb, deployment, sourceRpc, command, target, 0, undefined, witnessRpc);
          if (signingAdmission) assert.equal(await settleUnrecorded, null);
          else await assert.rejects(settleUnrecorded, /record a signed migration transaction/i);
          const receiptPda = new PublicKey(hold.receiptAddress);
          const prefundLamports = await f.bank.getMinimumBalanceForRentExemption(0);
          assert.ok(prefundLamports > 0);
          await f.submit([SystemProgram.transfer({
            fromPubkey: f.payer.publicKey, toPubkey: receiptPda, lamports: prefundLamports,
          })]);
          const placeholder = await f.connection.getAccountInfo(receiptPda);
          assert.ok(placeholder);
          assert.ok(placeholder.owner.equals(SystemProgram.programId));
          assert.equal(placeholder.data.length, 0);
          assert.equal(placeholder.lamports, prefundLamports);
          f.bank.expireBlockhash();
          const block = await f.bank.getLatestBlockhash();
          const signAttempt = (microLamports: number, reviewedInstruction = migrationInstructions[1]!) => {
            const tx = new Transaction({
              feePayer: f.payer.publicKey, recentBlockhash: block.blockhash,
            }).add(ComputeBudgetProgram.setComputeUnitPrice({ microLamports }), migrationInstructions[0]!, reviewedInstruction);
            tx.sign(f.payer);
            return { raw: tx.serialize(), signature: encode58(tx.signature!) };
          };
          const abandoned = signAttempt(1);
          const broadcast = signAttempt(2);
          assert.notEqual(abandoned.signature, broadcast.signature);
          const stage = (bytes: Uint8Array) =>
            recordSourceMigrationSubmission(sourceDb, deployment, f.bank, command, target, bytes, receivingWriterDb);
          const broadcastStaged = async () => (await stagedSignatures()).includes(broadcast.signature);
          if (signingAdmission && receivingWriterDb && otherSuccessorDb) {
            const journal = (bytes: Uint8Array, receiver = receivingWriterDb, review = signingReview) =>
              recordSourceMigrationSigningAdmission(sourceDb, receiver, deployment, f.bank, command, target, review, bytes);
            assert.equal(await f.connection.getAccountInfo(operatorProof, "finalized"), null);
            await assert.rejects(stage(broadcast.raw), /exact durable signing admission/i);
            await assert.rejects(journal(broadcast.raw, otherSuccessorDb), /different receiving/i);
            const stale = { ...signingReview, minContextSlot: Number(f.bank.svm.getClock().slot) + 1 };
            await assert.rejects(journal(broadcast.raw, receivingWriterDb, stale), /observation is.*stale/i);
            const changed = migrationInstruction(f.vault, command, ownerProof, operatorProof, target);
            changed.data[0]! ^= 1;
            await assert.rejects(journal(signAttempt(2, changed).raw), /signed migration instruction differs/i);
            assert.equal((await sourceDb.pool.query("SELECT 1 FROM source_migration_signing_admissions")).rowCount, 0);

            if (!unstaged) {
              await expectMigrationCommitFault(sourceDb, "aborted", () => journal(broadcast.raw));
              assert.equal((await sourceDb.pool.query("SELECT 1 FROM source_migration_signing_admissions")).rowCount, 0);
              await expectMigrationCommitFault(sourceDb, "lost", () => journal(broadcast.raw));
              assert.equal((await sourceDb.pool.query("SELECT 1 FROM source_migration_signing_admissions")).rowCount, 1);
              assert.equal(await f.connection.getAccountInfo(operatorProof, "finalized"), null);
            }

            const recorded = await journal(broadcast.raw);
            assert.equal(recorded.signature, broadcast.signature);
            assert.equal(recorded.receiptAddress, hold.receiptAddress);
            assert.equal(recorded.wireHash, hash(broadcast.raw).toString("hex"));
            assert.deepEqual(recorded.message, admission?.message);
            assert.equal(recorded.operatorProof, operatorProof.toBase58());
            assert.deepEqual(await journal(broadcast.raw), recorded);
            await assert.rejects(stage(broadcast.raw), /finalized migration proof/i);
            await assert.rejects(stage(abandoned.raw), /exact durable signing admission/i);
            await journal(abandoned.raw);
            assert.equal((await sourceDb.pool.query("SELECT 1 FROM source_migration_signing_admissions")).rowCount, 2);

            // Keep the already signed migration blockhash usable during the separate proof uploads.
            const publishingVault = new QuantumVault(
              f.connection, deployment.sourceProgramId, deployment.sourceConfigId, f.payer.publicKey.toBase58(),
              async (instructions, extra = []) => {
                const tx = new Transaction({ feePayer: f.payer.publicKey, recentBlockhash: block.blockhash }).add(...instructions);
                tx.sign(f.payer, ...extra);
                return f.bank.sendRawTransaction(tx.serialize());
              },
            );
            assert.ok((await publishOperatorProof(publishingVault, recorded.message)).equals(operatorProof));
            await assert.rejects(stage(signAttempt(3).raw), /exact durable signing admission/i);
            if (!unstaged) {
              await expectMigrationCommitFault(sourceDb, "aborted", () => stage(broadcast.raw));
              assert.equal(await broadcastStaged(), false);
            }
          }
          if (unstaged) {
            assert.deepEqual(await stagedSignatures(), []);
            const beforeReads = transactionReads.length;
            assert.deepEqual(await resumeSourceMigration(sourceDb, sourceRpc, hold.receiptAddress, 0, witnessRpc), {
              state: "reserved", hold, reason: "awaiting_submission",
            });
            assert.equal(transactionReads.length, beforeReads);
            signature = await f.bank.sendRawTransaction(broadcast.raw);
            assert.equal(signature, broadcast.signature);
            await assert.rejects(stage(broadcast.raw), /receipt already exists/i);
            assert.deepEqual(await stagedSignatures(), []);
          } else {
            const stagedDuringRead = await resumeSourceMigration(sourceDb, {
              ...sourceRpc,
              async getMultipleAccountsInfoAndContext(keys: PublicKey[]) {
                assert.equal(keys.length, 2, "The hold initially has no submission attempts");
                assert.equal(
                  await recordSourceMigrationSubmission(
                    sourceDb, deployment, f.bank, command, target, abandoned.raw, receivingWriterDb,
                  ),
                  abandoned.signature,
                );
                return f.bank.getMultipleAccountsInfoAndContext(keys);
              },
            }, hold.receiptAddress, 0, witnessRpc);
            assert.ok(stagedDuringRead?.state === "reserved");
            assert.equal(stagedDuringRead.reason, "awaiting_finality");
            if (signingAdmission) {
              await expectMigrationCommitFault(sourceDb, "lost", () => stage(broadcast.raw));
              assert.equal(await broadcastStaged(), true);
              await expectMigrationCommitFault(sourceDb, "aborted", () => stage(broadcast.raw));
              assert.equal(await broadcastStaged(), true);
            }
            for (const attempt of [abandoned, broadcast, abandoned]) {
              assert.equal(
                await recordSourceMigrationSubmission(
                  sourceDb, deployment, f.bank, command, target, attempt.raw, receivingWriterDb,
                ),
                attempt.signature,
              );
            }
            const expected = [abandoned.signature, broadcast.signature].sort();
            assert.deepEqual(await stagedSignatures(), expected);
            const clock = f.bank.svm.getClock();
            assert.ok(clock.slot > BigInt(hold.observedAbsentSlot));
            assert.ok(clock.unixTimestamp < BigInt(command.expiresAt));
            const beforeReads = transactionReads.length;
            const pending = await resumeSourceMigration(sourceDb, sourceRpc, hold.receiptAddress, 0, witnessRpc);
            assert.ok(pending?.state === "reserved");
            assert.equal(pending.reason, "awaiting_finality");
            assert.deepEqual(pending.hold, hold);
            assert.deepEqual(transactionReads.slice(beforeReads).sort(), expected);
            if (receivingWriterDb)
              await checkSourceMigrationReceivingReadiness(sourceDb, receivingWriterDb, deployment, command, target);
            signature = await f.bank.sendRawTransaction(broadcast.raw);
            assert.equal(signature, broadcast.signature);
          }
          assert.equal(records.has(abandoned.signature), false);
        } else {
          signature = await migrate();
        }
        const computeUnits = f.bank.computeUnits.at(-1);
        f.bank.svm.warpToSlot(f.bank.svm.getClock().slot + 1n);
        const separate = await f.submit([SystemProgram.transfer({
          fromPubkey: f.payer.publicKey,
          toPubkey: successor.solPool(),
          lamports: unrelatedLamports,
        })]);
        return [signature, computeUnits, separate] as const;
      } finally {
        capture.mock.restore();
      }
    })();
    const migration = records.get(migrationSignature);
    assert.ok(migration);
    if (receivingWriterDb)
      await assert.rejects(prepareAdmission(receivingWriterDb), /receipt already exists|already been debited/i);
    if (handoff) {
      const receiptIndex = migration.transaction.message.accountKeys.findIndex(
        (account) => account.toBase58() === hold.receiptAddress,
      );
      assert.notEqual(receiptIndex, -1);
      assert.ok(migration.meta!.preBalances[receiptIndex]! > 0);
    }
    const receiptSlot = Number(f.bank.svm.getClock().slot);
    await assert.rejects(
      verifyMigrationCustodyTransfer(f.bank, deployment, command, target, before),
      /Finalized custody deltas differ/,
    );
    let creditReads = 0;
    let witnessCreditReads = 0;
    const creditAccounts = [
      successor.program, programDataAddress, successor.config, new PublicKey(policy),
      new PublicKey(keyRecord), new PublicKey(operatorRecord), successor.solPool(),
      new PublicKey(hold.receiptAddress),
    ];
    let primaryCreditObservation: Awaited<ReturnType<typeof f.bank.getMultipleAccountsInfoAndContext>> | undefined;
    const assertCreditRequest = (keys: PublicKey[], options?: GetMultipleAccountsConfig | string) => {
      assert.deepEqual(keys, creditAccounts);
      assert.ok(options && typeof options === "object");
      assert.equal(options.commitment, "finalized");
      assert.equal(options.minContextSlot, receiptSlot);
    };
    const creditRpc = {
      async getGenesisHash() {
        creditReads++;
        return f.bank.getGenesisHash();
      },
      async getMultipleAccountsInfoAndContext(
        keys: PublicKey[],
        options?: GetMultipleAccountsConfig | string,
      ) {
        creditReads++;
        assertCreditRequest(keys, options);
        return primaryCreditObservation ?? f.bank.getMultipleAccountsInfoAndContext(keys);
      },
    };
    const successorWitnessRpc = {
      async getGenesisHash() {
        witnessCreditReads++;
        return f.bank.getGenesisHash();
      },
      async getMultipleAccountsInfoAndContext(keys: PublicKey[], options?: GetMultipleAccountsConfig | string) {
        witnessCreditReads++;
        assertCreditRequest(keys, options);
        return f.bank.getMultipleAccountsInfoAndContext(keys);
      },
    };
    const successorWitness = handoff ? successorWitnessRpc : undefined;
    await assert.rejects(creditReviewedMigrationSuccessor(
      sourceDb, successorDb, deployment, creditRpc, command, target, review, 0, successorWitness,
    ), /source migration debit must be committed/);
    if (handoff) {
      assert.deepEqual(await resumeReviewedSuccessorByReceipt(
        sourceDb, successorDb, creditRpc, successorWitnessRpc, hold.receiptAddress, { suite: 1, review },
      ), { state: "awaiting_source" });
      assert.deepEqual(await resumeReviewedSuccessorByReceipt(
        sourceDb, successorDb, creditRpc, successorWitnessRpc, Keypair.generate().publicKey.toBase58(),
        { suite: 1, review },
      ), { state: "not_found" });
    }
    assert.equal(creditReads, 0);
    assert.equal(witnessCreditReads, 0);
    assert.deepEqual(await successorLedger.balance(policy, SOL_ASSET), {
      privateAtoms: "0", reservedAtoms: "0",
    });
    const resumedSource = new Database(DATABASE, sourceDb.schema, sourceDb.migrationVersions);
    const resumedSuccessor = new Database(receivingDatabase, successorDb.schema, successorDb.migrationVersions);
    t.after(() => Promise.all([resumedSource.close(), resumedSuccessor.close()]));
    const upgraded = handoff ? null : new Database(DATABASE, sourceDb.schema, [...sourceDb.migrationVersions, 10]);
    if (upgraded) {
      t.after(() => upgraded.close());
      await assert.rejects(upgraded.migrate(), /Resolve open source migration holds/);
    }
    if (handoff) {
      const beforeReads = transactionReads.length;
      await assert.rejects(
        settleSourceMigration(resumedSource, deployment, sourceRpc, command, target, receiptSlot, unrelatedSignature, witnessRpc),
        /signature has not been recorded/,
      );
      assert.equal(transactionReads.length, beforeReads);
      await assert.rejects(sourceDb.pool.query(
        `INSERT INTO source_migration_outcomes (receipt_address, finalized_slot, outcome, transaction_custody, corroborated_slot)
         VALUES ($1, $2, 'debited', $3, $2)`, [hold.receiptAddress, receiptSlot, { signature: unrelatedSignature }],
      ), { code: "23503" });
      await assert.rejects(resumeSourceMigration(resumedSource, {
        ...sourceRpc,
        async getTransaction() { throw new Error("Fixture RPC temporarily unavailable."); },
      }, hold.receiptAddress, receiptSlot, witnessRpc), /temporarily unavailable/);
      await assert.rejects(resumeSourceMigration(resumedSource, {
        ...sourceRpc,
        async getMultipleAccountsInfoAndContext(keys: PublicKey[]) {
          const result = await f.bank.getMultipleAccountsInfoAndContext(keys);
          if (unstaged && keys.length === 2) return result;
          assert.equal(keys.length, 3, "A missing receipt after finalized execution must not trigger expiry");
          return { context: result.context, value: [null, ...result.value.slice(1)] };
        },
      }, hold.receiptAddress, receiptSlot, witnessRpc), /succeeded but its required receipt is missing/);
      if (unstaged) {
        const noArchive = async () => null;
        const pending = await resumeSourceMigration(
          resumedSource, { ...sourceRpc, getTransaction: noArchive }, hold.receiptAddress, receiptSlot,
          { ...witnessRpc, getTransaction: noArchive },
        );
        assert.deepEqual(pending, { state: "reserved", hold, reason: "receipt_needs_verification" });
        await assert.rejects(resumeSourceMigration(resumedSource, sourceRpc, hold.receiptAddress, receiptSlot, {
          ...witnessRpc,
          async getMultipleAccountsInfoAndContext(keys: PublicKey[]) {
            const result = await f.bank.getMultipleAccountsInfoAndContext(keys);
            if (keys.length === 2) return result;
            assert.deepEqual(keys, [new PublicKey(hold.receiptAddress), ownerProof, operatorProof]);
            return { context: result.context, value: [result.value[0]!, result.value[1]!, null] };
          },
        }), /finalized migration proof/i);
        await expectMigrationCommitFault(resumedSource, "aborted", () =>
          resumeSourceMigration(resumedSource, sourceRpc, hold.receiptAddress, receiptSlot, witnessRpc));
        assert.deepEqual(await stagedSignatures(), []);
        assert.equal(await readSettledSourceMigration(resumedSource, deployment, command, target), null);
      }
    } else {
      await assert.rejects(
        settleSourceMigration(sourceDb, deployment, sourceRpc, command, target, receiptSlot),
        /migration transaction signature is required/,
      );
      assert.equal(
        await settleSourceMigration(sourceDb, deployment, sourceRpc, command, target, receiptSlot, encode58(randomBytes(64))),
        null,
      );
      await assert.rejects(
        settleSourceMigration(sourceDb, deployment, sourceRpc, command, target, receiptSlot, unrelatedSignature),
      );
    }
    assert.deepEqual(await sourceLedger.balance(f.policy, SOL_ASSET), {
      privateAtoms: "3000000", reservedAtoms: amount,
    });
    let debit: SourceMigrationHold | null;
    if (handoff) {
      const proofAccounts = [
        hold.receiptAddress, ownerProof.toBase58(), operatorProof.toBase58(),
      ];
      const witnessRecords = new Map<string, RecordedTransaction>();
      const expiryReceipt = unstaged ? hold.receiptAddress : undefined;
      const [rpc, witness] = await Promise.all([
        serveMigrationEvidence(t, f.bank, records, proofAccounts, receiptSlot, undefined, expiryReceipt),
        serveMigrationEvidence(t, f.bank, witnessRecords, proofAccounts, receiptSlot, undefined, expiryReceipt),
      ]);
      const resume = (receipt = hold.receiptAddress, databaseUrl = DATABASE) => runChild(process.execPath, [
        recoveryCli, "--schema", sourceDb.schema, "--receipt", receipt,
        ...receiverFlags,
        "--min-context-slot", String(receiptSlot),
      ], { env: {
        DATABASE_URL: databaseUrl, MIGRATION_RPC_URL: rpc.url, MIGRATION_WITNESS_RPC_URL: witness.url,
      }, timeout: 20_000 });
      const unknown = await resume(programDataAddress.toBase58());
      assert.deepEqual(JSON.parse(unknown.stdout), { state: "not_found" });
      assert.equal(unknown.stderr, "");
      const mixedSchemas = new URL(DATABASE);
      mixedSchemas.searchParams.set("options", `-c search_path=${sourceDb.schema},public`);
      await assert.rejects(resume(hold.receiptAddress, mixedSchemas.toString()), { code: 1 });
      assert.equal(rpc.requests.length, 0, "Invalid or unknown ledger queries should not reach RPC");
      assert.equal(witness.requests.length, 0);

      await assert.rejects(resume(), { code: 1 });
      assert.ok(rpc.requests.includes("getTransaction"));
      assert.ok(witness.requests.includes("getTransaction"));
      assert.equal(await readSettledSourceMigration(resumedSource, deployment, command, target), null);
      assert.deepEqual(await sourceLedger.balance(f.policy, SOL_ASSET), { privateAtoms: "3000000", reservedAtoms: amount });
      if (unstaged) assert.deepEqual(await stagedSignatures(), []);
      rpc.requests.length = 0;
      witness.requests.length = 0;
      witnessRecords.set(migrationSignature, migration);

      debit = { ...hold, finalizedSlot: receiptSlot };
      const expected = { state: "debited", hold: debit };
      const initial = await resume();
      assert.deepEqual(JSON.parse(initial.stdout), expected);
      assert.equal(initial.stderr, "");
      for (const provider of [rpc, witness]) {
        assert.ok(provider.requests.includes("getTransaction"));
        assert.equal(provider.requests.filter((method) => method === "getMultipleAccounts").length, unstaged ? 2 : 1);
      }
      if (unstaged) assert.deepEqual(await stagedSignatures(), [migrationSignature]);
      const settlementRequests = [rpc.requests.slice(), witness.requests.slice()];
      const replay = await resume();
      assert.deepEqual(JSON.parse(replay.stdout), expected);
      assert.equal(replay.stderr, "");
      assert.deepEqual([rpc.requests, witness.requests], settlementRequests, "A terminal replay should not need RPC");
      const { rows } = await sourceDb.pool.query(
        "SELECT corroborated_slot FROM source_migration_outcomes WHERE receipt_address=$1", [hold.receiptAddress],
      );
      assert.deepEqual(rows, [{ corroborated_slot: String(receiptSlot) }]);
    } else {
      debit = await settleSourceMigration(sourceDb, deployment, sourceRpc, command, target, receiptSlot, migrationSignature);
    }
    const { rows: [recorded] } = await sourceDb.pool.query(
      `SELECT h.custody_baseline, o.custody_result, o.transaction_custody FROM source_migration_holds h
       JOIN source_migration_outcomes o USING (receipt_address) WHERE h.receipt_address=$1`,
      [hold.receiptAddress],
    );
    assert.deepEqual(recorded.custody_baseline, before);
    assert.equal(recorded.custody_result, null);
    assert.equal(recorded.transaction_custody.signature, migrationSignature);
    assert.equal(recorded.transaction_custody.transactionSlot, migration.slot);
    assert.equal(recorded.transaction_custody.receiptSlot, receiptSlot);
    assert.equal(recorded.transaction_custody.receiptAddress, hold.receiptAddress);
    assert.deepEqual(recorded.transaction_custody.source, {
      address: before.source.address,
      beforeAtoms: before.source.atoms,
      afterAtoms: (BigInt(before.source.atoms) - BigInt(amount)).toString(),
    });
    assert.deepEqual(recorded.transaction_custody.successor, {
      address: before.successor.address,
      beforeAtoms: before.successor.atoms,
      afterAtoms: (BigInt(before.successor.atoms) + BigInt(amount)).toString(),
    });
    assert.deepEqual(await settleSourceMigration(
      resumedSource, deployment, f.bank, command, target, receiptSlot, migrationSignature,
    ), debit);
    await assert.rejects(
      settleSourceMigration(resumedSource, deployment, f.bank, command, target, receiptSlot, unrelatedSignature),
      /retry signature differs/,
    );
    const creditSuccessor = () => creditReviewedMigrationSuccessor(
      resumedSource, resumedSuccessor, deployment, creditRpc, command, target, review, 0, successorWitness,
    );
    const rejectOtherReceiver = async () => {
      assert.ok(otherSuccessorDb && otherSuccessorLedger);
      const reads = [creditReads, witnessCreditReads];
      await assert.rejects(creditReviewedMigrationSuccessor(
        resumedSource, otherSuccessorDb, deployment, creditRpc, command, target, review, 0, successorWitnessRpc,
      ), /pinned to a different receiving ledger/i);
      await assert.rejects(resumeReviewedSuccessorByReceipt(
        resumedSource, otherSuccessorDb, creditRpc, successorWitnessRpc, hold.receiptAddress, { suite: 1, review },
      ), /pinned to a different receiving ledger/i);
      assert.deepEqual([creditReads, witnessCreditReads], reads);
      assert.deepEqual(await otherSuccessorLedger.balance(policy, SOL_ASSET), {
        privateAtoms: "0", reservedAtoms: "0",
      });
    };
    if (handoff) {
      if (pinnedReceiver) {
        await rejectOtherReceiver();
        const legacyReceiver = new Database(receivingDatabase, successorDb.schema, SUCCESSOR_CORROBORATION_VERSIONS);
        t.after(() => legacyReceiver.close());
        await assert.rejects(resumeReviewedSuccessorByReceipt(
          resumedSource, legacyReceiver, creditRpc, successorWitnessRpc, hold.receiptAddress, { suite: 1, review },
        ), /must both use receiving-ledger pinning/);
      }
      await assert.rejects(creditSuccessorReceipt(resumedSuccessor, deployment, {
        getGenesisHash: creditRpc.getGenesisHash,
        async getAccountInfoAndContext(key: PublicKey) {
          creditReads++;
          return f.bank.getAccountInfoAndContext(key);
        },
      }, command, target), /corroborat|reviewed successor|version 13/i);
      await assert.rejects(creditReviewedMigrationSuccessor(
        resumedSource, resumedSuccessor, deployment, creditRpc, command, target, review,
      ), /witness|independent RPC/i);
      await assert.rejects(resumeReviewedSuccessorByReceipt(
        resumedSource, resumedSuccessor, creditRpc, successorWitnessRpc, hold.receiptAddress, { suite: 2, review },
      ), /suite differs from the stored target/);
      assert.equal(creditReads, 0);
      assert.equal(witnessCreditReads, 0);
      assert.deepEqual(await successorLedger.balance(policy, SOL_ASSET), {
        privateAtoms: "0", reservedAtoms: "0",
      });

      primaryCreditObservation = await f.bank.getMultipleAccountsInfoAndContext(creditAccounts);
      assert.equal(primaryCreditObservation.context.slot, receiptSlot);
      f.bank.svm.warpToSlot(BigInt(receiptSlot + 1));
      const hideReceipt = (rpc: typeof successorWitnessRpc) => ({
        ...rpc,
        async getMultipleAccountsInfoAndContext(keys: PublicKey[], options?: GetMultipleAccountsConfig | string) {
          const observed = await rpc.getMultipleAccountsInfoAndContext(keys, options);
          return { context: observed.context, value: [...observed.value.slice(0, -1), null] };
        },
      });
      assert.deepEqual(await resumeReviewedSuccessorByReceipt(
        resumedSource, resumedSuccessor, hideReceipt(creditRpc), hideReceipt(successorWitnessRpc),
        hold.receiptAddress, { suite: 1, review },
      ), { state: "awaiting_successor" });
      for (const receiptPresent of [false, true]) {
        await assert.rejects(creditReviewedMigrationSuccessor(
          resumedSource, resumedSuccessor, deployment, creditRpc, command, target, review, 0, {
            ...successorWitnessRpc,
            async getMultipleAccountsInfoAndContext(keys, options) {
              const observed = await successorWitnessRpc.getMultipleAccountsInfoAndContext(keys, options);
              const receipt = observed.value.at(-1);
              assert.ok(receipt);
              const data = Buffer.from(receipt.data);
              data[data.length - 1] = data[data.length - 1]! ^ 1;
              return {
                context: observed.context,
                value: [...observed.value.slice(0, -1), receiptPresent ? { ...receipt, data } : null],
              };
            },
          },
        ), /receipt/i);
        assert.deepEqual(await successorLedger.balance(policy, SOL_ASSET), {
          privateAtoms: "0", reservedAtoms: "0",
        });
      }
    }
    await assert.rejects(creditReviewedMigrationSuccessor(
      resumedSource, resumedSuccessor, deployment, creditRpc, command, target,
      { ...review, operatorFingerprint: keyFingerprint(f.operator.publicKey) }, 0, successorWitness,
    ), /operator key fingerprint/);
    assert.deepEqual(await successorLedger.balance(policy, SOL_ASSET), {
      privateAtoms: "0", reservedAtoms: "0",
    });
    const beforeCreditReads = creditReads;
    const beforeWitnessReads = witnessCreditReads;
    const durableOutcomes = async () => (await sourceDb.pool.query<{
      permit_id: string; attempt_id: string; attempt_number: string; outcome: string;
      receiver_plan_hash: string; receiver_evidence_hash: string | null;
    }>(
      `SELECT p.permit_id,a.attempt_id,a.attempt_number,a.receiver_plan_hash,o.outcome,o.receiver_evidence_hash
         FROM source_migration_successor_credit_permits p
         JOIN source_migration_successor_credit_attempts a USING (permit_id)
         LEFT JOIN source_migration_successor_credit_outcomes o USING (permit_id,attempt_number)
        WHERE p.receipt_address=$1 ORDER BY a.attempt_number`, [hold.receiptAddress],
    )).rows;
    if (creditEvidence) {
      await successorDb.pool.query(`
        CREATE FUNCTION reject_receiving_credit_fixture() RETURNS trigger LANGUAGE plpgsql
        AS $$ BEGIN RAISE EXCEPTION 'fixture refused to post the receiver journal'; END $$;
        CREATE TRIGGER reject_receiving_credit_fixture BEFORE INSERT ON journal
        FOR EACH ROW EXECUTE FUNCTION reject_receiving_credit_fixture();
      `);
      try {
        await assert.rejects(creditSuccessor(), /fixture refused to post the receiver journal/);
      } finally {
        await successorDb.pool.query("DROP TRIGGER reject_receiving_credit_fixture ON journal");
      }
      const [rolledBack] = await durableOutcomes();
      assert.equal(rolledBack?.attempt_number, "1");
      assert.equal(rolledBack?.outcome, "rolled_back");
      assert.equal(rolledBack?.receiver_evidence_hash, null);
      assert.deepEqual(await successorLedger.balance(policy, SOL_ASSET), { privateAtoms: "0", reservedAtoms: "0" });

      await expectMigrationCommitFault(resumedSuccessor, "lost", creditSuccessor, "INSERT INTO successor_receipt_credits");
      const [prior, committed] = await durableOutcomes();
      assert.deepEqual(prior, rolledBack);
      assert.equal(committed?.attempt_number, "2");
      assert.equal(committed?.permit_id, rolledBack?.permit_id);
      assert.equal(committed?.outcome, null);
      assert.notEqual(committed?.attempt_id, rolledBack?.attempt_id);
      assert.match(committed?.receiver_plan_hash ?? "", /^[a-f0-9]{64}$/);
      assert.deepEqual((await successorDb.pool.query(
        "SELECT source_writer_attempt_id FROM successor_receipt_credits WHERE receipt_address=$1", [hold.receiptAddress],
      )).rows, [{ source_writer_attempt_id: committed?.attempt_id }]);
      assert.deepEqual(await successorLedger.balance(policy, SOL_ASSET), { privateAtoms: amount, reservedAtoms: "0" });

      const { rows: [original] } = await successorDb.pool.query(
        "SELECT binding_evidence_hash FROM successor_receipt_credits WHERE receipt_address=$1", [hold.receiptAddress],
      );
      await successorDb.pool.query("ALTER TABLE successor_receipt_credits DISABLE TRIGGER immutable_successor_receipt_credits");
      try {
        await successorDb.pool.query("UPDATE successor_receipt_credits SET binding_evidence_hash=$2 WHERE receipt_address=$1",
          [hold.receiptAddress, "0".repeat(64)]);
        await assert.rejects(creditSuccessor(), /differs from the approved receiving plan/);
        assert.deepEqual(await durableOutcomes(), [prior, committed]);
      } finally {
        await successorDb.pool.query("UPDATE successor_receipt_credits SET binding_evidence_hash=$2 WHERE receipt_address=$1",
          [hold.receiptAddress, original.binding_evidence_hash]);
        await successorDb.pool.query("ALTER TABLE successor_receipt_credits ENABLE TRIGGER immutable_successor_receipt_credits");
      }

      const sourceOutcomeInsert = "INSERT INTO source_migration_successor_credit_outcomes";
      await expectMigrationCommitFault(resumedSource, "aborted", creditSuccessor, sourceOutcomeInsert);
      assert.deepEqual(await durableOutcomes(), [prior, committed]);

      // The rollback writer sees a pre-confirmation snapshot. Its attempt must
      // still conflict with the positive outcome committed by the other writer.
      assert.ok(committed);
      let permitRead!: () => void;
      const staleSnapshot = new Promise<void>((ready) => { permitRead = ready; });
      let outcomeCommitted!: () => void;
      const positiveCommit = new Promise<void>((ready) => { outcomeCommitted = ready; });
      const rollback = assert.rejects(sourceDb.atomic(async (tx) => {
        await tx.query("SELECT 1 FROM source_migration_successor_credit_outcomes WHERE permit_id=$1", [committed.permit_id]);
        permitRead();
        await positiveCommit;
        await recordSuccessorCreditRollback(tx, committed.permit_id, committed.attempt_id, true);
      }, { requireCommitAcknowledgement: true }), /conflicts with the recorded attempt outcome/);
      await staleSnapshot;
      try {
        await expectMigrationCommitFault(resumedSource, "lost", creditSuccessor, sourceOutcomeInsert);
      } finally {
        outcomeCommitted();
        await rollback;
      }
      const [old, confirmed] = await durableOutcomes();
      assert.ok(confirmed);
      assert.deepEqual(old, rolledBack);
      assert.equal(confirmed.attempt_id, committed?.attempt_id);
      assert.equal(confirmed.outcome, "credited");
      assert.match(confirmed.receiver_evidence_hash!, /^[a-f0-9]{64}$/);
      await expectMigrationCommitFault(resumedSource, "aborted", creditSuccessor);
      assert.deepEqual(await durableOutcomes(), [old, confirmed]);
    }
    let credit: SuccessorReceiptCredit | null;
    let retriedCredit: SuccessorReceiptCredit | null;
    if (handoff) {
      const accounts = creditAccounts.map((key) => key.toBase58());
      const serveReceivingBank = (rpc: typeof creditRpc) => serveMigrationEvidence(t, {
        getGenesisHash: rpc.getGenesisHash,
        getMultipleAccountsInfoAndContext: (keys) => rpc.getMultipleAccountsInfoAndContext(
          keys, { commitment: "finalized", minContextSlot: receiptSlot },
        ),
      }, new Map(), accounts, receiptSlot);
      const [firstProvider, secondProvider] = await Promise.all([
        serveReceivingBank(creditRpc), serveReceivingBank(successorWitnessRpc),
      ]);
      const directory = await mkdtemp(join(tmpdir(), "qubit-successor-review-"));
      t.after(() => rm(directory, { recursive: true, force: true }));
      const reviewFile = join(directory, "review.json");
      await writeFile(reviewFile, JSON.stringify({
        version: 1,
        suite: "ml-dsa-44",
        review: {
          ...review,
          domain: Buffer.from(review.domain).toString("hex"),
          operatorFingerprint: Buffer.from(review.operatorFingerprint).toString("hex"),
        },
      }), { mode: 0o600 });
      const creditFromOperator = async (receipt = hold.receiptAddress) => {
        const { stdout, stderr } = await runChild(process.execPath, [
          successorCli, "--source-schema", sourceDb.schema, "--successor-schema", successorDb.schema,
          ...receiverFlags,
          "--receipt", receipt, "--review-file", reviewFile, "--min-context-slot", String(receiptSlot),
        ], { env: {
          DATABASE_URL: DATABASE, MIGRATION_RPC_URL: firstProvider.url, MIGRATION_WITNESS_RPC_URL: secondProvider.url,
          ...(fencedWriter ? { SUCCESSOR_DATABASE_URL: receivingDatabase } : {}),
        }, timeout: 20_000 });
        assert.equal(stderr, "");
        return JSON.parse(stdout) as { state: string; credit?: SuccessorReceiptCredit };
      };
      assert.deepEqual(await creditFromOperator(programDataAddress.toBase58()), { state: "not_found" });
      assert.equal(firstProvider.requests.length + secondProvider.requests.length, 0);
      // Fenced recovery may reject an attempt while its predecessor holds the source permit.
      const results = fencedWriter
        ? [await creditFromOperator(), await creditFromOperator()]
        : await Promise.all([creditFromOperator(), creditFromOperator()]);
      const [first, retry] = results.map((result) => {
        assert.ok(result.state === "credited" && result.credit);
        return result.credit;
      });
      credit = first!;
      retriedCredit = retry!;
      const observed = [firstProvider.requests.slice(), secondProvider.requests.slice()];
      for (const requests of observed) {
        if (creditEvidence) assert.deepEqual(requests, []);
        else assert.ok(requests.includes("getMultipleAccounts"));
      }
      assert.deepEqual(await creditFromOperator(), { state: "credited", credit });
      assert.deepEqual([firstProvider.requests, secondProvider.requests], observed);
    } else {
      [credit, retriedCredit] = await Promise.all([creditSuccessor(), creditSuccessor()]);
    }
    assert.equal(debit?.receiptAddress, hold.receiptAddress);
    assert.equal(credit?.receiptAddress, hold.receiptAddress);
    assert.equal(credit?.successorPolicy, policy);
    assert.deepEqual(retriedCredit, credit);
    assert.deepEqual(await creditSuccessor(), credit);
    if (handoff) {
      if (pinnedReceiver) {
        await rejectOtherReceiver();
        const ledgerId = await readSuccessorMigrationLedgerId(successorDb, deployment);
        const sourcePin = await sourceDb.pool.query(
          "SELECT successor_ledger_id FROM source_migration_holds WHERE receipt_address=$1", [hold.receiptAddress],
        );
        const receiverPin = await successorDb.pool.query(
          "SELECT successor_ledger_id FROM successor_receipt_credits WHERE receipt_address=$1", [hold.receiptAddress],
        );
        assert.deepEqual(sourcePin.rows, [{ successor_ledger_id: ledgerId }]);
        assert.deepEqual(receiverPin.rows, sourcePin.rows);
      }
      assert.ok(creditReads > beforeCreditReads);
      assert.ok(witnessCreditReads > beforeWitnessReads);
      const offline = {
        async getGenesisHash() { assert.fail("Replayed credit must be read from the ledger"); },
        async getMultipleAccountsInfoAndContext() { assert.fail("Replayed credit must be read from the ledger"); },
      };
      assert.deepEqual(await resumeReviewedSuccessorByReceipt(
        resumedSource, resumedSuccessor, offline, { ...offline }, hold.receiptAddress, { suite: 1, review },
      ), { state: "credited", credit });
      const { rows } = await resumedSuccessor.pool.query(
        `SELECT finalized_slot, corroborated_slot, source_debit_slot
         FROM successor_receipt_credits WHERE receipt_address=$1`, [hold.receiptAddress],
      );
      assert.deepEqual(rows, [{
        finalized_slot: String(receiptSlot),
        corroborated_slot: String(receiptSlot + 1),
        source_debit_slot: String(receiptSlot),
      }]);
    }
    assert.deepEqual(await successorLedger.balance(policy, SOL_ASSET), {
      privateAtoms: amount, reservedAtoms: "0",
    });
    if (fencedWriter) {
      assert.ok(credit);
      const { rows: permits } = await sourceDb.pool.query(
        "SELECT permit_id, evidence_hash FROM source_migration_successor_credit_permits WHERE receipt_address=$1",
        [hold.receiptAddress],
      );
      const { rows: claims } = await successorDb.pool.query(
        `SELECT source_writer_claim_id AS permit_id, evidence_hash, operation_id
         FROM successor_receipt_credits WHERE receipt_address=$1`,
        [hold.receiptAddress],
      );
      assert.equal(permits.length, 1);
      assert.deepEqual(claims, [{ ...permits[0], operation_id: credit.operationId }]);
      const { rows: journal } = await successorDb.pool.query(
        `SELECT operations.state, operations.amount::text, operations.source_receipt, journal.event_type
         FROM operations JOIN journal ON journal.operation_id = operations.id WHERE operations.id=$1`,
        [credit.operationId],
      );
      assert.deepEqual(journal, [{ state: "credited", amount, source_receipt: credit.operationId, event_type: "credit" }]);
      if (signingAdmission && !creditEvidence && !unstaged) {
        const upgradedSource = new Database(DATABASE, sourceDb.schema, SOURCE_MIGRATION_CREDIT_EVIDENCE_VERSIONS);
        const upgradedReceiver = new Database(receivingDatabase, successorDb.schema, SUCCESSOR_CREDIT_EVIDENCE_VERSIONS);
        t.after(() => Promise.all([upgradedSource.close(), upgradedReceiver.close()]));
        await assert.rejects(upgradedSource.migrate(), /no existing credit permits/);
        await assert.rejects(upgradedReceiver.migrate(), /no existing receipt credits/);
      }
    }
    if (creditEvidence) {
      const sourceBefore = await durableOutcomes();
      const { rows: [original] } = await successorDb.pool.query(
        "SELECT source_writer_attempt_id FROM successor_receipt_credits WHERE receipt_address=$1",
        [hold.receiptAddress],
      );
      await successorDb.pool.query("ALTER TABLE successor_receipt_credits DISABLE TRIGGER immutable_successor_receipt_credits");
      try {
        await successorDb.pool.query(
          "UPDATE successor_receipt_credits SET source_writer_attempt_id=$2 WHERE receipt_address=$1",
          [hold.receiptAddress, randomUUID()],
        );
        await assert.rejects(creditSuccessor(), /authorized source attempt/);
      } finally {
        await successorDb.pool.query(
          "UPDATE successor_receipt_credits SET source_writer_attempt_id=$2 WHERE receipt_address=$1",
          [hold.receiptAddress, original.source_writer_attempt_id],
        );
        await successorDb.pool.query("ALTER TABLE successor_receipt_credits ENABLE TRIGGER immutable_successor_receipt_credits");
      }
      const concurrent = await Promise.all([creditSuccessor(), creditSuccessor()]);
      assert.deepEqual(concurrent, [credit, credit]);
      assert.deepEqual(await durableOutcomes(), sourceBefore);
    }
    await assert.rejects(migrate());

    const recipient = Keypair.generate().publicKey;
    const payout: QuantumCommand = {
      kind: WITHDRAW, policy, epoch: "0", nonce: randomBytes(32), asset: SOL_ASSET,
      amount, destination: recipient.toBase58(), nextKey: SOL_ASSET,
      nextKeyHash: new Uint8Array(32), expiresAt: f.expiry(),
    };
    const payoutId = "compatible:successor-payout";
    await successorLedger.withdraw({
      id: payoutId, owner: policy, recipient: payout.destination, mint: SOL_ASSET, amount,
    });
    const recipientBefore = (await f.connection.getAccountInfo(recipient))?.lamports ?? 0;
    const validOwner = await successor.proof(keyRecord, payout, sign(user, payout));
    const validOperator = await successor.proof(operatorRecord, payout, sign(operator, payout));
    const poolBeforePayout = (await f.connection.getAccountInfo(successor.solPool()))!.lamports;

    // These signatures are cryptographically valid in the successor's domain.
    // They must still fail because the source keys are not its enrolled roles.
    const sourceOwnerRecord = await successor.createKey(f.user.publicKey);
    const sourceOwnerProof = await successor.proof(sourceOwnerRecord, payout, sign(f.user, payout));
    await assert.rejects(
      f.submit([successor.withdrawInstruction(payout, sourceOwnerProof, validOperator)]),
      /WrongKey/,
    );
    const sourceOperatorRecord = await successor.createKey(f.operator.publicKey);
    const sourceOperatorProof = await successor.proof(
      sourceOperatorRecord, payout, sign(f.operator, payout),
    );
    await assert.rejects(
      f.submit([successor.withdrawInstruction(payout, validOwner, sourceOperatorProof)]),
      /WrongKey/,
    );
    assert.equal((await f.connection.getAccountInfo(successor.solPool()))!.lamports, poolBeforePayout);
    assert.equal((await f.connection.getAccountInfo(recipient))?.lamports ?? 0, recipientBefore);
    assert.equal(await successor.findReceipt(successor.receiptAddress(payout.nonce, "out").toBase58()), null);

    const payoutSignature = await f.submit([
      successor.withdrawInstruction(payout, validOwner, validOperator),
    ]);
    const payoutCu = f.bank.computeUnits.at(-1);
    assert.equal((await f.connection.getAccountInfo(recipient))!.lamports, recipientBefore + Number(amount));
    assert.equal((await f.connection.getAccountInfo(successor.solPool()))!.lamports, poolBeforePayout - Number(amount));
    assert.equal(
      (await f.connection.getAccountInfo(successor.solPool()))!.lamports,
      Number(before.successor.atoms) + unrelatedLamports,
    );
    const receipt = await successor.receipt(successor.receiptAddress(payout.nonce, "out").toBase58());
    assert.equal(receipt.policy, policy);
    assert.equal(receipt.asset, SOL_ASSET);
    assert.equal(receipt.amount, amount);
    assert.equal(receipt.wallet, recipient.toBase58());
    assert.equal(receipt.direction, 1);
    await successorLedger.settle(payoutId, payoutSignature);
    assert.deepEqual(await sourceLedger.audit(), [{
      mint: SOL_ASSET, backing: "3000000", liabilities: "3000000", balanced: true,
    }]);
    assert.deepEqual(await successorLedger.audit(), [{
      mint: SOL_ASSET, backing: "0", liabilities: "0", balanced: true,
    }]);
    await assert.rejects(f.submit([successor.withdrawInstruction(payout, validOwner, validOperator)]));
    assert.equal((await f.connection.getAccountInfo(recipient))!.lamports, recipientBefore + Number(amount));
    if (upgraded) {
      await upgraded.migrate();
      assert.deepEqual(await readSettledSourceMigration(upgraded, deployment, command, target), debit);

      const upgradedSuccessor = new Database(DATABASE, successorDb.schema, SUCCESSOR_CORROBORATION_VERSIONS);
      t.after(() => upgradedSuccessor.close());
      await upgradedSuccessor.migrate();
      const offline = {
        async getGenesisHash() { assert.fail("Replayed credit must be read from the ledger"); },
        async getMultipleAccountsInfoAndContext() { assert.fail("Replayed credit must be read from the ledger"); },
      };
      assert.deepEqual(await creditReviewedMigrationSuccessor(
        upgraded, upgradedSuccessor, deployment, offline, command, target, review,
      ), credit);
      const upgradedLedger = new Ledger(upgradedSuccessor, deployment.successorConfigId, validate);
      assert.deepEqual(await upgradedLedger.audit(), [{
        mint: SOL_ASSET, backing: "0", liabilities: "0", balanced: true,
      }]);
    } else if (!pinnedReceiver) {
      const newSource = new Database(DATABASE, sourceDb.schema, SOURCE_MIGRATION_PINNED_SUCCESSOR_VERSIONS);
      const newSuccessor = new Database(DATABASE, successorDb.schema, SUCCESSOR_PINNED_LEDGER_VERSIONS);
      t.after(() => Promise.all([newSource.close(), newSuccessor.close()]));
      await assert.rejects(newSource.migrate(), /no migration holds/);
      await assert.rejects(newSuccessor.migrate(), /no receipt credits/);
      assert.deepEqual(await creditSuccessor(), credit);
    }
    if (creditEvidence) {
      assert.ok(credit);
      const sourceBefore = await durableOutcomes();
      const writerBefore = await readSuccessorMigrationWriter(successorDb, deployment);
      // Reproduce the missing rows of a pre-credit receiver snapshot at the same writer identity.
      await successorDb.atomic(async (tx) => {
        await tx.query("ALTER TABLE successor_receipt_credits DISABLE TRIGGER immutable_successor_receipt_credits");
        await tx.query("ALTER TABLE journal DISABLE TRIGGER immutable_journal");
        await tx.query("DELETE FROM successor_receipt_credits WHERE receipt_address=$1", [hold.receiptAddress]);
        await tx.query("DELETE FROM journal WHERE operation_id=$1", [credit.operationId]);
        await tx.query("DELETE FROM operations WHERE id=$1", [credit.operationId]);
        await tx.query("ALTER TABLE successor_receipt_credits ENABLE TRIGGER immutable_successor_receipt_credits");
        await tx.query("ALTER TABLE journal ENABLE TRIGGER immutable_journal");
      });
      assert.deepEqual(await readSuccessorMigrationWriter(successorDb, deployment), writerBefore);
      const offline = {
        async getGenesisHash() { assert.fail("Known source evidence must not authorize another credit"); },
        async getMultipleAccountsInfoAndContext() { assert.fail("Known source evidence must not authorize another credit"); },
      };
      await assert.rejects(resumeReviewedSuccessorByReceipt(
        resumedSource, resumedSuccessor, offline, { ...offline }, hold.receiptAddress, { suite: 1, review },
      ), /missing a credit confirmed by the source/);
      assert.deepEqual(await durableOutcomes(), sourceBefore);
      assert.equal((await successorDb.pool.query("SELECT 1 FROM successor_receipt_credits")).rowCount, 0);
    }
    t.diagnostic(`Compatible ML-DSA-44 successor ELF SHA-256 ${hash(elf).toString("hex")}; migration ${migrationCu} CU; payout ${payoutCu} CU.`);
  },
);

test("compiled ML-DSA vaults migrate and pay out exact classic SPL atoms through the fenced ledgers", {
  timeout: 180_000,
  skip: !SUCCESSOR_ELF || !SUCCESSOR_DATABASE ? "Requires the compiled successor and both disposable PostgreSQL clusters." : false,
}, async (t) => {
  const receivingDatabase = checkedSuccessorDatabase();
  const f = await quantumFixture();
  const funded = 9_007_199_254_741_999n;
  const moved = 9_007_199_254_741_123n;
  const extra = 7n;
  const { asset, decimals, ata, createAta, balanceAtoms } = await fencedSplFixture(f, funded + extra);
  const { successor, policy, keyRecord, operatorRecord, user, operator, sign,
    programDataAddress, target, review, deployment } = await enrollCompiledSuccessor(t, f, asset);
  const sourceAta = ata(f.vault.config);
  const receivingAta = await createAta(successor.config);
  assert.equal(receivingAta.toBase58(), target.vault);
  assert.equal(await balanceAtoms(receivingAta), 0n);
  await verifyReviewedMigrationSuccessor(f.bank, deployment, target, review, asset);

  const suffix = randomBytes(6).toString("hex");
  const sourceDb = new Database(DATABASE, `qubit_source_rehearsal_${suffix}`, SOURCE_MIGRATION_FENCED_WRITER_VERSIONS);
  const successorDb = new Database(receivingDatabase, `qubit_successor_rehearsal_${suffix}`, SUCCESSOR_FENCED_WRITER_VERSIONS);
  const ledgers = [sourceDb, successorDb];
  t.after(async () => {
    try {
      await Promise.all(ledgers.map((db) => db.pool.query(`DROP SCHEMA IF EXISTS ${db.schema} CASCADE`)));
    } finally {
      await Promise.all(ledgers.map((db) => db.close()));
    }
  });
  const validate = (value: unknown) => new PublicKey(value as string).toBase58();
  const sourceLedger = new Ledger(sourceDb, deployment.sourceConfigId, validate);
  const successorLedger = new Ledger(successorDb, deployment.successorConfigId, validate);
  await Promise.all(ledgers.map((db) => db.migrate()));
  await Promise.all([
    pinSuccessorReceiptRehearsal(successorDb, deployment),
    sourceLedger.addAsset(asset, "SPL", decimals),
    successorLedger.addAsset(asset, "SPL", decimals),
  ]);
  const writer = await readSuccessorMigrationWriter(successorDb, deployment);
  await pinSourceMigrationRehearsal(sourceDb, deployment, writer.ledgerId, writer);

  const fundingNonce = randomBytes(32);
  await f.submit([f.vault.depositInstruction(f.policy, asset, funded.toString(), fundingNonce)]);
  const fundingAddress = f.vault.receiptAddress(fundingNonce, "in").toBase58();
  const deposit = await f.vault.receipt(fundingAddress);
  assert.equal(deposit.amount, funded.toString());
  assert.equal(await balanceAtoms(sourceAta), funded);
  await sourceLedger.deposit({
    id: "compiled-spl:source", owner: f.policy, recipient: f.policy, mint: asset, amount: deposit.amount,
  }, fundingAddress);
  const command: QuantumCommand = {
    kind: MIGRATE, policy: f.policy, epoch: "0", nonce: randomBytes(32), asset,
    amount: moved.toString(), destination: target.vault, nextKey: target.program,
    nextKeyHash: migrationTargetHash(target), expiresAt: f.expiry(),
  };
  const mintPrecisionError = /source migration asset decimals do not match the finalized mint/i;
  const checkReady = () => checkSourceMigrationReceivingReadiness(
    sourceDb, successorDb, deployment, command, target, { primary: f.bank },
  );
  async function withWrongDecimals(work: () => Promise<void>) {
    const setDecimals = (precision: number) => Promise.all(ledgers.map((db) =>
      db.pool.query("UPDATE assets SET decimals=$2 WHERE mint=$1", [asset, precision])));
    await setDecimals(decimals - 1);
    try {
      await work();
    } finally {
      await setDecimals(decimals);
    }
  }
  await withWrongDecimals(async () => {
    await assert.rejects(checkReady(), mintPrecisionError);
    await assert.rejects(
      reserveSourceMigration(sourceDb, deployment, f.bank, command, target, successorDb), mintPrecisionError,
    );
    assert.equal((await sourceDb.pool.query("SELECT 1 FROM source_migration_holds")).rowCount, 0);
    assert.deepEqual(await sourceLedger.balance(f.policy, asset), { privateAtoms: funded.toString(), reservedAtoms: "0" });
    const proof = await f.connection.getAccountInfo(f.vault.proofAddress(f.keyRecord, command.nonce));
    assert.equal(proof, null);
  });
  const hold = await reserveSourceMigration(sourceDb, deployment, f.bank, command, target, successorDb);
  assert.deepEqual(await checkReady(), writer);
  const ownerProof = await f.vault.proof(f.keyRecord, command, f.sign(f.user, command));
  const operatorProof = await f.vault.proof(f.operatorRecord, command, f.sign(f.operator, command));
  f.bank.svm.warpToSlot(f.bank.svm.getClock().slot + 1n);
  const { blockhash } = await f.bank.getLatestBlockhash();
  const instructions = [
    ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }),
    migrationInstruction(f.vault, command, ownerProof, operatorProof, target),
  ];
  const transaction = new Transaction({ feePayer: f.payer.publicKey, recentBlockhash: blockhash }).add(...instructions);
  transaction.sign(f.payer);
  const bytes = transaction.serialize();
  await withWrongDecimals(async () => {
    await assert.rejects(
      recordSourceMigrationSubmission(sourceDb, deployment, f.bank, command, target, bytes, successorDb), mintPrecisionError,
    );
    assert.equal((await sourceDb.pool.query("SELECT 1 FROM source_migration_submission_attempts")).rowCount, 0);
    assert.equal(await f.connection.getAccountInfo(new PublicKey(hold.receiptAddress)), null);
    assert.deepEqual(await sourceLedger.balance(f.policy, asset), {
      privateAtoms: String(funded - moved), reservedAtoms: moved.toString(),
    });
  });
  const signature = await recordSourceMigrationSubmission(sourceDb, deployment, f.bank, command, target, bytes, successorDb);
  assert.deepEqual(await checkReady(), writer);
  f.bank.captureNextTransaction();
  assert.equal(await f.bank.sendRawTransaction(bytes), signature);
  const recorded = await f.bank.getTransaction(signature);
  assert.ok(recorded);
  assert.ok(recorded.meta?.innerInstructions?.some((group) => group.instructions.length));
  const { slot, meta, transaction: { message, signatures } } = recorded;
  assert.ok(meta && message.version === "legacy");
  const migration: RecordedTransaction = { slot, version: "legacy", meta, transaction: { message, signatures } };
  assert.equal(await balanceAtoms(sourceAta), funded - moved);
  assert.equal(await balanceAtoms(receivingAta), moved);
  const receiptAccount = await f.connection.getAccountInfo(new PublicKey(hold.receiptAddress));
  assert.ok(receiptAccount && receiptAccount.owner.equals(f.vault.program));
  assert.equal(receiptAccount.data.length, 376);

  // Later custody activity must not change the deltas of the migration we recorded.
  f.bank.svm.warpToSlot(BigInt(slot) + 1n);
  const extraNonce = randomBytes(32);
  await f.submit([successor.depositInstruction(policy, asset, extra.toString(), extraNonce)]);
  assert.equal(await balanceAtoms(receivingAta), moved + extra);
  const extraAddress = successor.receiptAddress(extraNonce, "in").toBase58();
  const extraDeposit = await successor.receipt(extraAddress);
  await successorLedger.deposit({
    id: "compiled-spl:separate-deposit", owner: policy, recipient: policy, mint: asset, amount: extraDeposit.amount,
  }, extraAddress);

  const proofAccounts = [hold.receiptAddress, ownerProof.toBase58(), operatorProof.toBase58()];
  const corrupt = { ...migration, meta: { ...meta, innerInstructions: [] } };
  const witnessRecords = new Map<string, RecordedTransaction>([[signature, corrupt]]);
  const [rpc, witness] = await Promise.all([
    serveMigrationEvidence(t, f.bank, new Map([[signature, migration]]), proofAccounts, slot),
    serveMigrationEvidence(t, f.bank, witnessRecords, proofAccounts, slot),
  ]);
  const recoverSource = () => runChild(process.execPath, [
    recoveryCli, "--schema", sourceDb.schema, "--receipt", hold.receiptAddress,
    "--fenced-receiver", "--min-context-slot", String(slot),
  ], { env: { DATABASE_URL: DATABASE, MIGRATION_RPC_URL: rpc.url, MIGRATION_WITNESS_RPC_URL: witness.url }, timeout: 20_000 });
  await assert.rejects(recoverSource(), { code: 1 });
  assert.deepEqual(await sourceLedger.balance(f.policy, asset), { privateAtoms: String(funded - moved), reservedAtoms: String(moved) });
  assert.equal((await sourceDb.pool.query("SELECT 1 FROM source_migration_outcomes")).rowCount, 0);
  assert.equal((await sourceDb.pool.query("SELECT 1 FROM source_migration_successor_credit_permits")).rowCount, 0);
  witnessRecords.set(signature, migration);
  const receiptSlot = slot + 1;
  const expectedDebit = { state: "debited", hold: { ...hold, finalizedSlot: receiptSlot } };
  assert.deepEqual(JSON.parse((await recoverSource()).stdout), expectedDebit);
  const sourceReads = [rpc.requests.length, witness.requests.length];
  assert.deepEqual(JSON.parse((await recoverSource()).stdout), expectedDebit);
  assert.deepEqual([rpc.requests.length, witness.requests.length], sourceReads);
  const { rows: [{ transaction_custody: settlement }] } = await sourceDb.pool.query(
    "SELECT transaction_custody FROM source_migration_outcomes WHERE receipt_address=$1", [hold.receiptAddress],
  );
  assert.equal(settlement.transactionSlot, slot);
  assert.equal(settlement.receiptSlot, receiptSlot);
  assert.deepEqual(settlement.source, {
    address: sourceAta.toBase58(), beforeAtoms: funded.toString(), afterAtoms: String(funded - moved),
  });
  assert.deepEqual(settlement.successor, { address: receivingAta.toBase58(), beforeAtoms: "0", afterAtoms: moved.toString() });

  const creditAccounts = [successor.program.toBase58(), programDataAddress.toBase58(), successor.config.toBase58(),
    policy, keyRecord, operatorRecord, receivingAta.toBase58(), hold.receiptAddress];
  const [receiverRpc, receiverWitness] = await Promise.all([
    serveMigrationEvidence(t, f.bank, new Map(), creditAccounts, receiptSlot, asset),
    serveMigrationEvidence(t, f.bank, new Map(), creditAccounts, receiptSlot, asset),
  ]);
  const directory = await mkdtemp(join(tmpdir(), "qubit-spl-successor-review-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const reviewFile = join(directory, "review.json");
  await writeFile(reviewFile, JSON.stringify({
    version: 1, suite: "ml-dsa-44", review: {
      ...review, domain: Buffer.from(review.domain).toString("hex"),
      operatorFingerprint: Buffer.from(review.operatorFingerprint).toString("hex"),
    },
  }), { mode: 0o600 });
  const recoverReceiver = async () => {
    const result = await runChild(process.execPath, [
      successorCli, "--source-schema", sourceDb.schema, "--successor-schema", successorDb.schema,
      "--fenced-receiver", "--receipt", hold.receiptAddress, "--review-file", reviewFile, "--min-context-slot", String(slot),
    ], { env: {
      DATABASE_URL: DATABASE, SUCCESSOR_DATABASE_URL: receivingDatabase,
      MIGRATION_RPC_URL: receiverRpc.url, MIGRATION_WITNESS_RPC_URL: receiverWitness.url,
    }, timeout: 20_000 });
    assert.equal(result.stderr, "");
    return JSON.parse(result.stdout) as { state: string; credit: SuccessorReceiptCredit };
  };
  await withWrongDecimals(async () => {
    await assert.rejects(creditReviewedMigrationSuccessor(
      sourceDb, successorDb, deployment, f.bank, command, target, review, slot, { ...f.bank },
    ), mintPrecisionError);
    await assert.rejects(recoverReceiver(), { code: 1 });
    assert.equal((await sourceDb.pool.query("SELECT 1 FROM source_migration_successor_credit_permits")).rowCount, 0);
    assert.equal((await successorDb.pool.query("SELECT 1 FROM successor_receipt_credits")).rowCount, 0);
    assert.deepEqual(await sourceLedger.balance(f.policy, asset), {
      privateAtoms: String(funded - moved), reservedAtoms: "0",
    });
    assert.deepEqual(await successorLedger.balance(policy, asset), { privateAtoms: extra.toString(), reservedAtoms: "0" });
  });
  const credited = await recoverReceiver();
  assert.equal(credited.state, "credited");
  assert.equal(credited.credit.asset, asset);
  assert.equal(credited.credit.amount, moved.toString());
  assert.equal(credited.credit.receiptAddress, hold.receiptAddress);
  assert.ok(receiverRpc.mintRequests.includes(receiptSlot) && receiverWitness.mintRequests.includes(receiptSlot));
  const receiverReads = [receiverRpc.requests.length, receiverWitness.requests.length];
  await withWrongDecimals(async () => {
    assert.deepEqual(await recoverReceiver(), credited);
  });
  assert.deepEqual([receiverRpc.requests.length, receiverWitness.requests.length], receiverReads);
  const { rows: permits } = await sourceDb.pool.query("SELECT permit_id, evidence_hash FROM source_migration_successor_credit_permits");
  const { rows: credits } = await successorDb.pool.query(`SELECT source_writer_claim_id AS permit_id, evidence_hash,
    operation_id FROM successor_receipt_credits`);
  assert.equal(permits.length, 1);
  assert.deepEqual(credits, [{ ...permits[0], operation_id: credited.credit.operationId }]);
  assert.equal((await successorDb.pool.query("SELECT 1 FROM journal WHERE operation_id=$1", [credited.credit.operationId])).rowCount, 1);
  assert.deepEqual(await successorLedger.balance(policy, asset), { privateAtoms: String(moved + extra), reservedAtoms: "0" });
  f.bank.expireBlockhash();
  await assert.rejects(f.submit(instructions));
  assert.equal(await balanceAtoms(receivingAta), moved + extra);

  const recipient = Keypair.generate().publicKey;
  const recipientAta = await createAta(recipient);
  const payout: QuantumCommand = {
    kind: WITHDRAW, policy, epoch: "0", nonce: randomBytes(32), asset, amount: moved.toString(),
    destination: recipient.toBase58(), nextKey: SOL_ASSET, nextKeyHash: new Uint8Array(32), expiresAt: f.expiry(),
  };
  const payoutId = "compiled-spl:successor-payout";
  await successorLedger.withdraw({ id: payoutId, owner: policy, recipient: payout.destination, mint: asset, amount: payout.amount });
  const payoutOwner = await successor.proof(keyRecord, payout, sign(user, payout));
  const payoutOperator = await successor.proof(operatorRecord, payout, sign(operator, payout));
  const sourceOwnerRecord = await successor.createKey(f.user.publicKey);
  const sourceOwnerProof = await successor.proof(sourceOwnerRecord, payout, sign(f.user, payout));
  await assert.rejects(f.submit([successor.withdrawInstruction(payout, sourceOwnerProof, payoutOperator)]), /WrongKey/);
  const sourceOperatorRecord = await successor.createKey(f.operator.publicKey);
  const sourceOperatorProof = await successor.proof(sourceOperatorRecord, payout, sign(f.operator, payout));
  await assert.rejects(f.submit([successor.withdrawInstruction(payout, payoutOwner, sourceOperatorProof)]), /WrongKey/);
  assert.equal(await balanceAtoms(recipientAta), 0n);
  const payoutIx = successor.withdrawInstruction(payout, payoutOwner, payoutOperator);
  const payoutSignature = await f.submit([payoutIx]);
  const payoutAddress = successor.receiptAddress(payout.nonce, "out");
  const payoutReceipt = await successor.receipt(payoutAddress.toBase58());
  assert.equal((await f.connection.getAccountInfo(payoutAddress))?.data.length, 177);
  assert.equal(payoutReceipt.direction, 1);
  assert.equal(payoutReceipt.policy, policy);
  assert.equal(payoutReceipt.asset, asset);
  assert.equal(payoutReceipt.amount, moved.toString());
  assert.equal(payoutReceipt.wallet, recipient.toBase58());
  await successorLedger.settle(payoutId, payoutSignature);
  f.bank.expireBlockhash();
  await assert.rejects(f.submit([payoutIx]));
  assert.equal(await balanceAtoms(recipientAta), moved);
  assert.equal(await balanceAtoms(receivingAta), extra);
  assert.equal(await balanceAtoms(sourceAta), funded - moved);
  assert.deepEqual(await sourceLedger.audit(), [{ mint: asset, backing: String(funded - moved), liabilities: String(funded - moved), balanced: true }]);
  assert.deepEqual(await successorLedger.audit(), [{ mint: asset, backing: String(extra), liabilities: String(extra), balanced: true }]);
});
