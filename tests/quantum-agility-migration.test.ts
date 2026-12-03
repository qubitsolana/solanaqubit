import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { Keypair, PublicKey } from "@solana/web3.js";
import { address, lamports } from "@solana/kit";
import { quantumFixture } from "./quantum-fixture.js";
import {
  MIGRATE,
  SOL_ASSET,
  type QuantumCommand,
} from "../src/quantum/messages.js";
import {
  migrationInstruction,
  migrationStateHash,
  migrationTargetHash,
  type MigrationTarget,
} from "../src/quantum/migration.js";
import { TOKEN_PROGRAM, tokenAddress } from "../src/vault.js";
import { findFinalizedMigrationReceipt } from "../src/quantum/migration-receipt.js";

const sha = (b: Uint8Array) => createHash("sha256").update(b).digest();
test("owner-authorized immutable-vault migration binds code, state and destination, consumes once and never uses the old wallet", async (t) => {
  const f = await quantumFixture();
  t.after(() => {
    f.user.destroy();
    f.operator.destroy();
  });
  const program = Keypair.generate().publicKey,
    config = Keypair.generate().publicKey,
    policy = Keypair.generate().publicKey;
  const loader = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
  const [dataAddress] = PublicKey.findProgramAddressSync(
    [program.toBuffer()],
    loader,
  );
  const [pool] = PublicKey.findProgramAddressSync(
    [Buffer.from("sol"), config.toBuffer()],
    program,
  );
  const code = randomBytes(128),
    configuration = randomBytes(80),
    state = randomBytes(120);
  const programData = Buffer.alloc(45 + code.length);
  programData.writeUInt32LE(3);
  programData[12] = 0;
  code.copy(programData, 45);
  const executable = Buffer.alloc(36);
  executable.writeUInt32LE(2);
  dataAddress.toBuffer().copy(executable, 4);
  const set = (
    key: PublicKey,
    owner: PublicKey,
    data: Buffer,
    isExecutable = false,
  ) =>
    f.bank.svm.setAccount({
      address: address(key.toBase58()),
      programAddress: address(owner.toBase58()),
      data,
      executable: isExecutable,
      lamports: lamports(1_000_000_000n),
      space: BigInt(data.length),
    });
  // These synthetic target metadata accounts test the source program's checks;
  // they are not evidence of a deployed future verifier or target-ledger import.
  set(program, loader, executable, true);
  set(dataAddress, loader, programData);
  set(config, program, configuration);
  set(policy, program, state);
  set(pool, program, Buffer.alloc(41));
  const target: MigrationTarget = {
    program: program.toBase58(),
    config: config.toBase58(),
    policy: policy.toBase58(),
    vault: pool.toBase58(),
    codeHash: sha(code),
    stateHash: migrationStateHash(configuration, state),
    keyFingerprint: randomBytes(32),
    codeLength: code.length,
    protocolVersion: 2,
    suiteId: 2,
  };
  const command: QuantumCommand = {
    kind: MIGRATE,
    policy: f.policy,
    epoch: "0",
    nonce: randomBytes(32),
    asset: SOL_ASSET,
    amount: "2000000",
    destination: target.vault,
    nextKey: target.program,
    nextKeyHash: migrationTargetHash(target),
    expiresAt: f.expiry(),
  };
  const sourceDeployment = {
    genesisHash: await f.connection.getGenesisHash(),
    programId: f.vault.program.toBase58(),
    configId: f.vault.config.toBase58(),
  };
  await f.submit([
    f.vault.depositInstruction(f.policy, SOL_ASSET, "5000000", randomBytes(32)),
  ]);
  const owner = await f.vault.proof(
    f.keyRecord,
    command,
    f.sign(f.user, command),
  );
  const operator = await f.vault.proof(
    f.operatorRecord,
    command,
    f.sign(f.operator, command),
  );
  const instruction = () =>
    migrationInstruction(f.vault, command, owner, operator, target);
  const before = (await f.connection.getAccountInfo(pool))!.lamports;
  const mutable = Buffer.from(programData);
  mutable[12] = 1;
  set(dataAddress, loader, mutable);
  await assert.rejects(f.submit([instruction()]), /WrongMigrationTarget/);
  set(dataAddress, loader, programData);
  set(config, loader, configuration);
  await assert.rejects(f.submit([instruction()]), /WrongMigrationTarget/);
  set(config, program, configuration);
  set(dataAddress, loader, programData.subarray(0, 44));
  await assert.rejects(f.submit([instruction()]), /WrongMigrationTarget/);
  const padded = Buffer.concat([programData, Buffer.from([1])]);
  set(dataAddress, loader, padded);
  await assert.rejects(f.submit([instruction()]), /WrongMigrationTarget/);
  set(dataAddress, loader, programData);
  const changed = Buffer.from(state);
  changed[1] = changed[1]! ^ 1;
  set(policy, program, changed);
  await assert.rejects(f.submit([instruction()]), /WrongMigrationTarget/);
  set(policy, program, state);
  const patched = Buffer.from(programData);
  patched[46] = patched[46]! ^ 1;
  set(dataAddress, loader, patched);
  await assert.rejects(f.submit([instruction()]), /WrongMigrationTarget/);
  set(dataAddress, loader, programData);
  await assert.rejects(
    f.submit([migrationInstruction(f.vault, command, owner, owner, target)]),
    /WrongKey/,
  );
  assert.throws(
    () =>
      migrationInstruction(f.vault, command, owner, operator, {
        ...target,
        suiteId: 3,
      }),
    /owner-approved/,
  );
  assert.equal((await f.connection.getAccountInfo(pool))!.lamports, before);
  await f.submit([instruction()]);
  assert.equal(
    (await f.connection.getAccountInfo(pool))!.lamports,
    before + 2_000_000,
  );
  const receipt = await findFinalizedMigrationReceipt(
    f.connection,
    sourceDeployment,
    command,
    target,
  );
  assert.deepEqual(receipt, {
    address: f.vault.receiptAddress(command.nonce, "out").toBase58(),
    finalizedSlot: Number(f.bank.svm.getClock().slot),
    genesisHash: sourceDeployment.genesisHash,
    sourceProgramId: sourceDeployment.programId,
    sourceConfigId: sourceDeployment.configId,
    policy: command.policy,
    asset: SOL_ASSET,
    amount: "2000000",
    targetHash: migrationTargetHash(target).toString("hex"),
  });
  await assert.rejects(f.submit([instruction()]));
  assert.equal(
    (await f.connection.getAccountInfo(pool))!.lamports,
    before + 2_000_000,
  );

  // Classic SPL migration goes directly to the target configuration's ATA.
  const mint = Keypair.generate().publicKey;
  const mintData = Buffer.alloc(82);
  mintData[44] = 6;
  mintData[45] = 1;
  mintData.writeBigUInt64LE(1000000n, 36);
  set(mint, TOKEN_PROGRAM, mintData);
  const source = tokenAddress(f.vault.config, mint),
    destination = tokenAddress(config, mint);
  const tokenData = (owner: PublicKey, balance: bigint) => {
    const b = Buffer.alloc(165);
    mint.toBuffer().copy(b);
    owner.toBuffer().copy(b, 32);
    b.writeBigUInt64LE(balance, 64);
    b[108] = 1;
    return b;
  };
  set(source, TOKEN_PROGRAM, tokenData(f.vault.config, 1000000n));
  set(destination, TOKEN_PROGRAM, tokenData(config, 0n));
  const targetToken = { ...target, vault: destination.toBase58() };
  const tokenCommand = {
    ...command,
    nonce: randomBytes(32),
    asset: mint.toBase58(),
    amount: "250000",
    destination: destination.toBase58(),
    nextKeyHash: migrationTargetHash(targetToken),
  };
  const tp = await f.vault.proof(
    f.keyRecord,
    tokenCommand,
    f.sign(f.user, tokenCommand),
  );
  const to = await f.vault.proof(
    f.operatorRecord,
    tokenCommand,
    f.sign(f.operator, tokenCommand),
  );
  await f.submit([
    migrationInstruction(f.vault, tokenCommand, tp, to, targetToken),
  ]);
  assert.equal(
    (await f.connection.getTokenAccountBalance(destination)).value.amount,
    "250000",
  );
  assert.equal(
    (await f.connection.getTokenAccountBalance(source)).value.amount,
    "750000",
  );
  const tokenReceipt = await findFinalizedMigrationReceipt(
    f.connection,
    sourceDeployment,
    tokenCommand,
    targetToken,
  );
  assert.deepEqual(tokenReceipt, {
    address: f.vault.receiptAddress(tokenCommand.nonce, "out").toBase58(),
    finalizedSlot: Number(f.bank.svm.getClock().slot),
    genesisHash: sourceDeployment.genesisHash,
    sourceProgramId: sourceDeployment.programId,
    sourceConfigId: sourceDeployment.configId,
    policy: tokenCommand.policy,
    asset: mint.toBase58(),
    amount: "250000",
    targetHash: migrationTargetHash(targetToken).toString("hex"),
  });
});
