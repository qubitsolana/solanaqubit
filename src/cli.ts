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
const db = new Database(required("DATABASE_URL"));
if (action === "migrate") {
  await db.migrate();
  await db.close();
} else {
  const network = required("SOLANA_NETWORK");
  if (!["localnet", "devnet", "mainnet-beta"].includes(network))
    throw new Error("Invalid network");
  const connection = new Connection(required("SOLANA_RPC_URL"), "finalized");
  const genesis = await connection.getGenesisHash();
  if (
    network === "mainnet-beta" &&
    genesis !== "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp"
  )
    throw new Error("RPC is not Solana mainnet");
  if (network === "devnet" && genesis !== "EtWTRABZaYq6iMfeYKouRu166VU2xqa1")
    throw new Error("RPC is not Solana devnet");
  if (
    network === "localnet" &&
    [
      "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
      "EtWTRABZaYq6iMfeYKouRu166VU2xqa1",
    ].includes(genesis)
  )
    throw new Error("Local mode cannot use a public chain");
  const vault = new VaultClient(
    connection,
    required("VAULT_PROGRAM_ID"),
    required("VAULT_CONFIG_ID"),
  );
  const ledger = new Ledger(db, required("TREASURY_WALLET"));
  const mint = required("ASSET_MINT");
  await ledger.addAsset(
    mint,
    process.env.ASSET_SYMBOL ?? "USDC",
    Number(process.env.ASSET_DECIMALS ?? 6),
  );
  if (action === "observe") {
    const receipt = required("DEPOSIT_RECEIPT");
    const command = await vault.verifiedDeposit(receipt);
    console.log(JSON.stringify(await ledger.deposit(command, receipt)));
    await db.close();
  } else if (action === "worker") {
    const signer = new TransitSigner(
      required("OPERATOR_PUBLIC_KEY"),
      required("VAULT_ADDRESS"),
      required("VAULT_SIGNER_KEY"),
      required("VAULT_TOKEN_FILE"),
    );
    const worker = new SettlementWorker(db, ledger, vault, signer);
    const observer = new DepositObserver(db, ledger, vault);
    const health = async (component: string, healthy: boolean) => {
      await db.pool.query(
        "INSERT INTO runtime_health(component,healthy) VALUES($1,$2) ON CONFLICT(component) DO UPDATE SET healthy=EXCLUDED.healthy,checked_at=now()",
        [component, healthy],
      );
    };
    while (true) {
      try {
        await observer.tick();
        await health("observer", true);
        const mode = (
          await db.pool.query(
            "SELECT mode FROM deployment_state WHERE singleton",
          )
        ).rows[0]?.mode;
        if (
          mode === "serving" ||
          (network === "localnet" && mode === "isolated")
        )
          await worker.tick();
        await health("settlement", true);
        const audits = await ledger.audit();
        let reconciled = audits.every((a) => a.balanced);
        for (const a of audits) {
          const backing = await connection.getTokenAccountBalance(
            (await import("./vault.js")).tokenAddress(
              vault.config,
              new (await import("@solana/web3.js")).PublicKey(a.mint),
            ),
            "finalized",
          );
          if (backing.value.amount !== a.backing) reconciled = false;
        }
        await health("reconciliation", reconciled);
      } catch {
        for (const component of ["observer", "settlement", "reconciliation"])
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
      decimals: Number(process.env.ASSET_DECIMALS ?? 6),
      network: network as "localnet" | "devnet" | "mainnet-beta",
      origin: required("APP_ORIGIN"),
      feeAtoms: fee,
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
