import { randomBytes } from "node:crypto";
import {
  Keypair,
  PublicKey,
  TransactionInstruction,
  type Connection,
} from "@solana/web3.js";
import { Database } from "../src/database.js";
import {
  RecoveryKey,
  verifyQuantum,
  keyFingerprint,
} from "../src/quantum/crypto.js";
import {
  quantumMessage,
  type QuantumCommand,
  SOL_ASSET,
} from "../src/quantum/messages.js";
import { QuantumService, type QuantumAsset, type QuantumRail } from "../src/quantum/service.js";
import type { QuantumPolicy } from "../src/quantum/vault.js";

export async function serviceFixture(
  migrationVersions: readonly number[] = [1, 2, 3, 21],
  assets: QuantumAsset[] = [{ mint: SOL_ASSET, symbol: "SOL", decimals: 9 }],
  port: 55439 | 55441 = 55439,
) {
  const schema = `test_pq_${randomBytes(6).toString("hex")}`;
  const db = new Database(
    `postgresql://zer0_candidate:local-test-only@127.0.0.1:${port}/zer0_candidate`,
    schema,
    migrationVersions,
    { isolateQuantumLocks: true },
  );
  await db.migrate();
  const program = Keypair.generate().publicKey,
    config = Keypair.generate().publicKey,
    payer = Keypair.generate().publicKey,
    domain = randomBytes(32);
  const keys = new Map<string, Uint8Array>(),
    policies = new Map<string, QuantumPolicy>(),
    proofs = new Map<string, { key: string; command: QuantumCommand }>();
  const receipts = new Map<
    string,
    {
      policy: string;
      asset: string;
      amount: string;
      direction: number;
      wallet: string;
      nonce: Uint8Array;
    }
  >();
  const operator = RecoveryKey.generate(),
    opRecord = Keypair.generate().publicKey.toBase58();
  keys.set(opRecord, operator.publicKey);
  let slot = 100;
  const rail: QuantumRail = {
    program,
    config,
    payer,
    connection: {
      async getGenesisHash() {
        return "isolated-test-chain";
      },
    } as Connection,
    async configuration() {
      return { operatorKey: opRecord, domain };
    },
    policyAddress(nonce) {
      return PublicKey.findProgramAddressSync(
        [Buffer.from("policy"), config.toBuffer(), Buffer.from(nonce)],
        program,
      )[0];
    },
    receiptAddress(nonce, direction, payerKey = payer) {
      return PublicKey.findProgramAddressSync(
        [
          Buffer.from(direction),
          config.toBuffer(),
          Buffer.from(nonce),
          payerKey.toBuffer(),
        ],
        program,
      )[0];
    },
    async createKey(publicKey, allocation = Keypair.generate()) {
      keys.set(allocation.publicKey.toBase58(), publicKey);
      return allocation.publicKey.toBase58();
    },
    async publicKey(record) {
      const key = keys.get(record);
      if (!key) throw new Error("Unknown key");
      return key;
    },
    async policy(policy) {
      const state = policies.get(policy);
      if (!state) throw new Error("Unknown policy");
      return { ...state };
    },
    async policyWithContext(policy) {
      return { policy: await rail.policy(policy), slot };
    },
    async clockWithContext() {
      return { unixTimestamp: Math.floor(Date.now() / 1000), slot };
    },
    async proof(key, command, signature) {
      if (
        !verifyQuantum(
          await rail.publicKey(key),
          quantumMessage(
            program.toBase58(),
            config.toBase58(),
            domain,
            command,
          ),
          signature,
        )
      )
        throw new Error("Bad signature");
      const address = Keypair.generate().publicKey;
      proofs.set(address.toBase58(), { key, command });
      return address;
    },
    async register(proof, policy) {
      const p = proofs.get(proof.toBase58())!;
      policies.set(policy.toBase58(), {
        address: policy.toBase58(),
        keyRecord: p.key,
        wallet: p.command.destination,
        epoch: "0",
        nonce: p.command.nonce,
      });
      slot++;
      return "registered";
    },
    async recover(proof, policy, nextKey) {
      const p = proofs.get(proof.toBase58())!,
        old = await rail.policy(policy.toBase58());
      if (p.key !== old.keyRecord || p.command.epoch !== old.epoch)
        throw new Error("Stale key");
      if (
        !Buffer.from(keyFingerprint(await rail.publicKey(nextKey))).equals(
          p.command.nextKeyHash,
        )
      )
        throw new Error("Key mismatch");
      policies.set(policy.toBase58(), {
        ...old,
        keyRecord: nextKey,
        wallet: p.command.destination,
        epoch: (BigInt(old.epoch) + 1n).toString(),
      });
      slot++;
      return "recovered";
    },
    async receipt(address) {
      const r = receipts.get(address);
      if (!r) throw new Error("Receipt absent");
      return r;
    },
    async findReceipt(address) {
      return receipts.get(address) ?? null;
    },
    depositInstruction() {
      throw new Error("Not used");
    },
    withdrawInstruction(command, ownerProof, operatorProof) {
      return new TransactionInstruction({
        programId: program,
        keys: [],
        data: Buffer.from(
          JSON.stringify({
            command: {
              ...command,
              nonce: Buffer.from(command.nonce).toString("base64"),
              nextKeyHash: Buffer.from(command.nextKeyHash).toString("base64"),
            },
            ownerProof: ownerProof.toBase58(),
            operatorProof: operatorProof.toBase58(),
          }),
        ),
      });
    },
    async submit(instructions) {
      const data = JSON.parse(instructions[0]!.data.toString());
      const owner = proofs.get(data.ownerProof)!,
        op = proofs.get(data.operatorProof)!,
        current = await rail.policy(owner.command.policy);
      if (
        owner.key !== current.keyRecord ||
        owner.command.epoch !== current.epoch ||
        op.key !== opRecord
      )
        throw new Error("Not authorized");
      const cmd = owner.command,
        address = rail.receiptAddress(cmd.nonce, "out").toBase58();
      receipts.set(address, {
        policy: cmd.policy,
        asset: cmd.asset,
        amount: cmd.amount,
        direction: 1,
        wallet: cmd.destination,
        nonce: cmd.nonce,
      });
      return "public-payout";
    },
  };
  const service = new QuantumService(
    db,
    rail,
    domain,
    assets,
    "localnet",
  );
  await service.initialize();
  async function enroll(
    key = RecoveryKey.generate(),
    wallet = Keypair.generate().publicKey.toBase58(),
  ) {
    const plan = await service.prepareEnrollment({
      wallet,
      publicKey: Buffer.from(key.publicKey).toString("base64"),
    });
    await service.completePlan(
      "enroll",
      plan.id,
      Buffer.from(key.sign(Buffer.from(plan.message, "base64"))).toString(
        "base64",
      ),
    );
    const challenge = await service.challenge(plan.policy);
    const session = await service.login(
      challenge.id,
      Buffer.from(key.sign(Buffer.from(challenge.message, "base64"))).toString(
        "base64",
      ),
    );
    return { key, wallet, policy: plan.policy, token: session.token, plan };
  }
  async function credit(policy: string, value = "1000") {
    const address = Keypair.generate().publicKey.toBase58();
    receipts.set(address, {
      policy,
      asset: SOL_ASSET,
      amount: value,
      direction: 0,
      wallet: Keypair.generate().publicKey.toBase58(),
      nonce: randomBytes(32),
    });
    await service.observeDeposit(address, policy);
  }
  return {
    db,
    service,
    rail,
    operator,
    policies,
    proofs,
    keys,
    receipts,
    enroll,
    credit,
    async close() {
      operator.destroy();
      await db.pool.query(`DROP SCHEMA ${schema} CASCADE`);
      await db.close();
    },
  };
}
