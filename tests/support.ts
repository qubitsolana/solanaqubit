import {
  createPrivateKey,
  generateKeyPairSync,
  randomBytes,
  sign,
} from "node:crypto";
import { Keypair } from "@solana/web3.js";
import { Pool } from "pg";
import { Database } from "../src/database.js";
import { Ledger } from "../src/ledger.js";
import { Authentication } from "../src/auth.js";

export function signed(key: Keypair, message: string): string {
  const privateKey = createPrivateKey({
    key: Buffer.concat([
      Buffer.from("302e020100300506032b657004220420", "hex"),
      Buffer.from(key.secretKey.subarray(0, 32)),
    ]),
    format: "der",
    type: "pkcs8",
  });
  return sign(null, Buffer.from(message), privateKey).toString("base64");
}
export async function fixture(migrationVersions?: readonly number[]) {
  const url =
    process.env.TEST_DATABASE_URL ??
    "postgresql://zer0_candidate:local-test-only@127.0.0.1:55439/zer0_candidate";
  const parsed = new URL(url);
  if (
    !["127.0.0.1", "localhost"].includes(parsed.hostname) ||
    parsed.port !== "55439" ||
    parsed.pathname !== "/zer0_candidate"
  )
    throw new Error(
      "Tests only run against the isolated local candidate database",
    );
  const schema = `test_${randomBytes(8).toString("hex")}`;
  const admin = new Pool({ connectionString: url });
  await admin.query(`CREATE SCHEMA ${schema}`);
  const db = new Database(url, schema, migrationVersions);
  await db.migrate();
  const alice = Keypair.generate(),
    bob = Keypair.generate(),
    treasury = Keypair.generate(),
    mint = Keypair.generate().publicKey.toBase58();
  const ledger = new Ledger(db, treasury.publicKey.toBase58());
  await ledger.addAsset(mint, "TEST", 6);
  const jwt = generateKeyPairSync("ed25519");
  const auth = new Authentication(
    db,
    jwt.privateKey,
    jwt.publicKey,
    "localhost:4400",
  );
  return {
    db,
    ledger,
    alice,
    bob,
    mint,
    treasury,
    auth,
    async close() {
      await db.close();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    },
  };
}
