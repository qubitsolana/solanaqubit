import { Message, PublicKey } from "@solana/web3.js";
import { verifyWallet } from "./auth.js";
import { digest, MAX_AMOUNT, wallet } from "./domain.js";
import { decode58 } from "./encoding.js";
import { readLegacyArchiveTransactionVersion } from "./legacy-archive-transaction-version.js";
import {
  type LegacyArchiveWitness,
  type LegacyBlockAnchor,
  verifyLegacyCutoverArchive,
} from "./legacy-cutover-archive.js";
import type { reconcileLegacyEscrowCustody } from "./legacy-escrow-custody.js";
import {
  demand,
  integer,
  readLegacyEscrowEvents,
  readLegacyEscrowTransaction,
  type LegacyEscrowScope,
} from "./legacy-escrow-events.js";
import { address, position } from "./legacy-mint-gate.js";
import { readLegacyReleaseEvents } from "./legacy-release-proof.js";
import type { LegacyWithdrawalCutoverReview } from "./legacy-withdrawal-cutover.js";
import { type MigrationReceiver, validateReceiver } from "./migration.js";
import { TOKEN_PROGRAM, tokenAddress } from "./vault.js";

export type LegacyCustodyTransferReview = {
  through: LegacyBlockAnchor;
  admin: string;
  operator: string;
  payments: { mint: string; nonce: string; initiator: string }[];
};

export type LegacyCustodyTransferEvidence = {
  archives: readonly [LegacyArchiveWitness, LegacyArchiveWitness];
};

type Move = {
  scope: LegacyEscrowScope;
  decimals: number;
  amount: string;
  sourceAta: string;
  receivingAta: string;
  allowedMint: string;
  approval: LegacyCustodyTransferReview["payments"][number] | undefined;
};

type RecordFields = Record<string, unknown>;
const upgradeableLoader = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");

function record(value: unknown): RecordFields {
  demand(value !== null && typeof value === "object" && !Array.isArray(value), "missing finalized transaction fields");
  return value as RecordFields;
}

function list(value: unknown): unknown[] {
  demand(Array.isArray(value), "missing finalized transaction array");
  return value;
}

function u64(value: unknown): bigint {
  demand(typeof value === "string" && /^(0|[1-9][0-9]{0,19})$/.test(value), "invalid custody atoms or nonce");
  const atoms = BigInt(value);
  demand(atoms <= MAX_AMOUNT, "custody atoms or nonce exceed u64");
  return atoms;
}

function keysFrom(value: unknown) {
  return list(value).map((key) => {
    demand(typeof key === "string" && key.length <= 44, "invalid custody account key");
    return address(key).toBase58();
  });
}

function resolveSuccessfulTransaction(transaction: unknown) {
  const entry = record(transaction);
  const meta = record(entry.meta);
  if (meta.err !== null) return null;
  const envelope = record(entry.transaction);
  const message = record(envelope.message);
  const staticKeys = keysFrom(message.accountKeys);
  const version = readLegacyArchiveTransactionVersion(entry.version, message, meta);
  const usesLookups = version === 0;
  const lookups = message.addressTableLookups === undefined && !usesLookups ? [] : list(message.addressTableLookups);
  demand(usesLookups || lookups.length === 0, "custody transaction version cannot use address lookups");
  let writableCount = 0;
  let readonlyCount = 0;
  for (const raw of lookups) {
    const lookup = record(raw);
    demand(typeof lookup.accountKey === "string", "invalid custody lookup account");
    address(lookup.accountKey);
    const writable = list(lookup.writableIndexes);
    const readonly = list(lookup.readonlyIndexes);
    demand([...writable, ...readonly].every((index) => integer(index, 255)), "invalid custody lookup index");
    writableCount += writable.length;
    readonlyCount += readonly.length;
  }
  const loaded = meta.loadedAddresses === undefined ? { writable: [], readonly: [] } : record(meta.loadedAddresses);
  const resolvedWritable = keysFrom(loaded.writable);
  const resolvedReadonly = keysFrom(loaded.readonly);
  demand(resolvedWritable.length === writableCount && resolvedReadonly.length === readonlyCount,
    "custody transaction lookup addresses do not match");
  const keys = [...staticKeys, ...resolvedWritable, ...resolvedReadonly];
  demand(staticKeys.length > 0 && keys.length <= 256 && new Set(keys).size === keys.length,
    "invalid or duplicate custody account keys");
  return { version, meta, envelope, message, keys, staticKeys, writableCount };
}

