import { readFile } from "node:fs/promises";
import { createPrivateKey, sign } from "node:crypto";
import { Connection, Keypair, PublicKey, Transaction } from "@solana/web3.js";
import { Database } from "../database.js";
import { RecoveryKey } from "./crypto.js";
import { QuantumVault } from "./vault.js";
import { QuantumService, type QuantumAsset } from "./service.js";
import { createQuantumApplication } from "./server.js";
import { QuantumWorker } from "./worker.js";

function required(key: string): string {
  const value = process.env[key];
  if (!value) throw new Error(`Missing configuration: ${key}`);
  return value;
}
if (process.argv.includes("--help")) {
  console.log(
    "Isolated quantum service. Requires ZER0_QUANTUM_* configuration. Mainnet is intentionally disabled in this candidate.",
  );
  process.exit(0);
}
if (process.env.ZER0_QUANTUM_ENABLED !== "true")
  throw new Error("Quantum candidate is disabled.");
const network = required("ZER0_QUANTUM_NETWORK");
if (network !== "localnet" && network !== "devnet")
  throw new Error("The quantum candidate cannot run on mainnet.");
const schema = required("ZER0_QUANTUM_SCHEMA");
if (schema !== "zer0_quantum")
  throw new Error("The runtime must use its separate zer0_quantum schema.");
const url = required("ZER0_QUANTUM_DATABASE_URL"),
  db = new Database(url, schema, [1, 2, 3]);
await db.migrate();
const connection = new Connection(
    required("ZER0_QUANTUM_RPC_URL"),
    "finalized",
  ),
  genesis = await connection.getGenesisHash();
if (genesis === "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp")
  throw new Error("Quantum candidate refuses mainnet RPC.");
if (network === "devnet" && genesis !== "EtWTRABZaYq6iMfeYKouRu166VU2xqa1")
  throw new Error("RPC does not match devnet.");
const payer = Keypair.fromSecretKey(
  Uint8Array.from(
    JSON.parse(await readFile(required("ZER0_QUANTUM_PAYER_FILE"), "utf8")),
  ),
);
const seed = payer.secretKey.subarray(0, 32);
const privateKey = createPrivateKey({
  format: "der",
  type: "pkcs8",
  key: Buffer.concat([
    Buffer.from("302e020100300506032b657004220420", "hex"),
    Buffer.from(seed),
  ]),
});
const submit = async (instructions: any[], extras: Keypair[] = []) => {
  const latest = await connection.getLatestBlockhash("finalized");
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
    { skipPreflight: false, preflightCommitment: "finalized" },
  );
  const result = await connection.confirmTransaction(
    { signature, ...latest },
    "finalized",
  );
  if (result.value.err)
    throw new Error("Candidate transaction failed on-chain.");
  return signature;
};
const vault = new QuantumVault(
  connection,
  required("ZER0_QUANTUM_PROGRAM_ID"),
  required("ZER0_QUANTUM_CONFIG_ID"),
  payer.publicKey.toBase58(),
  submit,
);
const domain = Buffer.from(required("ZER0_QUANTUM_DOMAIN"), "base64");
const assets = JSON.parse(required("ZER0_QUANTUM_ASSETS")) as QuantumAsset[];
const service = new QuantumService(db, vault, domain, assets, network);
await service.initialize();
const operator = RecoveryKey.import(
  (await readFile(required("ZER0_QUANTUM_OPERATOR_FILE"), "utf8")).trim(),
);
const worker = new QuantumWorker(service, {
  publicKey: operator.publicKey,
  async sign(message) {
    return operator.sign(message);
  },
});
const server = createQuantumApplication(
  service,
  required("ZER0_QUANTUM_ORIGIN"),
);
server.listen(Number(process.env.ZER0_QUANTUM_PORT ?? 4401), "127.0.0.1", () =>
  console.log("Isolated quantum candidate listening"),
);
let stopping = false;
async function loop() {
  while (!stopping) {
    try {
      await worker.observe();
      await worker.tick();
    } catch {
      console.error("Quantum candidate reconciliation requires retry.");
    }
    await new Promise((r) => setTimeout(r, 1500));
  }
}
void loop();
for (const signal of ["SIGINT", "SIGTERM"])
  process.on(signal, () => {
    stopping = true;
    operator.destroy();
    server.close(() => void db.close().then(() => process.exit(0)));
  });
