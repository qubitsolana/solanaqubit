import { test } from "node:test";
import assert from "node:assert/strict";
import { ComputeBudgetProgram, Keypair, PublicKey, SystemProgram } from "@solana/web3.js";
import {
  legacyDepositEventId,
  readLegacyMintSourceEvent,
  verifyLegacyDepositCredit,
  verifyLegacyWithdrawalRemint,
} from "../src/legacy-deposit-credit.js";
import { ASSOCIATED_PROGRAM, encode58, tokenAddress, TOKEN_PROGRAM } from "../src/vault.js";

const memoProgram = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr";
const token2022 = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";

function fixture(tokenProgram = token2022, loadedDestination = false) {
  const recipient = Keypair.generate().publicKey;
  const authority = Keypair.generate().publicKey;
  const mint = Keypair.generate().publicKey;
  const other = Keypair.generate().publicKey.toBase58();
  const destination = tokenAddress(recipient, mint, new PublicKey(tokenProgram)).toBase58();
  const deposit = {
    signature: encode58(Buffer.alloc(64, 4)),
    instructionIndex: 3,
    innerIndex: 2,
    recipient: recipient.toBase58(),
    amount: "157",
  };
  const expected = {
    channelMint: mint.toBase58(),
    mintAuthority: authority.toBase58(),
    tokenProgram,
  };
  const sourceEventId = legacyDepositEventId(deposit);
  const marker = `private_channel:mint-idempotency:${sourceEventId}`;
  const privateSignature = encode58(Buffer.alloc(64, 8));
  const mintData = Buffer.alloc(9);
  mintData[0] = 7;
  mintData.writeBigUInt64LE(157n, 1);
  const staticKeys = [expected.mintAuthority, expected.channelMint, tokenProgram, memoProgram, other];
  const memo = { programIdIndex: 3, accounts: [0], data: encode58(Buffer.from(marker)) };
  const mintTo = { programIdIndex: 2, accounts: [1, 5, 0], data: encode58(mintData) };
  const message = {
    header: { numRequiredSignatures: 1, numReadonlySignedAccounts: 0, numReadonlyUnsignedAccounts: 3 },
    accountKeys: loadedDestination ? staticKeys : [...staticKeys, destination],
    instructions: [memo, mintTo],
  };
  const meta = {
    err: null as unknown,
    innerInstructions: [] as { index: number; instructions: typeof message.instructions }[],
    ...(loadedDestination && { loadedAddresses: { writable: [destination], readonly: [] } }),
  };
  const result = {
    slot: 42,
    transaction: { signatures: [privateSignature], message },
    meta,
  };
  const evidence = { sourceEventId, slot: result.slot, transaction: result };
  return { deposit, expected, evidence, result, meta, privateSignature, marker, memo, mintTo, other };
}

test("legacy deposit event identity preserves the published SourceEventId vectors", () => {
  assert.equal(
    legacyDepositEventId({ signature: "sig-xyz", instructionIndex: 3, innerIndex: 2 }),
    "FdWXgg6U7JCJ6vqmped1SzickKQKw6xdpongJaaNDznN",
  );
  const event = { signature: "sig", instructionIndex: 0, innerIndex: null };
  assert.equal(legacyDepositEventId(event), "E8kpWjKC4dYwBVzpiiVhcPjwy8ZBSvxAUAUkgQ5nQFKj");
  assert.notEqual(legacyDepositEventId({ ...event, innerIndex: 0 }), legacyDepositEventId(event));
  assert.throws(() => legacyDepositEventId({ ...event, instructionIndex: 2 ** 31 }), /index/);
});

test("finalized credit proves the exact source memo and authorized SPL MintTo", () => {
  for (const tokenProgram of [TOKEN_PROGRAM.toBase58(), token2022]) {
    for (const loadedDestination of [false, true]) {
      const f = fixture(tokenProgram, loadedDestination);
      assert.equal(
        verifyLegacyDepositCredit(f.deposit, f.evidence, f.expected),
        f.privateSignature,
      );
    }
  }
});

test("credit rejects failed or unbound compiled transaction evidence", () => {
  const f = fixture();
  const verify = () => verifyLegacyDepositCredit(f.deposit, f.evidence, f.expected);
  f.evidence.slot++;
  assert.throws(verify, /transaction slot/);
  f.evidence.slot--;
  f.meta.err = { InstructionError: [1, "InvalidInstructionData"] };
  assert.throws(verify, /did not succeed/);
  f.meta.err = null;
  f.evidence.sourceEventId = legacyDepositEventId({ ...f.deposit, innerIndex: 0 });
  assert.throws(verify, /different source event/);
  f.evidence.sourceEventId = legacyDepositEventId(f.deposit);
  f.result.transaction.signatures[0] = "1111";
  assert.throws(verify, /canonical Solana signature/);
});