function header(fields: RecordFields, staticLength: number) {
  const { numRequiredSignatures, numReadonlySignedAccounts, numReadonlyUnsignedAccounts } = record(fields.header);
  demand(integer(numRequiredSignatures, staticLength) && numRequiredSignatures > 0 &&
    integer(numReadonlySignedAccounts, numRequiredSignatures - 1) &&
    integer(numReadonlyUnsignedAccounts, staticLength - numRequiredSignatures),
  "invalid custody transaction account permissions");
  return { numRequiredSignatures, numReadonlySignedAccounts, numReadonlyUnsignedAccounts };
}

type Resolved = NonNullable<ReturnType<typeof resolveSuccessfulTransaction>>;

function isWritable(index: number, transaction: Resolved) {
  const staticLength = transaction.staticKeys.length;
  const { numRequiredSignatures, numReadonlySignedAccounts, numReadonlyUnsignedAccounts } =
    header(transaction.message, staticLength);
  if (index >= staticLength) return index < staticLength + transaction.writableCount;
  return index < numRequiredSignatures
    ? index < numRequiredSignatures - numReadonlySignedAccounts
    : index < staticLength - numReadonlyUnsignedAccounts;
}

function hasWritableAccount(transaction: Resolved, accounts: readonly string[]) {
  return accounts.some((account) => {
    const index = transaction.keys.indexOf(account);
    return index !== -1 && isWritable(index, transaction);
  });
}

function signedMessage(transaction: Resolved, review: LegacyCustodyTransferReview) {
  demand(transaction.version === undefined || transaction.version === "legacy",
    "custody release must use a legacy message without lookup addresses");
  const { message, staticKeys, envelope } = transaction;
  const permissions = header(message, staticKeys.length);
  const { numRequiredSignatures } = permissions;
  const signers = staticKeys.slice(0, numRequiredSignatures);
  const expectedSigners = new Set([staticKeys[0], review.admin, review.operator]);
  demand(signers.length === expectedSigners.size && signers.every((signer) => expectedSigners.has(signer)),
    "custody release needs the exact reviewed admin and operator signers");
  demand(typeof message.recentBlockhash === "string", "missing signed custody blockhash");
  address(message.recentBlockhash);
  const legacy = new Message({
    header: permissions,
    accountKeys: staticKeys,
    recentBlockhash: message.recentBlockhash,
    instructions: list(message.instructions).map((raw) => {
      const { programIdIndex, accounts, data } = record(raw);
      const indices = list(accounts);
      demand(integer(programIdIndex, staticKeys.length - 1) &&
        indices.every((index) => integer(index, staticKeys.length - 1)) &&
        typeof data === "string", "invalid signed custody instruction");
      return { programIdIndex, accounts: indices as number[], data };
    }),
  });
  const bytes = legacy.serialize();
  const signatures = list(envelope.signatures);
  demand(signatures.length === signers.length && signatures.every((signature, index) =>
    typeof signature === "string" && decode58(signature, 88).length === 64 &&
    verifyWallet(signers[index]!, bytes, signature)), "custody transaction message does not match its signatures");
}

function tokenAtoms(rows: unknown, index: number, owner: string, move: Move): bigint {
  const matched = list(rows).map(record).filter((row) => row.accountIndex === index);
  const row = matched[0];
  demand(matched.length === 1 && row?.owner === owner && row.mint === move.scope.mint &&
    row.programId === TOKEN_PROGRAM.toBase58(), "missing or misbound classic SPL custody balance");
  const value = record(row.uiTokenAmount);
  demand(value.decimals === move.decimals, "custody token decimals differ from the reviewed mint");
  return u64(value.amount);
}

