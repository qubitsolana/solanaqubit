import {
  Connection,
  Keypair,
  PublicKey,
  Transaction,
  type TransactionInstruction,
} from "@solana/web3.js";
import { svmConnection } from "./svm.js";
import { QuantumVault, QUANTUM_PROGRAM } from "../src/quantum/vault.js";
import { RecoveryKey, keyFingerprint } from "../src/quantum/crypto.js";
import {
  quantumMessage,
  REGISTER,
  SOL_ASSET,
  type QuantumCommand,
} from "../src/quantum/messages.js";
import { randomBytes } from "node:crypto";

export async function quantumFixture() {
  const program = new PublicKey(QUANTUM_PROGRAM);
  const bank = svmConnection(program, "zer0_quantum_vault.so");
  const clock = bank.svm.getClock();
  clock.unixTimestamp = BigInt(Math.floor(Date.now() / 1000));
  bank.svm.setClock(clock);
  const payer = Keypair.generate();
  const wallet = Keypair.generate();
  await bank.requestAirdrop(payer.publicKey, 10_000_000_000);
  await bank.requestAirdrop(wallet.publicKey, 1_000_000_000);
  const connection = bank as unknown as Connection;
  const submit = async (
    instructions: TransactionInstruction[],
    extra: Keypair[] = [],
  ) => {
    bank.expireBlockhash();
    const block = await bank.getLatestBlockhash();
    const tx = new Transaction({
      feePayer: payer.publicKey,
      recentBlockhash: block.blockhash,
    }).add(...instructions);
    tx.sign(payer, ...extra);
    return bank.sendRawTransaction(tx.serialize());
  };
  const config = PublicKey.findProgramAddressSync(
    [Buffer.from("config"), payer.publicKey.toBuffer()],
    program,
  )[0];
  const vault = new QuantumVault(
    connection,
    program.toBase58(),
    config.toBase58(),
    payer.publicKey.toBase58(),
    submit,
  );
  const operator = RecoveryKey.generate();
  const operatorRecord = await vault.createKey(operator.publicKey);
  const domain = randomBytes(32);
  await vault.initialize(operatorRecord, domain);
  const user = RecoveryKey.generate();
  const keyRecord = await vault.createKey(user.publicKey);
  const nonce = randomBytes(32),
    policy = vault.policyAddress(nonce).toBase58();
  const expiry = () => String(Number(bank.svm.getClock().unixTimestamp) + 600);
  const sign = (key: RecoveryKey, cmd: QuantumCommand) =>
    key.sign(quantumMessage(QUANTUM_PROGRAM, config.toBase58(), domain, cmd));
  const command: QuantumCommand = {
    kind: REGISTER,
    policy,
    epoch: "0",
    nonce,
    asset: SOL_ASSET,
    amount: "0",
    destination: wallet.publicKey.toBase58(),
    nextKey: keyRecord,
    nextKeyHash: keyFingerprint(user.publicKey),
    expiresAt: expiry(),
  };
  const proof = await vault.proof(keyRecord, command, sign(user, command));
  await vault.register(proof, new PublicKey(policy));
  return {
    bank,
    connection,
    payer,
    wallet,
    vault,
    operator,
    operatorRecord,
    domain,
    user,
    keyRecord,
    policy,
    expiry,
    sign,
    submit,
  };
}