test("credit requires a single exact deposit memo and rejects duplicate CPI mints", () => {
  const f = fixture();
  const verify = () => verifyLegacyDepositCredit(f.deposit, f.evidence, f.expected);
  f.memo.data = encode58(Buffer.from(f.marker + "extra"));
  assert.throws(verify, /exactly one top-level memo/);
  const remint = encode58(Buffer.from(f.marker.replace("mint-idempotency", "remint")));
  f.memo.data = remint;
  assert.throws(verify, /exactly one top-level memo/);
  f.memo.data = encode58(Buffer.from(f.marker));
  f.result.transaction.message.instructions.push(f.memo);
  assert.throws(verify, /exactly one top-level memo/);
  f.result.transaction.message.instructions.pop();
  f.result.transaction.message.instructions.push({ ...f.memo, data: remint });
  assert.throws(verify, /exactly one top-level memo/);
  f.result.transaction.message.instructions.pop();
  f.meta.innerInstructions.push({ index: 1, instructions: [f.mintTo] });
  assert.throws(verify, /exactly one top-level MintTo/);
  f.meta.innerInstructions.pop();
  f.result.transaction.message.instructions.push(f.mintTo);
  assert.throws(verify, /exactly one top-level MintTo/);
});

test("legacy evidence without CPI recording accepts only known non-minting helper instructions", () => {
  const f = fixture();
  const { message } = f.result.transaction;
  const ataProgramIndex = message.accountKeys.push(ASSOCIATED_PROGRAM.toBase58()) - 1;
  const systemProgramIndex = message.accountKeys.push(SystemProgram.programId.toBase58()) - 1;
  const recipientIndex = message.accountKeys.push(f.deposit.recipient) - 1;
  const withdrawProgramIndex = message.accountKeys.push("J231K9UEpS4y4KAPwGc4gsMNCjKFRMYcQBcjVW7vBhVi") - 1;
  const configIndex = message.accountKeys.push(Keypair.generate().publicKey.toBase58()) - 1;
  const budgetIndex = message.accountKeys.push(ComputeBudgetProgram.programId.toBase58()) - 1;
  const ata = {
    programIdIndex: ataProgramIndex,
    accounts: [0, 5, recipientIndex, 1, systemProgramIndex, 2],
    data: encode58(Uint8Array.of(1)),
  };
  const withdrawConfig = Buffer.alloc(58);
  withdrawConfig[0] = 1;
  message.instructions.unshift(
    { programIdIndex: budgetIndex, accounts: [], data: encode58(Uint8Array.of(2, 0, 0, 2, 0)) },
    { programIdIndex: withdrawProgramIndex, accounts: [0, 1, configIndex, systemProgramIndex], data: encode58(withdrawConfig) },
    ata,
  );
  const evidence = {
    ...f.evidence,
    transaction: { ...f.result, meta: { ...f.meta, innerInstructions: null } },
  };
  const verify = () => verifyLegacyDepositCredit(f.deposit, evidence, f.expected);
  assert.equal(verify(), f.privateSignature);
  ata.data = encode58(Uint8Array.of(2));
  assert.throws(verify, /unreviewed instruction/);
  ata.data = encode58(Uint8Array.of(1));
  message.instructions.push({ programIdIndex: 4, accounts: [0], data: "2" });
  assert.throws(verify, /unreviewed instruction/);
});

test("credit rejects mismatched destination, authority, token program, mint and atoms", () => {
  const f = fixture();
  for (const altered of [
    { ...f.expected, channelMint: f.other },
    { ...f.expected, mintAuthority: f.other },
    { ...f.expected, tokenProgram: TOKEN_PROGRAM.toBase58() },
  ]) {
    assert.throws(
      () => verifyLegacyDepositCredit(f.deposit, f.evidence, altered),
      /MintTo differs/,
    );
  }
  for (const altered of [
    { ...f.deposit, recipient: f.other },
    { ...f.deposit, amount: "158" },
  ]) {
    assert.throws(
      () => verifyLegacyDepositCredit(altered, f.evidence, f.expected),
      /MintTo differs/,
    );
  }
  f.mintTo.accounts[2] = 4;
  assert.throws(
    () => verifyLegacyDepositCredit(f.deposit, f.evidence, { ...f.expected, mintAuthority: f.other }),
    /MintTo differs/,
  );
});

function remintFixture(tokenProgram = token2022, loadedDestination = false) {
  const f = fixture(tokenProgram, loadedDestination);
  const withdrawal = { ...f.deposit, initiator: f.deposit.recipient, recipient: f.other };
  const remintMarker = `private_channel:remint:${legacyDepositEventId(withdrawal)}`;
  f.memo.data = encode58(Buffer.from(remintMarker));
  return { ...f, withdrawal, remintMarker };
}

