import { readFile } from "node:fs/promises";
import { createPrivateKey, sign } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { Connection, Keypair, PublicKey, Transaction } from "@solana/web3.js";
import { Database } from "../database.js";
import { assertSolanaGenesis } from "../network.js";
import { RemoteQuantumSigner } from "./signer.js";
import { QuantumVault } from "./vault.js";
import { QuantumService, type QuantumAsset } from "./service.js";
import { createQuantumApplication } from "./server.js";
import { QuantumWorker } from "./worker.js";
import { QuantumSponsorBudget } from "./sponsor.js";
import { verifyQuantumRelease, type QuantumReleaseManifest } from "./release-preflight.js";

function required(key: string): string {
  const value = process.env[key];
  if (!value) throw new Error(`Missing configuration: ${key}`);
  return value;
}
if (process.argv.includes("--help")) {
  console.log(
    "Isolated quantum service. Mainnet startup requires an immutable release verified through two independent RPC providers and a separate operator signer.",
  );
  process.exit(0);
}
if (process.env.ZER0_QUANTUM_ENABLED !== "true")
  throw new Error("Quantum candidate is disabled.");
const network = required("ZER0_QUANTUM_NETWORK");
if (!["localnet", "devnet", "mainnet-beta"].includes(network))
  throw new Error("Unknown quantum network.");
const schema = required("ZER0_QUANTUM_SCHEMA");
if (schema !== "zer0_quantum")
  throw new Error("The runtime must use its separate zer0_quantum schema.");
const url = required("ZER0_QUANTUM_DATABASE_URL"),
  db = new Database(url, schema, [1, 2, 3, 4]);
const connection = new Connection(required("ZER0_QUANTUM_RPC_URL"), "finalized");
assertSolanaGenesis(network, await connection.getGenesisHash());
await db.migrate();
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
    await delay(1_000);
  }
  throw new Error("Quantum transaction finality is unresolved.");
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
const release = network === "mainnet-beta" ? await verifyQuantumRelease(
  JSON.parse(await readFile(required("ZER0_QUANTUM_RELEASE_MANIFEST"), "utf8")) as QuantumReleaseManifest,
  await readFile(required("ZER0_QUANTUM_RELEASE_BINARY")),
  [
    { provider:required("ZER0_QUANTUM_PRIMARY_PROVIDER"), connection },
    { provider:required("ZER0_QUANTUM_FALLBACK_PROVIDER"), connection:new Connection(required("ZER0_QUANTUM_FALLBACK_RPC_URL"), "finalized") },
  ],
) : undefined;
const sponsorship = new QuantumSponsorBudget(
  db,
  BigInt(await connection.getMinimumBalanceForRentExemption(21936)) +
    BigInt(await connection.getMinimumBalanceForRentExemption(2747)) +
    BigInt(await connection.getMinimumBalanceForRentExemption(145)) + 5_000_000n,
  {
    enroll: BigInt(required("ZER0_QUANTUM_ENROLL_DAILY_BUDGET_LAMPORTS")),
    recover: BigInt(required("ZER0_QUANTUM_RECOVERY_DAILY_BUDGET_LAMPORTS")),
  },
  async () => BigInt(await connection.getBalance(payer.publicKey, "finalized")),
  BigInt(required("ZER0_QUANTUM_FEE_RESERVE_LAMPORTS")),
);
const service = new QuantumService(db, vault, domain, assets, network, sponsorship, release);
await service.initialize();
if (process.env.ZER0_QUANTUM_OPERATOR_FILE)
  throw new Error(
    "The payment runtime does not load an operator seed. Configure the separate quantum signer.",
  );
const operatorConfig = await vault.configuration();
const operator = await RemoteQuantumSigner.connect({
  socketPath: required("ZER0_QUANTUM_SIGNER_SOCKET"),
  tokenFile: required("ZER0_QUANTUM_SIGNER_TOKEN_FILE"),
  publicKey: await vault.publicKey(operatorConfig.operatorKey),
  profile: {
    programId: vault.program.toBase58(),
    configId: vault.config.toBase58(),
    domain: Buffer.from(domain).toString("base64"),
    assets: assets.map((asset) => asset.mint),
  },
});
const worker = new QuantumWorker(service, operator);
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
    server.close(() => void db.close().then(() => process.exit(0)));
  });
