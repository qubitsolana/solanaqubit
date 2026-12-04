import { PublicKey } from "@solana/web3.js";
import {
  childEvent,
  demand,
  eventType,
  integer,
  pubkeyAt,
  readLegacyEscrowTransaction,
  type LegacyEscrowInstruction,
  type LegacyEscrowScope,
} from "./legacy-escrow-events.js";
import { ASSOCIATED_PROGRAM, tokenAddress, TOKEN_PROGRAM } from "./vault.js";

export type LegacyReleaseScope = LegacyEscrowScope & { tokenProgram: string };

export type LegacyReleaseEvent = {
  signature: string;
  slot: number;
  transactionIndex: number;
  instructionIndex: number;
  innerIndex: number | null;
  nonce: string;
  initiator: string;
  recipient: string;
  amount: string;
};

const releaseFunds = 7;
const confidentialRelease = 14;
const token2022 = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
const memoProgram = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr";

function verifyStack(group: LegacyEscrowInstruction[]) {
  let previous = 1;
  for (const { stackHeight } of group) {
    demand(
      stackHeight !== null && stackHeight >= 2 && stackHeight <= previous + 1,
      "missing or invalid release CPI stack height",
    );
    previous = stackHeight;
  }
}

export function readLegacyReleaseEvents(
  transaction: unknown,
  slot: number,
  transactionIndex: number,
  scope: LegacyReleaseScope,
): LegacyReleaseEvent[] {
  demand(integer(slot) && integer(transactionIndex), "invalid release block coordinate");
  const decoded = readLegacyEscrowTransaction(transaction, scope);
  if (!decoded) return [];
  const { signature, program, seed, instance, allowedMint, authority, top, groups } = decoded;
  demand(
    scope.tokenProgram === TOKEN_PROGRAM.toBase58() || scope.tokenProgram === token2022,
    "unsupported release token program",
  );
  const mint = new PublicKey(scope.mint);
  const token = new PublicKey(scope.tokenProgram);
  const derive = (tag: string, ...keys: PublicKey[]) =>
    PublicKey.findProgramAddressSync([Buffer.from(tag), ...keys.map((key) => key.toBuffer())], program)[0].toBase58();
  const bitmap = derive("withdrawal_bitmap", instance);
  const vaultAta = tokenAddress(instance, mint, token).toBase58();
  const verifiedGroups = new Set<number>();
  const consumed = new Set<LegacyEscrowInstruction>();
  const releases: LegacyReleaseEvent[] = [];

  function read(
    ix: LegacyEscrowInstruction,
    instructionIndex: number,
    innerIndex: number | null,
    group: LegacyEscrowInstruction[],
  ) {
    const type = ix.data?.[0];
    if (type !== releaseFunds && type !== confidentialRelease) return;
    demand(ix.accounts.length > 2, "missing release escrow instance");
    if (ix.accounts[2] !== scope.instance) return;
    demand(ix.accounts.length > 5, "missing release mint");
    if (ix.accounts[5] !== scope.mint) return;
    demand(type === releaseFunds, "confidential release needs separate reconciliation");

    const data = ix.data!;
    demand(data.length === 81 && ix.accounts.length >= 16, "unsupported historical or malformed ReleaseFunds");
    const amount = data.readBigUInt64LE(1);
    const recipient = pubkeyAt(data, 9);
    const nonce = data.readBigUInt64LE(41);
    const initiator = pubkeyAt(data, 49);
    const operator = new PublicKey(ix.accounts[1]!);
    const user = new PublicKey(recipient);
    const withdrawer = new PublicKey(initiator);
    demand(amount > 0n && recipient !== scope.instance, "invalid release amount or recipient");
    const expected = [
      scope.instance,
      bitmap,
      derive("operator", instance, operator),
      scope.mint,
      allowedMint.toBase58(),
      tokenAddress(user, mint, token).toBase58(),
      vaultAta,
      scope.tokenProgram,
      ASSOCIATED_PROGRAM.toBase58(),
      authority,
      scope.programId,
      memoProgram,
      derive("allowed_wallet", instance, user),
      derive("allowed_wallet", instance, withdrawer),
    ];
    demand(expected.every((key, i) => ix.accounts[i + 2] === key), "ReleaseFunds accounts differ from the reviewed vault");

    if (!verifiedGroups.has(instructionIndex)) {
      verifyStack(group);
      verifiedGroups.add(instructionIndex);
    }
    const evidence = childEvent(scope.programId, authority, releaseFunds, ix, innerIndex, group);
    demand(!consumed.has(evidence), "release event is shared by multiple instructions");
    consumed.add(evidence);
    const event = evidence.data!;
    demand(event.length === 145, "invalid ReleaseFundsEvent layout");
    // The event measures the canonical escrow ATA's debit. A transfer-fee
    // mint can credit fewer atoms to the recipient than it debits from escrow.
    demand(
      event.subarray(9, 41).equals(seed.toBuffer()) &&
      pubkeyAt(event, 41) === operator.toBase58() &&
      event.readBigUInt64LE(73) === amount &&
      pubkeyAt(event, 81) === recipient && pubkeyAt(event, 113) === scope.mint,
      "ReleaseFundsEvent differs from its source instruction",
    );
    releases.push({
      signature,
      slot,
      transactionIndex,
      instructionIndex,
      innerIndex,
      nonce: nonce.toString(),
      initiator,
      recipient,
      amount: amount.toString(),
    });
  }

  for (const [instructionIndex, ix] of top.entries()) {
    const group = groups.get(instructionIndex) ?? [];
    read(ix, instructionIndex, null, group);
    for (const [innerIndex, child] of group.entries()) read(child, instructionIndex, innerIndex, group);
  }
  for (const ix of [...top, ...Array.from(groups.values()).flat()]) {
    const type = eventType(ix);
    if (type !== releaseFunds && type !== confidentialRelease) continue;
    const event = ix.data!;
    demand(event.length >= 41, "missing release event seed");
    if (!event.subarray(9, 41).equals(seed.toBuffer())) continue;
    const mintAt = type === releaseFunds ? 113 : 105;
    demand(event.length >= mintAt + 32, "missing release event mint");
    if (pubkeyAt(event, mintAt) === scope.mint)
      demand(consumed.has(ix), "unpaired release self-CPI event");
  }
  return releases;
}
