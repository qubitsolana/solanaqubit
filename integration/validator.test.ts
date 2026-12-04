import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import {
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionInstruction,
} from "@solana/web3.js";
import {
  VaultClient,
  TOKEN_PROGRAM,
  ASSOCIATED_PROGRAM,
  tokenAddress,
  discriminator,
} from "../src/vault.js";
import { SettlementWorker } from "../src/settlement.js";
import { projectLegacyArchiveTransaction } from "../src/legacy-cutover-archive.js";
import { assertArchiveProbeCapability } from "../src/legacy-rpc-probe-capabilities.js";
import { fixture, signed } from "../tests/support.js";
import { setTimeout } from "node:timers/promises";
import { assertSolanaGenesis } from "../src/network.js";
import { archiveRequest } from "./archive-validator-support.js";

const rpc = "http://127.0.0.1:18991";
const program = new PublicKey("B6cPFKXvUfofqHcjGQo3mfpw54RYwpyr2EdQUudKL8Ut");
const m = (pubkey: PublicKey, isWritable = false, isSigner = false) => ({
  pubkey,
  isWritable,
  isSigner,
});

test(
  "independent vault executes deposits and payouts on an isolated Solana validator",
  { timeout: 180000 },
  async (t) => {
    const f = await fixture();
    t.after(() => f.close());
    const c = new Connection(rpc, "finalized");
    let genesis = "";
    for (let attempt = 0; attempt < 120; attempt++) {
      try {
        genesis = await c.getGenesisHash();
        break;
      } catch {
        await setTimeout(500);
      }
    }
    assert(genesis, "The isolated validator did not start");
    assertSolanaGenesis("localnet", genesis);
    assert.equal(
      (await c.getAccountInfo(program))?.executable,
      true,
      "Build and preload the fresh vault program first",
    );
    const admin = Keypair.generate(),
      operator = Keypair.generate(),
      alice = f.alice,
      bob = f.bob,
      mint = Keypair.generate();
    const confirm = async (signature: string) => {
      for (let attempt = 0; attempt < 160; attempt++) {
        const status = (await c.getSignatureStatuses([signature])).value[0];
        if (status?.err) throw new Error(JSON.stringify(status.err));
        if (status?.confirmationStatus === "finalized") return;
        await setTimeout(250);
      }
      throw new Error("Local transaction did not finalize");
    };
    for (const k of [admin, operator, alice, bob])
      await confirm(await c.requestAirdrop(k.publicKey, 2_000_000_000));
    const submit = async (
      instructions: TransactionInstruction[],
      signers: Keypair[],
    ) => {
      const latest = await c.getLatestBlockhash("finalized");
      const tx = new Transaction({
        feePayer: signers[0]!.publicKey,
        blockhash: latest.blockhash,
        lastValidBlockHeight: latest.lastValidBlockHeight,
      }).add(...instructions);
      tx.sign(...signers);
      const signature = await c.sendRawTransaction(tx.serialize(), {
        skipPreflight: false,
        preflightCommitment: "finalized",
      });
      await confirm(signature);
      return signature;
    };
    const config = PublicKey.findProgramAddressSync(
      [Buffer.from("config"), admin.publicKey.toBuffer()],
      program,
    )[0];
    const vault = new VaultClient(c, program.toBase58(), config.toBase58());
    await submit(
      [
        new TransactionInstruction({
          programId: program,
          keys: [
            m(admin.publicKey, true, true),
            m(config, true),
            m(SystemProgram.programId),
          ],
          data: Buffer.concat([
            discriminator("global", "initialize"),
            operator.publicKey.toBuffer(),
          ]),
        }),
      ],
      [admin],
    );
    await submit(
      [
        SystemProgram.createAccount({
          fromPubkey: admin.publicKey,
          newAccountPubkey: mint.publicKey,
          space: 82,
          lamports: await c.getMinimumBalanceForRentExemption(82),
          programId: TOKEN_PROGRAM,
        }),
        new TransactionInstruction({
          programId: TOKEN_PROGRAM,
          keys: [m(mint.publicKey, true)],
          data: Buffer.concat([
            Buffer.from([20, 6]),
            admin.publicKey.toBuffer(),
            Buffer.from([0]),
          ]),
        }),
      ],
      [admin, mint],
    );
    const ata = (owner: PublicKey) =>
      new TransactionInstruction({
        programId: ASSOCIATED_PROGRAM,
        keys: [
          m(admin.publicKey, true, true),
          m(tokenAddress(owner, mint.publicKey), true),
          m(owner),
          m(mint.publicKey),
          m(SystemProgram.programId),
          m(TOKEN_PROGRAM),
        ],
        data: Buffer.from([1]),
      });
    await submit([ata(alice.publicKey), ata(bob.publicKey)], [admin]);
    const minted = Buffer.alloc(9);
    minted[0] = 7;
    minted.writeBigUInt64LE(10_000_000n, 1);
    await submit(
      [
        new TransactionInstruction({
          programId: TOKEN_PROGRAM,
          keys: [
            m(mint.publicKey, true),
            m(tokenAddress(alice.publicKey, mint.publicKey), true),
            m(admin.publicKey, false, true),
          ],
          data: minted,
        }),
      ],
      [admin],
    );
    const policy = PublicKey.findProgramAddressSync(
      [Buffer.from("asset"), config.toBuffer(), mint.publicKey.toBuffer()],
      program,
    )[0];
    await submit(
      [
        new TransactionInstruction({
          programId: program,
          keys: [
            m(admin.publicKey, true, true),
            m(config),
            m(mint.publicKey),
            m(policy, true),
            m(tokenAddress(config, mint.publicKey), true),
            m(TOKEN_PROGRAM),
            m(ASSOCIATED_PROGRAM),
            m(SystemProgram.programId),
          ],
          data: Buffer.concat([
            discriminator("global", "set_asset"),
            Buffer.from([1]),
          ]),
        }),
      ],
      [admin],
    );
    const nonce = randomBytes(32),
      deposit = vault.depositInstruction(
        alice.publicKey.toBase58(),
        mint.publicKey.toBase58(),
        "1000000",
        nonce,
      );
    const depositSignature = await submit([deposit], [alice]);
    const depositStatus = (await c.getSignatureStatuses([depositSignature])).value[0];
    assert(depositStatus?.confirmationStatus === "finalized");
    const depositSlot = depositStatus.slot;
    const depositBlock = await archiveRequest<{ transactions: { transaction: { signatures: string[] } }[] }>(
      depositSlot, "getBlock", [depositSlot, {
        commitment: "finalized", encoding: "json", transactionDetails: "full", maxSupportedTransactionVersion: 1, rewards: false,
      }],
    );
    const archivedDeposit = depositBlock.result?.transactions.find(({ transaction }) => transaction.signatures[0] === depositSignature);
    assert(archivedDeposit, "The isolated vault deposit must have a full finalized archive receipt");
    assertArchiveProbeCapability("token-cpi", projectLegacyArchiveTransaction(archivedDeposit), archivedDeposit, []);
    const receipt = vault
      .depositAddress(alice.publicKey.toBase58(), nonce)
      .toBase58();
    const verified = await vault.verifiedDeposit(receipt);
    assert.equal(verified.amount, "1000000");
    assert.equal(verified.owner, alice.publicKey.toBase58());
    await f.ledger.addAsset(mint.publicKey.toBase58(), "TEST", 6);
    await f.ledger.deposit(verified, receipt);
    await f.ledger.deposit(verified, receipt);
    await assert.rejects(
      submit([deposit], [alice]),
      "Deposit receipt must prevent replay",
    );
    await f.ledger.transfer({
      id: "send:validator-transfer",
      mint: mint.publicKey.toBase58(),
      owner: alice.publicKey.toBase58(),
      recipient: bob.publicKey.toBase58(),
      amount: "300000",
    });
    await f.ledger.withdraw({
      id: "withdraw:validator-payout",
      mint: mint.publicKey.toBase58(),
      owner: bob.publicKey.toBase58(),
      recipient: bob.publicKey.toBase58(),
      amount: "300000",
    });
    const signer = {
      publicKey: operator.publicKey.toBase58(),
      async sign(bytes: Uint8Array) {
        return Buffer.from(
          signed(operator, Buffer.from(bytes).toString("base64")),
          "base64",
        );
      },
    };
    // Wallet-message helper signs text; transaction signing signs the original bytes.
    const { createPrivateKey, sign } = await import("node:crypto");
    const key = createPrivateKey({
      key: Buffer.concat([
        Buffer.from("302e020100300506032b657004220420", "hex"),
        Buffer.from(operator.secretKey.subarray(0, 32)),
      ]),
      format: "der",
      type: "pkcs8",
    });
    signer.sign = async (bytes) => sign(null, bytes, key);
    const worker = new SettlementWorker(f.db, f.ledger, vault, signer);
    await worker.tick();
    const job = (await f.db.pool.query("SELECT * FROM payout_jobs")).rows[0];
    assert.equal(job.phase, "submitted");
    await confirm(job.signature);
    await worker.tick();
    assert.equal(
      (await f.ledger.operations(bob.publicKey.toBase58()))[0]?.status,
      "released",
    );
    assert.equal(
      (
        await c.getTokenAccountBalance(
          tokenAddress(bob.publicKey, mint.publicKey),
        )
      ).value.amount,
      "300000",
    );
    assert.equal(
      (await c.getTokenAccountBalance(tokenAddress(config, mint.publicKey)))
        .value.amount,
      "700000",
    );
    assert((await f.ledger.audit()).every((row) => row.balanced));
    const request = {
      id: job.id,
      mint: mint.publicKey.toBase58(),
      recipient: bob.publicKey.toBase58(),
      amount: "300000",
      payoutId: job.payout_id,
    };
    assert.equal(await vault.payoutExists(request), true);
    const duplicate = await vault.prepare(request, signer);
    await assert.rejects(
      vault.broadcast(duplicate.encoded),
      "Consumed payout ID must prevent another transfer",
    );
    await assert.rejects(vault.verifiedDeposit(alice.publicKey.toBase58()));
    const bad = await vault.prepare(
      { ...request, payoutId: randomBytes(32) },
      {
        publicKey: alice.publicKey.toBase58(),
        async sign(bytes) {
          const k = createPrivateKey({
            key: Buffer.concat([
              Buffer.from("302e020100300506032b657004220420", "hex"),
              Buffer.from(alice.secretKey.subarray(0, 32)),
            ]),
            format: "der",
            type: "pkcs8",
          });
          return sign(null, bytes, k);
        },
      },
    );
    await assert.rejects(
      vault.broadcast(bad.encoded),
      "An ordinary wallet cannot release escrow",
    );
  },
);
