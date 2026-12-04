import { readFile } from "node:fs/promises";
import { createPrivateKey, sign } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { Keypair, Transaction } from "@solana/web3.js";
import { Database } from "../database.js";
import { RemoteQuantumSigner } from "./signer.js";
import { QuantumVault, type SubmitQuantum } from "./vault.js";
import { QUANTUM_DEPOSIT_HISTORY_SCHEMA_VERSIONS, QUANTUM_SCHEMA_VERSIONS, QuantumService } from "./service.js";
import { migrateDepositHistory, verifyDepositHistory } from "./deposit-history-startup.js";
import { createQuantumApplication } from "./server.js";
import { QuantumWorker } from "./worker.js";
import { QuantumSponsorBudget } from "./sponsor.js";
import { startQuantumReconciliation } from "./reconciliation.js";
import { createQuantumRpcConnection } from "./rpc.js";
import { checkQuantumStartup, required, startupCheck } from "./startup.js";

const args = process.argv.slice(2);
const mode = args[0] ?? "serve";
const usage = "Usage: node build/src/quantum/cli.js [serve|--preflight|--migrate|--verify-deposit-history|--help]";
if (args.length > 1 || !["serve", "--preflight", "--migrate", "--verify-deposit-history", "--help"].includes(mode))
  throw new Error(usage);
if (mode === "--help") {
  console.log(usage);
  console.log("Isolated quantum service. Mainnet startup verifies the immutable release through two independent RPC providers.");
  process.exit(0);
}
if (process.env.ZER0_QUANTUM_ENABLED !== "true")
  throw new Error("Quantum candidate is disabled.");
if (process.env.ZER0_QUANTUM_OPERATOR_FILE)
  throw new Error("The payment runtime does not load an operator seed. Configure the separate quantum signer.");
const schema = required("ZER0_QUANTUM_SCHEMA");
if (schema !== "zer0_quantum")
  throw new Error("The runtime must use its separate zer0_quantum schema.");
const depositHistoryFlag = process.env.ZER0_QUANTUM_DEPOSIT_HISTORY_ENABLED;
if (depositHistoryFlag !== undefined && depositHistoryFlag !== "true" && depositHistoryFlag !== "false")
  throw new Error("Invalid configuration: ZER0_QUANTUM_DEPOSIT_HISTORY_ENABLED");
const depositHistory = depositHistoryFlag === "true";
const migrations = depositHistory ? QUANTUM_DEPOSIT_HISTORY_SCHEMA_VERSIONS : QUANTUM_SCHEMA_VERSIONS;
function openDatabase() {
  return new Database(required("ZER0_QUANTUM_DATABASE_URL"), schema, migrations, {
    isolateQuantumLocks: true,
    onConnectionError: () => console.error("Quantum database connection dropped."),
  });
}
if (mode === "--verify-deposit-history") {
  if (!depositHistory) throw new Error("Deposit history must be explicitly enabled for verification.");
  const database = openDatabase();
  try {
    await startupCheck("Quantum deposit history verification failed.", () => verifyDepositHistory(database));
  } finally {
    await database.close();
  }
  console.log("Quantum deposit history schema verified.");
  process.exit(0);
}

const network = required("ZER0_QUANTUM_NETWORK");
if (!["localnet", "devnet", "mainnet-beta"].includes(network))
  throw new Error("Unknown quantum network.");
const shutdown = new AbortController();
let runtimeDatabase: Database | undefined;
const endpoint = required("ZER0_QUANTUM_RPC_URL");
const connection = await startupCheck("Invalid configuration: ZER0_QUANTUM_RPC_URL", () =>
  createQuantumRpcConnection(endpoint, shutdown.signal, { advisoryLockSignal: () => runtimeDatabase?.advisoryLockSignal }),
);
const setup = await checkQuantumStartup(network, connection, async () => {
  const fallback = required("ZER0_QUANTUM_FALLBACK_RPC_URL");
  return startupCheck("Invalid configuration: ZER0_QUANTUM_FALLBACK_RPC_URL", () =>
    createQuantumRpcConnection(fallback, shutdown.signal),
  );
});
if (mode === "--migrate") {
  const database = openDatabase();
  try {
    await startupCheck("Quantum schema migration failed.", () => depositHistory
      ? migrateDepositHistory(database) : database.migrate());
  } finally {
    await database.close();
  }
  console.log("Quantum schema migration complete.");
  process.exit(0);
}

