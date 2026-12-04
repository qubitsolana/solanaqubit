import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { Fault } from "../domain.js";
import { WindowLimiter } from "../rate-limit.js";
import { QuantumService } from "./service.js";

async function body(req: IncomingMessage): Promise<Record<string, unknown>> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const item of req) {
    const chunk = Buffer.from(item);
    size += chunk.length;
    if (size > 32768)
      throw new Fault(
        "request_too_large",
        "Request exceeds the supported size.",
        413,
      );
    chunks.push(chunk);
  }
  try {
    const data = JSON.parse(Buffer.concat(chunks).toString());
    if (!data || typeof data !== "object" || Array.isArray(data))
      throw new Error();
    return data;
  } catch {
    throw new Fault("invalid_json", "A JSON object is required.");
  }
}
function send(res: ServerResponse, status: number, value: unknown) {
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(JSON.stringify(value));
}

export function createQuantumApplication(
  service: QuantumService,
  origin: string,
) {
  const transport = new WindowLimiter(900),
    publicWrites = new WindowLimiter(30),
    sessions = new WindowLimiter(180);
  const app = createServer(async (req, res) => {
    try {
      if (req.headers.origin && req.headers.origin !== origin)
        throw new Fault("origin_denied", "Origin is not permitted.", 403);
      if (req.headers.origin)
        res.setHeader("Access-Control-Allow-Origin", origin);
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
      transport.consume(ip);
      const path = new URL(req.url ?? "/", "http://localhost").pathname;
      if (req.method === "GET" && path === "/health") {
        await service.db.pool.query("SELECT 1");
        return send(res, 200, {
          ok: true,
          implementation: "zer0-quantum-candidate",
        });
      }
      if (req.method === "GET" && path === "/v3/config")
        return send(res, 200, service.configuration());
      if (
        req.method === "POST" &&
        [
          "/v3/enrollment/prepare",
          "/v3/enrollment/complete",
          "/v3/recovery/prepare",
          "/v3/recovery/complete",
          "/v3/auth/challenge",
          "/v3/auth/verify",
        ].includes(path)
      ) {
        publicWrites.consume(ip);
        const b = await body(req);
        if (path === "/v3/enrollment/prepare")
          return send(
            res,
            200,
            await service.prepareEnrollment({
              wallet: b.wallet,
              publicKey: b.publicKey,
            }),
          );
        if (path === "/v3/enrollment/complete")
          return send(
            res,
            200,
            await service.completePlan("enroll", b.id, b.signature),
          );
        if (path === "/v3/recovery/prepare")
          return send(
            res,
            200,
            await service.prepareRecovery({
              policy: b.policy,
              newWallet: b.newWallet,
              publicKey: b.publicKey,
              requireNewWallet: b.requireNewWallet,
              requireDestinationProof: b.requireDestinationProof,
            }),
          );
        if (path === "/v3/recovery/complete")
          return send(
            res,
            200,
            await service.completePlan("recover", b.id, b.signature, b.destinationSignature),
          );
        if (path === "/v3/auth/challenge")
          return send(res, 200, await service.challenge(b.policy));
        return send(res, 200, await service.login(b.id, b.signature));
      }
      const token = req.headers.authorization?.match(
        /^Bearer ([a-f0-9]{64})$/,
      )?.[1];
      if (!token)
        throw new Fault("unauthorized", "Unlock your separate zer0 key.", 401);
      const session = await service.session(token);
      sessions.consume(session.policy);
      if (req.method === "GET" && path === "/v3/account")
        return send(res, 200, await service.account(token));
      if (req.method === "GET" && path === "/v3/intents/recent")
        return send(res, 200, await service.recentPaymentApprovals(token));
      if (req.method === "GET" && path === "/v3/deposits/recent")
        return send(res, 200, await service.recentDepositAttempts(token));
      if (req.method !== "POST")
        throw new Fault("not_found", "Route not found.", 404);
      const b = await body(req);
      if (path === "/v3/auth/logout") {
        await service.logout(token);
        return send(res, 200, { ok: true });
      }
      if (path === "/v3/intents")
        return send(
          res,
          200,
          await service.prepareIntent(token, {
            action: b.action,
            recipient: b.recipient,
            asset: b.asset,
            amountAtoms: b.amountAtoms,
          }),
        );
      if (path === "/v3/intents/execute")
        return send(
          res,
          200,
          await service.executeIntent(token, b.id, b.signature),
        );
      if (path === "/v3/intents/status")
        return send(res, 200, await service.paymentStatus(token, b.id));
      if (path === "/v3/deposits/build")
        return send(
          res,
          200,
          await service.buildDeposit(token, {
            asset: b.asset,
            amountAtoms: b.amountAtoms,
            payer: b.payer,
          }),
        );
      if (path === "/v3/deposits/submit")
        return send(
          res,
          200,
          await service.submitDeposit(token, b.transaction),
        );
      if (path === "/v3/deposits/status")
        return send(res, 200, await service.depositStatus(token, b.transaction, b.signature));
      if (path === "/v3/deposits/recorded-status")
        return send(res, 200, await service.recordedDepositStatus(token, b.signature));
      if (path === "/v3/deposits/observe")
        return send(
          res,
          200,
          await service.observeDeposit(b.receipt, session.policy),
        );
      throw new Fault("not_found", "Route not found.", 404);
    } catch (error) {
      if (error instanceof Fault)
        send(res, error.status, { error: error.message, code: error.code });
      else {
        // RPC exception text can contain credential URLs. Keep a structured
        // error category and omit the raw request, message, and stack.
        const name = error instanceof Error ? error.name : "UnknownError";
        const message = error instanceof Error ? error.message : "";
        const category = /blockhash|last valid block/i.test(message)
          ? "blockhash"
          : /computational budget|compute units/i.test(message)
            ? "compute_budget"
            : /429|rate limit/i.test(message)
              ? "rate_limit"
              : /timed?\s*out|timeout/i.test(message)
                ? "timeout"
                : "other";
        console.error("Quantum API failure", /^[A-Za-z]{1,80}$/.test(name) ? name : "Error", category);
        send(res, 503, {
          error:
            "The quantum service could not complete the request. Check activity before retrying.",
          code: "service_unavailable",
        });
      }
    }
  });
  app.requestTimeout = 15000;
  app.headersTimeout = 10000;
  app.keepAliveTimeout = 5000;
  return app;
}
