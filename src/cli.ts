import { createPrivateKey, createPublicKey } from "node:crypto";
import { readFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { setTimeout } from "node:timers/promises";
import { Connection } from "@solana/web3.js";
import { Database } from "./database.js";
import { Ledger } from "./ledger.js";
import { Authentication } from "./auth.js";
import { Intents } from "./intents.js";
import { VaultClient } from "./vault.js";
import { createApplication } from "./server.js";
import { SettlementWorker } from "./settlement.js";
import { TransitSigner } from "./signer.js";
import { DepositObserver } from "./deposits.js";
import { reconcileCustody } from "./reconciliation.js";
import { assertSolanaGenesis } from "./network.js";
import type { LegacyPaymentMigrationReview } from "./legacy-payment-migration.js";
import { legacyReceiverDepositsPaused } from "./legacy-receiving-custody.js";
import { assertLegacyRuntimePrivileges } from "./legacy-runtime-privileges.js";
import { assertLegacyPaymentRuntimeBinding, assertNativePaymentRuntime, LEGACY_PAYMENT_MIGRATION_VERSIONS } from "./migration.js";

function required(key: string): string {
  const value =
    process.env[key] ??
    (process.env[`${key}_FILE`]
      ? readFileSync(process.env[`${key}_FILE`]!, "utf8").trim()
      : undefined);
  if (!value) throw new Error(`Missing configuration: ${key}`);
  return value;
}
const action = process.argv[2] ?? "serve";
if (action === "--help" || action === "help") {
  console.log(
    "Solana zer0 independent backend\nCommands: migrate, serve, worker, observe\nSee README.md for isolated configuration and migration gates.",
  );
  process.exit(0);
}
const legacyReviewFile = process.env.LEGACY_PAYMENT_REVIEW_FILE;
const legacySchema = process.env.LEGACY_PAYMENT_SCHEMA;
if (Boolean(legacyReviewFile) !== Boolean(legacySchema))
  throw new Error("Configure both LEGACY_PAYMENT_REVIEW_FILE and LEGACY_PAYMENT_SCHEMA.");
const legacyReview = legacyReviewFile
  ? JSON.parse(await readFile(legacyReviewFile, "utf8")) as LegacyPaymentMigrationReview
  : undefined;
if (action === "migrate" && legacyReview)
  throw new Error("Use the separate review and import commands for the legacy receiving schema.");
const db = new Database(required("DATABASE_URL"), legacyReview ? legacySchema : undefined,
  legacyReview ? LEGACY_PAYMENT_MIGRATION_VERSIONS : undefined);
if (legacyReview) await assertLegacyRuntimePrivileges(db);
else await assertNativePaymentRuntime(db);
if (action === "migrate") {
  await db.migrate();
  await db.close();
} else {
  const network = required("SOLANA_NETWORK");
  if (!["localnet", "devnet", "mainnet-beta"].includes(network))
    throw new Error("Invalid network");
  const connection = new Connection(required("SOLANA_RPC_URL"), "finalized");
  const genesisHash = await connection.getGenesisHash();
  assertSolanaGenesis(network, genesisHash);
  const vault = new VaultClient(
    connection,
    required("VAULT_PROGRAM_ID"),
    required("VAULT_CONFIG_ID"),
  );
  const ledger = new Ledger(db, required("TREASURY_WALLET"));
  const mint = required("ASSET_MINT");
  const decimals = Number(process.env.ASSET_DECIMALS ?? 6);
  const operator = action === "worker" ? required("OPERATOR_PUBLIC_KEY") : undefined;
  let legacyMode: string | undefined;
  if (legacyReview) {
    legacyMode = await assertLegacyPaymentRuntimeBinding(db, legacyReview, {
      genesisHash, programId: vault.program.toBase58(), configId: vault.config.toBase58(), mint, decimals, operator,
    });
  } else {
    await ledger.addAsset(mint, process.env.ASSET_SYMBOL ?? "USDC", decimals);
  }
  if (action === "observe") {
    if (legacyReview && legacyMode !== "serving")
      throw new Error("Wait for the guarded legacy receiver activation before observing deposits.");
    const receipt = required("DEPOSIT_RECEIPT");
    const command = await vault.verifiedDeposit(receipt);
    console.log(JSON.stringify(await ledger.deposit(command, receipt)));
    await db.close();
  } else if (action === "worker" && operator) {
    const signer = new TransitSigner(
      operator,
      required("VAULT_ADDRESS"),
      required("VAULT_SIGNER_KEY"),
      required("VAULT_TOKEN_FILE"),
    );
    const worker = new SettlementWorker(db, ledger, vault, signer, Boolean(legacyReview));
    const observer = new DepositObserver(db, ledger, vault);
    const components = legacyReview ? ["observer", "settlement", "reconciliation", "deposit_admission"]
      : ["observer", "settlement", "reconciliation"];
    const health = async (component: typeof components[number], healthy: boolean, startedAt?: string) => {
      await db.pool.query(
        `INSERT INTO runtime_health(component,healthy,checked_at)
           VALUES($1,$2,COALESCE($3::timestamptz,clock_timestamp()))
         ON CONFLICT(component) DO UPDATE SET healthy=EXCLUDED.healthy,checked_at=EXCLUDED.checked_at`,
        [component, healthy, startedAt],
      );
    };
    let checkedActivation: string | undefined;
    while (true) {
      try {
        const admission = legacyReview
          ? (await db.pool.query<{ mode: string; started_at: string; activation: string | null }>(
            "SELECT mode,clock_timestamp()::text AS started_at,activated_at::text AS activation FROM deployment_state WHERE singleton",
          )).rows[0]
          : undefined;
        if (legacyReview && admission?.mode !== "serving") {
          for (const component of components) await health(component, false);
          await setTimeout(1500);
          continue;
        }
        const startedAt = admission?.started_at;
        if (legacyReview) {
          if (!admission?.activation) throw new Error("The legacy worker requires a recorded activation.");
          if (admission.activation !== checkedActivation) {
            await assertLegacyRuntimePrivileges(db);
            checkedActivation = admission.activation;
          }
          const config = await connection.getAccountInfo(vault.config, "finalized");
          if (!config || !config.owner.equals(vault.program) || config.executable)
            throw new Error("The reviewed receiving vault configuration is unavailable.");
          await health("deposit_admission", !legacyReceiverDepositsPaused(
            config.data, legacyReview.source.receiver, legacyReview.receivingVault,
          ), startedAt);
        }
        await observer.tick();
        await health("observer", true, startedAt);
        const mode = (
          await db.pool.query(
            "SELECT mode FROM deployment_state WHERE singleton",
          )
        ).rows[0]?.mode;
        const canSettle =
          mode === "serving" ||
          (!legacyReview && network === "localnet" && mode === "isolated");
        if (canSettle) await worker.tick();
        await health("settlement", canSettle || !legacyReview, startedAt);
        const reconciled = await reconcileCustody(ledger, async (asset) => {
          const backing = await connection.getTokenAccountBalance(
            (await import("./vault.js")).tokenAddress(
              vault.config,
              new (await import("@solana/web3.js")).PublicKey(asset),
            ),
            "finalized",
          );
          return backing.value.amount;
        });
        await health("reconciliation", reconciled, startedAt);
      } catch {
        for (const component of components)
          await health(component, false);
        console.error("Worker check failed; public writes remain gated.");
      }
      await setTimeout(1500);
    }
  } else if (action === "serve") {
    const privateKey = createPrivateKey(
      await readFile(required("SESSION_SIGNING_KEY_FILE"), "utf8"),
    );
    const auth = new Authentication(
      db,
      privateKey,
      createPublicKey(privateKey),
      required("APP_DOMAIN"),
    );
    const fee = process.env.WITHDRAW_FEE_ATOMS ?? "0";
    const intents = new Intents(
      db,
      ledger,
      required("APP_DOMAIN"),
      network,
      vault,
      fee,
    );
    const server = createApplication({
      db,
      ledger,
      auth,
      intents,
      vault,
      mint,
      symbol: process.env.ASSET_SYMBOL ?? "USDC",
      decimals,
      network: network as "localnet" | "devnet" | "mainnet-beta",
      origin: required("APP_ORIGIN"),
      feeAtoms: fee,
      legacyReceiver: Boolean(legacyReview),
    });
    server.listen(
      Number(process.env.PORT ?? 4400),
      process.env.LISTEN_HOST ?? "127.0.0.1",
      () => console.log("Independent payment backend listening"),
    );
    for (const signal of ["SIGINT", "SIGTERM"])
      process.on(signal, () =>
        server.close(() => {
          void db.close().then(() => process.exit(0));
        }),
      );
  } else throw new Error("Use migrate, observe, worker or serve");
}