test("a withdrawal remint uses the real source memo and credits the burn initiator", () => {
  for (const tokenProgram of [TOKEN_PROGRAM.toBase58(), token2022]) {
    for (const loadedDestination of [false, true]) {
      const f = remintFixture(tokenProgram, loadedDestination);
      assert.notEqual(f.withdrawal.initiator, f.withdrawal.recipient);
      assert.equal(
        verifyLegacyWithdrawalRemint(f.withdrawal, f.evidence, f.expected),
        f.privateSignature,
      );
      const recorded = readLegacyMintSourceEvent(f.result);
      assert.equal(recorded?.kind, "remint");
      assert.equal(recorded?.sourceEventId, f.evidence.sourceEventId);
      assert.throws(() => verifyLegacyDepositCredit(f.deposit, f.evidence, f.expected), /exactly one top-level memo/);
    }
  }

  const f = remintFixture();
  const verify = () => verifyLegacyWithdrawalRemint(f.withdrawal, f.evidence, f.expected);
  const destinationIndex = f.mintTo.accounts[1]!;
  const initiatorAta = f.result.transaction.message.accountKeys[destinationIndex]!;
  f.result.transaction.message.accountKeys[destinationIndex] = tokenAddress(
    new PublicKey(f.withdrawal.recipient),
    new PublicKey(f.expected.channelMint),
    new PublicKey(f.expected.tokenProgram),
  ).toBase58();
  assert.throws(verify, /MintTo differs/);
  f.result.transaction.message.accountKeys[destinationIndex] = initiatorAta;
  assert.throws(
    () => verifyLegacyWithdrawalRemint({ ...f.withdrawal, amount: "156" }, f.evidence, f.expected),
    /MintTo differs/,
  );
  assert.throws(
    () => verifyLegacyWithdrawalRemint({ ...f.withdrawal, innerIndex: null }, f.evidence, f.expected),
    /different source event/,
  );
  f.mintTo.accounts[2] = 4;
  assert.throws(verify, /MintTo differs/);
});

test("remint verification accepts the initiator ATA helper without recorded CPI", () => {
  const f = remintFixture();
  const { message } = f.result.transaction;
  const ataProgramIndex = message.accountKeys.push(ASSOCIATED_PROGRAM.toBase58()) - 1;
  const systemIndex = message.accountKeys.push(SystemProgram.programId.toBase58()) - 1;
  const initiatorIndex = message.accountKeys.push(f.withdrawal.initiator) - 1;
  const ata = {
    programIdIndex: ataProgramIndex,
    accounts: [0, 5, initiatorIndex, 1, systemIndex, 2],
    data: encode58(Uint8Array.of(1)),
  };
  message.instructions.unshift(ata);
  const evidence = {
    ...f.evidence, transaction: { ...f.result, meta: { ...f.meta, innerInstructions: null } },
  };
  const verify = () => verifyLegacyWithdrawalRemint(f.withdrawal, evidence, f.expected);
  assert.equal(verify(), f.privateSignature);
  ata.accounts[2] = 4;
  assert.throws(verify, /unreviewed remint instruction/);
  ata.accounts[2] = initiatorIndex;
  message.instructions.push({ programIdIndex: 4, accounts: [0], data: "2" });
  assert.throws(verify, /unreviewed remint instruction/);
});

test("the private archive scan ignores failed and unrelated records and rejects malformed remints", () => {
  const ordinary = fixture();
  assert.equal(readLegacyMintSourceEvent(ordinary.result)?.kind, "deposit");
  ordinary.memo.data = encode58(Buffer.from("Unrelated memo ".repeat(25)));
  assert.equal(readLegacyMintSourceEvent(ordinary.result), undefined);
  const f = remintFixture();
  const read = () => readLegacyMintSourceEvent(f.result);
  f.meta.err = { InstructionError: [1, "InvalidInstructionData"] };
  assert.equal(read(), undefined);
  f.meta.err = undefined;
  assert.throws(read, /no final result/);
  f.meta.err = null;

  const { instructions } = f.result.transaction.message;
  instructions.push({ ...f.memo, data: encode58(Buffer.from(f.marker)) });
  assert.throws(read, /Ambiguous deposit or remint markers/);
  instructions.pop();
  f.memo.data = encode58(Buffer.from("private_channel:remint:0"));
  assert.throws(read, /canonical top-level remint marker/);
  f.memo.data = encode58(Buffer.from(f.remintMarker));
  instructions.pop();
  assert.throws(read, /exactly one top-level MintTo/);
  instructions.push(f.mintTo);
  f.meta.innerInstructions.push({ index: 1, instructions: [f.mintTo] });
  assert.throws(read, /exactly one top-level MintTo/);
  f.meta.innerInstructions.pop();
  f.mintTo.accounts[2] = 4;
  assert.throws(read, /does not contain an authorized MintTo/);
});
