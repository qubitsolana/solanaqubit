import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { randomBytes } from "node:crypto";
import { PublicKey, Transaction } from "@solana/web3.js";
import { Authentication } from "./auth.js";
import { Database } from "./database.js";
import { Ledger, lockLedgerMode } from "./ledger.js";
import { Intents } from "./intents.js";
import { Fault, wallet } from "./domain.js";
import { WindowLimiter } from "./rate-limit.js";
import { VaultClient, tokenAddress, discriminator, encode58 } from "./vault.js";

export type ServerOptions = {
  db: Database;
  ledger: Ledger;
  auth: Authentication;
  intents: Intents;
  vault: VaultClient;
  mint: string;
  symbol: string;
  decimals: number;
  network: "localnet" | "devnet" | "mainnet-beta";
  origin: string;
  feeAtoms: string;
  legacyReceiver?: boolean;
};
async function body(req: IncomingMessage): Promise<Record<string, unknown>> {
  let length = 0;
  const chunks: Buffer[] = [];
  for await (const piece of req) {
    const b = Buffer.from(piece);
    length += b.length;
    if (length > 32768)
      throw new Fault("too_large", "Request is too large.", 413);
    chunks.push(b);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString());
    if (!value || typeof value !== "object" || Array.isArray(value))
      throw new Error();
    return value;
  } catch {
    throw new Fault("invalid_body", "A JSON object is required.");
  }
}
function send(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(JSON.stringify(value));
}
export function createApplication(options: ServerOptions) {
  const { db, ledger, auth, intents, vault, mint } = options;
  const transportLimit = new WindowLimiter(2400);
  const loginLimit = new WindowLimiter(30);
  const walletLimit = new WindowLimiter(240);
  let publicSlot: { value: number; observedAt: number } | undefined;
  let pendingSlot: Promise<number> | undefined;

  function finalizedSlot(): Promise<number> {
    if (publicSlot && performance.now() - publicSlot.observedAt < 1_000)
      return Promise.resolve(publicSlot.value);
    pendingSlot ??= vault.connection
      .getSlot("finalized")
      .then((value) => {
        if (!Number.isSafeInteger(value) || value < 0)
          throw new Error("Invalid finalized Solana slot.");
        publicSlot = { value, observedAt: performance.now() };
        return value;
      })
      .finally(() => {
        pendingSlot = undefined;
      });
    return pendingSlot;
  }

  function acceptsPaymentWrites(state: string | undefined) {
    return (
      state === "serving" ||
      (state === "isolated" && options.network === "localnet" && !options.legacyReceiver)
    );
  }
  async function writesAllowed() {
    const state = (
      await db.pool.query("SELECT mode FROM deployment_state WHERE singleton")
    ).rows[0]?.mode;
    if (!acceptsPaymentWrites(state)) return false;
    if (state === "isolated") return true;
    const checks = await db.pool.query(
      `SELECT h.component FROM runtime_health h CROSS JOIN deployment_state d
         WHERE d.singleton AND d.mode='serving' AND h.healthy
         AND h.checked_at > now()-interval '30 seconds'
         AND (d.activated_at IS NULL OR h.checked_at >= d.activated_at)
         AND h.component IN ('observer','settlement','reconciliation')`,
    );
    return checks.rowCount === 3;
  }
  async function depositsAllowed() {
    if (!options.legacyReceiver) return true;
    const result = await db.pool.query(
      `SELECT 1 FROM runtime_health h CROSS JOIN deployment_state d
         WHERE d.singleton AND d.mode='serving' AND h.component='deposit_admission' AND h.healthy
         AND h.checked_at > now()-interval '30 seconds' AND h.checked_at >= d.activated_at`,
    );
    return result.rowCount === 1;
  }
  async function configuration() {
    const allow = await writesAllowed();
    return {
      protocolVersion: 2,
      signingDomain: auth.domain,
      network: options.network,
      programId: vault.program.toBase58(),
      instanceId: vault.config.toBase58(),
      withdrawConfig: {
        ready: allow,
        feeAtoms: options.feeAtoms,
        minimumAtoms: "1",
        treasury: ledger.treasury,
        treasuryTokenAccount: tokenAddress(
          new PublicKey(ledger.treasury),
          new PublicKey(mint),
        ).toBase58(),
        confidentialOnly: false,
      },
      capabilities: {
        healthy: allow,
        deposit: allow && await depositsAllowed(),
        send: allow,
        withdraw: allow,
        reason: allow
          ? null
          : "This replacement is isolated until migration approval.",
      },
      asset: { mint, symbol: options.symbol, decimals: options.decimals },
    };
  }
  const server = createServer(async (req, res) => {
    const route = new URL(req.url ?? "/", "http://localhost");
    try {
      const origin = req.headers.origin;
      if (origin && origin !== options.origin)
        throw new Fault("origin_denied", "Origin is not allowed.", 403);
      if (origin) res.setHeader("Access-Control-Allow-Origin", options.origin);
      if (req.method === "OPTIONS") {
        res.setHeader("Access-Control-Allow-Methods", "GET, POST");
        res.setHeader(
          "Access-Control-Allow-Headers",
          "Authorization, Content-Type",
        );
        res.writeHead(204);
        res.end();
        return;
      }
      const ip = req.socket.remoteAddress ?? "unknown";
      transportLimit.consume(ip);
      if (
        req.method === "GET" &&
        ["/health", "/v1/zer0/health"].includes(route.pathname)
      ) {
        await db.pool.query("SELECT 1");
        return send(res, 200, {
          ok: true,
          network: options.network,
          implementation: "zer0-payment-v2",
        });
      }
      if (req.method === "GET" && route.pathname === "/v1/zer0/config")
        return send(res, 200, await configuration());
      if (req.method === "POST" && route.pathname === "/rpc") {
        const request = await body(req);
        const method = request.method;
        let result: unknown;
        if (method === "getHealth") result = "ok";
        else if (method === "getVersion")
          result = { "solana-core": "zer0-payment-v2", "feature-set": 0 };
        else if (method === "getSlot") result = await finalizedSlot();
        else
          return send(res, 200, {
            jsonrpc: "2.0",
            id: request.id ?? null,
            error: {
              code: -32601,
              message: "Method is not exposed by the payment backend.",
            },
          });
        return send(res, 200, {
          jsonrpc: "2.0",
          id: request.id ?? null,
          result,
        });
      }
      if (
        req.method === "POST" &&
        route.pathname === "/auth/wallet-login/challenge"
      ) {
        loginLimit.consume(ip);
        const b = await body(req);
        return send(res, 200, await auth.challenge(wallet(b.pubkey)));
      }
      if (
        req.method === "POST" &&
        route.pathname === "/auth/wallet-login/verify"
      ) {
        loginLimit.consume(ip);
        const b = await body(req);
        if (typeof b.nonce !== "string" || typeof b.signature !== "string")
          throw new Fault(
            "invalid_body",
            "A nonce and signature are required.",
          );
        return send(
          res,
          200,
          await auth.login(wallet(b.pubkey), b.nonce, b.signature),
        );
      }
      const token = req.headers.authorization?.match(/^Bearer (.+)$/)?.[1];
      if (!token)
        throw new Fault("unauthorized", "Sign in with your wallet.", 401);
      const session = await auth.authenticate(token);
      walletLimit.consume(session.owner);
      if (req.method === "GET" && route.pathname === "/auth/wallets")
        return send(res, 200, [{ pubkey: session.owner }]);
      if (req.method === "POST" && route.pathname === "/auth/logout") {
        await auth.logout(session.id);
        return send(res, 200, { ok: true });
      }
      const owner = route.searchParams.get("owner");
      if (owner && owner !== session.owner)
        throw new Fault(
          "forbidden",
          "This wallet is not linked to your session.",
          403,
        );
      if (req.method === "GET" && route.pathname === "/v1/zer0/balances")
        return send(res, 200, await ledger.balance(session.owner, mint));
      if (req.method === "GET" && route.pathname === "/v1/zer0/operations")
        return send(res, 200, {
          operations: await ledger.operations(session.owner),
        });
      if (req.method === "POST" && route.pathname === "/v1/zer0/operations") {
        const b = await body(req);
        if (b.owner !== session.owner)
          throw new Fault(
            "forbidden",
            "This wallet is not linked to your session.",
            403,
          );
        const found = (await ledger.operations(session.owner)).find(
          (o) => o.id === b.signature || o.signature === b.signature,
        );
        if (!found)
          throw new Fault(
            "unverified_operation",
            "No verified operation exists for this identifier.",
            404,
          );
        return send(res, 200, { operation: found });
      }
      if (req.method === "POST" && route.pathname.startsWith("/v2/")) {
        if (!(await writesAllowed()))
          throw new Fault(
            "isolated",
            "This backend is not enabled for production writes.",
            503,
          );
        if ((route.pathname === "/v2/deposits/build" || route.pathname === "/v2/deposits/submit") &&
            !(await depositsAllowed()))
          throw new Fault("deposits_paused", "The receiving vault is paused for new deposits.", 503);
        const b = await body(req);
        if (route.pathname === "/v2/intents")
          return send(
            res,
            200,
            await intents.issue(session.owner, {
              action: b.action,
              recipient: b.recipient,
              mint: b.mint,
              amountAtoms: b.amountAtoms,
            }),
          );
        if (route.pathname === "/v2/intents/execute") {
          if (
            typeof b.id !== "string" ||
            typeof b.signature !== "string" ||
            !/^[-a-f0-9]{36}$/.test(b.id)
          )
            throw new Fault("invalid_intent", "Invalid payment authorization.");
          return send(res, 200, {
            operation: await intents.execute(session.owner, b.id, b.signature),
          });
        }
        if (route.pathname === "/v2/deposits/build") {
          if (typeof b.amountAtoms !== "string")
            throw new Fault("invalid_amount", "An amount is required.");
          const nonce = randomBytes(32);
          const block = await vault.connection.getLatestBlockhash("finalized");
          const tx = new Transaction({
            feePayer: new PublicKey(session.owner),
            blockhash: block.blockhash,
            lastValidBlockHeight: block.lastValidBlockHeight,
          }).add(
            vault.depositInstruction(session.owner, mint, b.amountAtoms, nonce),
          );
          return send(res, 200, {
            transaction: tx
              .serialize({
                requireAllSignatures: false,
                verifySignatures: false,
              })
              .toString("base64"),
            receipt: vault.depositAddress(session.owner, nonce).toBase58(),
            lastValidBlockHeight: block.lastValidBlockHeight,
          });
        }
        if (route.pathname === "/v2/deposits/observe") {
          if (typeof b.receipt !== "string")
            throw new Fault("invalid_receipt", "A receipt is required.");
          const c = await vault.verifiedDeposit(b.receipt);
          if (c.owner !== session.owner)
            throw new Fault(
              "forbidden",
              "This receipt belongs to another wallet.",
              403,
            );
          return send(res, 200, {
            operation: await ledger.deposit(c, b.receipt),
          });
        }
        if (route.pathname === "/v2/deposits/submit") {
          if (typeof b.transaction !== "string" || b.transaction.length > 1644)
            throw new Fault(
              "invalid_transaction",
              "Invalid deposit transaction.",
            );
          let transaction: Transaction;
          try {
            transaction = Transaction.from(
              Buffer.from(b.transaction, "base64"),
            );
            if (!transaction.verifySignatures()) throw new Error();
          } catch {
            throw new Fault(
              "invalid_signature",
              "A signed deposit transaction is required.",
            );
          }
          const instruction = transaction.instructions[0];
          if (
            transaction.instructions.length !== 1 ||
            !instruction ||
            instruction.data.length !== 48 ||
            !instruction.data
              .subarray(0, 8)
              .equals(discriminator("global", "deposit")) ||
            transaction.feePayer?.toBase58() !== session.owner
          )
            throw new Fault(
              "invalid_transaction",
              "The transaction does not match a deposit.",
            );
          const nonce = instruction.data.subarray(8, 40),
            atoms = instruction.data.readBigUInt64LE(40).toString();
          const expected = new Transaction({
            feePayer: new PublicKey(session.owner),
            recentBlockhash: transaction.recentBlockhash!,
          }).add(vault.depositInstruction(session.owner, mint, atoms, nonce));
          if (
            !expected.serializeMessage().equals(transaction.serializeMessage())
          )
            throw new Fault(
              "invalid_transaction",
              "The deposit accounts do not match the reviewed operation.",
            );
          const receipt = vault.depositAddress(session.owner, nonce).toBase58(),
            signature = encode58(transaction.signature!);
          await db.atomic(async (tx) => {
            if (!acceptsPaymentWrites(await lockLedgerMode(tx)))
              throw new Fault(
                "isolated",
                "This backend is not enabled for production writes.",
                503,
              );
            await tx.query(
              "INSERT INTO pending_deposits(receipt,owner,mint,amount,signature,blockhash) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING",
              [
                receipt,
                session.owner,
                mint,
                atoms,
                signature,
                transaction.recentBlockhash,
              ],
            );
            const recorded = (
              await tx.query(
                "SELECT * FROM pending_deposits WHERE receipt=$1",
                [receipt],
              )
            ).rows[0];
            if (
              recorded.owner !== session.owner ||
              recorded.mint !== mint ||
              recorded.amount !== atoms ||
              recorded.signature !== signature ||
              (recorded.blockhash !== null &&
                recorded.blockhash !== transaction.recentBlockhash)
            )
              throw new Fault(
                "deposit_conflict",
                "The receipt is already bound to another signed deposit. Review a new deposit.",
                409,
              );
          });
          const returned = await vault.broadcast(b.transaction);
          if (returned !== signature) throw new Error("RPC signature mismatch");
          return send(res, 200, { signature, receipt });
        }
      }
      throw new Fault("not_found", "Route not found.", 404);
    } catch (error) {
      if (error instanceof Fault)
        send(res, error.status, { error: error.message, code: error.code });
      else
        send(res, 503, {
          error: "The service could not complete this request.",
          code: "service_unavailable",
        });
    }
  });
  server.requestTimeout = 15000;
  server.headersTimeout = 10000;
  server.keepAliveTimeout = 5000;
  return server;
}