function checkTransferCpi(transaction: Resolved, move: Move) {
  const groups = new Map(list(transaction.meta.innerInstructions).map((raw) => {
    const group = record(raw);
    return [group.index, list(group.instructions).map(record)];
  }));
  const opening = groups.get(0);
  const release = groups.get(1);
  const closing = groups.get(2);
  demand(groups.size === 3 && opening?.length === 1 && release?.length === 2 && closing?.length === 1 &&
    [...opening, ...release, ...closing].every((ix) => ix.stackHeight === 2),
  "unexpected custody release CPI sequence");
  const token = release[0]!;
  const data = Buffer.alloc(10);
  data[0] = 12;
  data.writeBigUInt64LE(u64(move.amount), 1);
  data[9] = move.decimals;
  const expected = [move.sourceAta, move.scope.mint, move.receivingAta, move.scope.instance]
    .map((account) => transaction.keys.indexOf(account));
  demand(integer(token.programIdIndex, transaction.keys.length - 1) &&
    transaction.keys[token.programIdIndex] === TOKEN_PROGRAM.toBase58() &&
    typeof token.data === "string" && decode58(token.data, 14).equals(data) &&
    JSON.stringify(token.accounts) === JSON.stringify(expected),
  "custody release lacks its exact classic SPL TransferChecked CPI");
}

function findMoves(
  witness: LegacyArchiveWitness,
  receiverConfig: string,
  review: LegacyCustodyTransferReview,
  moves: Move[],
  protectedAccounts: string[],
) {
  const done = new Map<string, {
    mint: string; amount: string; signature: string; slot: number; transactionIndex: number;
    sourceAta: string; receivingAta: string; nonce: string; initiator: string;
  }>();
  for (const { slot, transactions } of witness.blocks) {
    for (const [transactionIndex, transaction] of transactions.entries()) {
      const resolved = resolveSuccessfulTransaction(transaction);
      if (!resolved) continue;
      demand(!hasWritableAccount(resolved, protectedAccounts),
        "vault deployment or configuration was writable during custody transfer");
      for (const move of moves) {
        const { scope, approval, allowedMint, sourceAta, receivingAta } = move;
        const touchesCustody = hasWritableAccount(resolved, [allowedMint, sourceAta, receivingAta]);
        const inScope = [scope.programId, scope.instance, scope.mint].every((key) => resolved.keys.includes(key));
        const gates = inScope ? readLegacyEscrowEvents(transaction, slot, transactionIndex, scope) : [];
        const releases = inScope ? readLegacyReleaseEvents(transaction, slot, transactionIndex, {
          ...scope, tokenProgram: TOKEN_PROGRAM.toBase58(),
        }) : [];
        if (!touchesCustody && !gates.length && !releases.length) continue;
        demand(approval && !done.has(scope.mint) && gates.length === 2 && releases.length === 1,
          "unexpected custody account activity or repeated release");
        const [open, close] = gates;
        const event = releases[0]!;
        demand(open?.kind === "gate" && open.depositsBlocked && !open.withdrawalsBlocked &&
          close?.kind === "gate" && close.depositsBlocked && close.withdrawalsBlocked &&
          open.instructionIndex === 0 && event.instructionIndex === 1 && close.instructionIndex === 2 &&
          [open, event, close].every((entry) => entry.innerIndex === null),
        "custody release must atomically open and restore the withdrawal gate");
        demand(event.recipient === receiverConfig && event.amount === move.amount &&
          event.nonce === approval.nonce && event.initiator === approval.initiator,
        "finalized custody release differs from the reviewed recipient, amount or nonce");
        const decoded = readLegacyEscrowTransaction(transaction, scope);
        const top = decoded?.top;
        demand(top?.length === 3 && top.every((ix) => ix.program === scope.programId &&
            ix.accounts[0] === resolved.keys[0] && (ix.stackHeight === null || ix.stackHeight === 1)) &&
          top[0]?.accounts.length === 7 && top[1]?.accounts.length === 16 && top[2]?.accounts.length === 7 &&
          top[0].accounts[1] === review.admin && top[2].accounts[1] === review.admin && top[1].accounts[1] === review.operator,
        "custody release instruction accounts differ from the reviewed atomic route");
        signedMessage(resolved, review);
        const sourceIndex = resolved.keys.indexOf(sourceAta);
        const receivingIndex = resolved.keys.indexOf(receivingAta);
        demand(sourceIndex !== -1 && receivingIndex !== -1 &&
          [sourceIndex, receivingIndex, resolved.keys.indexOf(allowedMint), resolved.keys.indexOf(top[1].accounts[3]!)]
            .every((index) => index >= 0 && isWritable(index, resolved)),
        "custody release requires writable gates, bitmap and custody accounts");
        checkTransferCpi(resolved, move);
        const { preTokenBalances, postTokenBalances } = resolved.meta;
        const atoms = u64(move.amount);
        demand(tokenAtoms(preTokenBalances, sourceIndex, scope.instance, move) === atoms &&
          tokenAtoms(postTokenBalances, sourceIndex, scope.instance, move) === 0n &&
          tokenAtoms(preTokenBalances, receivingIndex, receiverConfig, move) === 0n &&
          tokenAtoms(postTokenBalances, receivingIndex, receiverConfig, move) === atoms,
        "finalized custody balance changes differ from the exact escrow amount");
        done.set(scope.mint, {
          mint: scope.mint, amount: move.amount, signature: event.signature, slot, transactionIndex,
          sourceAta, receivingAta, nonce: approval.nonce, initiator: approval.initiator,
        });
      }
    }
  }
  demand(done.size === moves.filter((move) => move.approval).length, "finalized archive lacks a reviewed custody release");
  return moves.flatMap(({ scope }) => done.has(scope.mint) ? [done.get(scope.mint)!] : []);
}