const operator = await RemoteQuantumSigner.connect({
  socketPath: required("ZER0_QUANTUM_SIGNER_SOCKET"),
  tokenFile: required("ZER0_QUANTUM_SIGNER_TOKEN_FILE"),
  publicKey: setup.publicKey,
  profile: setup.profile,
});
if (mode === "--preflight") {
  console.log("Quantum startup preflight passed.");
  process.exit(0);
}

const origin = required("ZER0_QUANTUM_ORIGIN");
const port = Number(process.env.ZER0_QUANTUM_PORT ?? 4401);
if (!Number.isInteger(port) || port < 0 || port > 65535)
  throw new Error("Invalid configuration: ZER0_QUANTUM_PORT");
const payerFile = required("ZER0_QUANTUM_PAYER_FILE");
const payer = await startupCheck("Quantum payer key could not be loaded.", async () => {
  const key: unknown = JSON.parse(await readFile(payerFile, "utf8"));
  if (!Array.isArray(key) || key.length !== 64 || key.some((byte) => !Number.isInteger(byte) || byte < 0 || byte > 255))
    throw new Error();
  return Keypair.fromSecretKey(Uint8Array.from(key));
});
const db = openDatabase();
runtimeDatabase = db;
const seed = payer.secretKey.subarray(0, 32);
const privateKey = createPrivateKey({
  format: "der",
  type: "pkcs8",
  key: Buffer.concat([
    Buffer.from("302e020100300506032b657004220420", "hex"),
    Buffer.from(seed),
  ]),
});
const submit: SubmitQuantum = async (instructions, extras = []) => {
  const lock = db.advisoryLockSignal;
  const signal = lock ? AbortSignal.any([shutdown.signal, lock]) : shutdown.signal;
  signal.throwIfAborted();
  const { context, value: latest } =
    await connection.getLatestBlockhashAndContext("confirmed");
  const transaction = new Transaction({
    feePayer: payer.publicKey,
    blockhash: latest.blockhash,
    lastValidBlockHeight: latest.lastValidBlockHeight,
  }).add(...instructions);
  if (extras.length) transaction.partialSign(...extras);
  transaction.addSignature(
    payer.publicKey,
    sign(null, transaction.serializeMessage(), privateKey),
  );
  const signature = await connection.sendRawTransaction(
    transaction.serialize(),
    {
      skipPreflight: false,
      preflightCommitment: "confirmed",
      minContextSlot: context.slot,
      maxRetries: 5,
    },
  );
  // Follow finality from HTTP status rather than depending on a provider's
  // websocket transport for each instruction in a multi-step operation.
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    const { value: [status] } = await connection.getSignatureStatuses([signature]);
    if (status?.confirmationStatus === "finalized") {
      if (status.err) throw new Error("Quantum transaction failed on-chain.");
      return signature;
    }
    if (!status && (await connection.getBlockHeight("finalized")) > latest.lastValidBlockHeight)
      break;
    await delay(1_000, undefined, { signal });
  }
  throw new Error("Quantum transaction finality is unresolved.");
};
const vault = new QuantumVault(connection, setup.profile.programId, setup.profile.configId, payer.publicKey.toBase58(), submit);
const sponsorship = new QuantumSponsorBudget(
  db, setup.rent, setup.limits,
  async () => BigInt(await connection.getBalance(payer.publicKey, "finalized")),
  setup.feeReserve,
);
const service = new QuantumService(db, vault, setup.domain, setup.assets, network, sponsorship, setup.release);
try {
  if (depositHistory) await startupCheck("Quantum deposit history verification failed.", () => verifyDepositHistory(db));
  else await startupCheck("Quantum schema migration failed.", () => db.migrate());
  await startupCheck("Quantum ledger initialization failed. Check the vault and registered assets.", () => service.initialize());
} catch (error) {
  await db.close();
  throw error;
}
const worker = new QuantumWorker(service, operator);
const server = createQuantumApplication(service, origin);
try {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
} catch {
  await db.close();
  throw new Error("Quantum HTTP listener failed to start.");
}
console.log("Isolated quantum candidate listening");
const reconciliation = startQuantumReconciliation(worker, (lane) => {
  console.error(`Quantum ${lane} reconciliation requires retry.`);
});

async function close() {
  if (shutdown.signal.aborted) return;
  const workersClosed = reconciliation.stop();
  const httpClosed = new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  });
  shutdown.abort();
  const results = await Promise.allSettled([workersClosed, httpClosed]);
  await db.close();
  if (results.some((result) => result.status === "rejected"))
    throw new Error("Quantum runtime shutdown is incomplete.");
}

for (const signal of ["SIGINT", "SIGTERM"])
  process.on(signal, () => {
    void close().catch(() => {
      console.error("Quantum runtime could not shut down cleanly.");
      process.exitCode = 1;
    });
  });