function deploymentAccounts(payment: LegacyWithdrawalCutoverReview, receiver: MigrationReceiver): string[] {
  const { escrow, mints } = payment.deposit;
  const accounts = [escrow.instance, receiver.configId, escrow.programId, receiver.programId];
  const receivingProgram = address(receiver.programId);
  const destination = address(receiver.configId);
  for (const candidate of [address(escrow.programId), receivingProgram]) {
    const [programData] = PublicKey.findProgramAddressSync([candidate.toBuffer()], upgradeableLoader);
    accounts.push(programData.toBase58());
  }
  for (const mint of mints) {
    const [policy] = PublicKey.findProgramAddressSync([
      Buffer.from("asset"), destination.toBuffer(), address(mint.mint).toBuffer(),
    ], receivingProgram);
    accounts.push(policy.toBase58());
  }
  return accounts;
}

/** Keep the receiver paused while both archives cover all custody accounts through activation review. */
export function verifyLegacyCustodyQuietInterval(
  payment: LegacyWithdrawalCutoverReview,
  receiver: MigrationReceiver,
  lower: LegacyBlockAnchor,
  upper: LegacyBlockAnchor,
  archives: LegacyCustodyTransferEvidence["archives"],
): string {
  validateReceiver(receiver);
  const { escrow, archive, mints } = payment.deposit;
  demand(receiver.genesisHash === archive.genesisHash && lower.slot >= payment.escrowThrough.slot,
    "custody activation must extend the reviewed escrow history");
  verifyLegacyCutoverArchive(archives, { providers: archive.providers, genesisHash: archive.genesisHash, lower, upper });
  const source = address(escrow.instance);
  const destination = address(receiver.configId);
  const program = address(escrow.programId);
  const accounts = deploymentAccounts(payment, receiver);
  accounts.push(PublicKey.findProgramAddressSync([Buffer.from("withdrawal_bitmap"), source.toBuffer()], program)[0]
    .toBase58());
  for (const { mint } of mints) {
    const key = address(mint);
    const [gate] = PublicKey.findProgramAddressSync([Buffer.from("allowed_mint"), source.toBuffer(), key.toBuffer()], program);
    accounts.push(gate.toBase58(), tokenAddress(source, key).toBase58(), tokenAddress(destination, key).toBase58());
  }
  for (const witness of archives) {
    for (const block of witness.blocks) {
      for (const transaction of block.transactions) {
        const resolved = resolveSuccessfulTransaction(transaction);
        demand(!resolved || !hasWritableAccount(resolved, accounts),
          "custody or vault state was writable after the reviewed transfer");
      }
    }
  }
  return digest({
    format: "qubit-legacy-post-transfer-quiet-v1",
    genesis: archive.genesisHash,
    providers: archive.providers,
    receiver: receiver.ledgerId,
    lower: [lower.slot, lower.blockhash],
    upper: [upper.slot, upper.blockhash],
    accounts: accounts.sort(),
    blocks: archives[0].blocks.map(({ slot, blockhash }) => [slot, blockhash]),
  });
}

export function verifyLegacyCustodyTransfer(
  payment: LegacyWithdrawalCutoverReview,
  receiver: MigrationReceiver,
  custody: ReturnType<typeof reconcileLegacyEscrowCustody>,
  review: LegacyCustodyTransferReview,
  evidence: LegacyCustodyTransferEvidence,
) {
  validateReceiver(receiver);
  const { escrow, archive, mints } = payment.deposit;
  demand(receiver.genesisHash === archive.genesisHash && receiver.configId !== escrow.instance &&
    receiver.programId !== escrow.programId && !PublicKey.isOnCurve(address(receiver.configId).toBytes()),
  "custody receiver must be a distinct vault on the reviewed network");
  demand(wallet(review.admin) !== wallet(review.operator), "custody release requires separate admin and operator keys");
  const positives = new Map(review.payments.map((entry) => [entry.mint, entry]));
  const balances = new Map(custody.mints.map(({ mint, closingAtoms }) => [mint, closingAtoms]));
  const assets = new Map(receiver.assets.map(({ mint, decimals }) => [mint, decimals]));
  demand(mints.length > 0 && new Set(mints.map(({ mint }) => mint)).size === mints.length &&
    positives.size === review.payments.length && balances.size === custody.mints.length &&
    balances.size === mints.length && assets.size === mints.length &&
    /^[a-f0-9]{64}$/.test(custody.custodySha256),
  "custody transfer needs a complete verified mint set");
  const prior = payment.nonces.reduce((limit, { nonce }) => {
    const atoms = u64(nonce);
    return atoms > limit ? atoms : limit;
  }, u64(payment.escrowPriorNonceCeiling));
  const nonces = new Set<string>();
  const source = address(escrow.instance);
  const destination = address(receiver.configId);
  const program = address(escrow.programId);
  const moves: Move[] = [...mints].sort((a, b) => a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0).map((mint) => {
    const { escrowTokenProgram, escrowDecimals: decimals } = mint;
    demand(escrowTokenProgram === TOKEN_PROGRAM.toBase58() && assets.get(mint.mint) === decimals,
      "unsupported or mismatched custody transfer mint");
    const amount = balances.get(mint.mint);
    demand(typeof amount === "string", "missing reconciled closing custody");
    const atoms = u64(amount);
    const approval = positives.get(mint.mint);
    demand((atoms > 0n) === Boolean(approval), "review exactly one custody release per positive mint");
    if (approval) {
      demand(u64(approval.nonce) > prior && !nonces.has(approval.nonce), "custody release must use a fresh reviewed nonce");
      nonces.add(approval.nonce);
      address(approval.initiator);
    }
    const key = address(mint.mint);
    const [allowedMint] = PublicKey.findProgramAddressSync([
      Buffer.from("allowed_mint"), source.toBuffer(), key.toBuffer(),
    ], program);
    return {
      scope: { programId: escrow.programId, instance: escrow.instance, instanceSeed: escrow.instanceSeed, mint: mint.mint },
      decimals, amount, sourceAta: tokenAddress(source, key).toBase58(), receivingAta: tokenAddress(destination, key).toBase58(),
      allowedMint: allowedMint.toBase58(), approval,
    };
  });
  demand(nonces.size === positives.size, "custody review contains an unrecognized mint");
  verifyLegacyCutoverArchive(evidence.archives, {
    providers: archive.providers, genesisHash: archive.genesisHash, lower: payment.escrowThrough, upper: review.through,
  });
  const protectedAccounts = deploymentAccounts(payment, receiver);
  const first = findMoves(evidence.archives[0], receiver.configId, review, moves, protectedAccounts);
  const second = findMoves(evidence.archives[1], receiver.configId, review, moves, protectedAccounts);
  demand(JSON.stringify(first) === JSON.stringify(second), "archive witnesses disagree on the custody release");
  return {
    mints: first,
    transferSha256: digest({
      format: "qubit-legacy-custody-transfer-v1",
      source: [archive.genesisHash, escrow.programId, escrow.instance, escrow.instanceSeed, escrow.releaseSha256],
      receiver: [receiver.genesisHash, receiver.programId, receiver.configId, receiver.releaseSha256, receiver.ledgerId],
      cutoff: [payment.escrowThrough.slot, payment.escrowThrough.blockhash],
      through: [review.through.slot, review.through.blockhash],
      archive: [archive.providers, evidence.archives[0].blocks.map(({ slot, blockhash }) => [slot, blockhash])],
      approvals: [review.admin, review.operator, prior.toString()],
      custodySha256: custody.custodySha256,
      receipts: first,
    }),
  };
}
