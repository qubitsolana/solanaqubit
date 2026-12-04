import { createHash } from "node:crypto";
import { PublicKey, type AccountInfo, type Connection } from "@solana/web3.js";
import { SOLANA_GENESIS } from "../network.js";
import { discriminator } from "../vault.js";
import { keyFingerprint, PQ_PUBLIC_KEY_BYTES } from "./crypto.js";
import { KEY_SPACE } from "./vault.js";

export const MAINNET_GENESIS = SOLANA_GENESIS["mainnet-beta"];
export const UPGRADEABLE_LOADER = new PublicKey(
  "BPFLoaderUpgradeab1e11111111111111111111111",
);

export type QuantumReleaseManifest = {
  protocolVersion: 1;
  signatureSuite: "ml-dsa-44";
  programId: string;
  configId: string;
  domain: string;
  operatorKeyRecord: string;
  operatorPublicKey: string;
  operatorEpoch: string;
  binarySha256: string;
  binaryByteLength: number;
};
type ReleaseConnection = Pick<
  Connection,
  | "rpcEndpoint"
  | "getGenesisHash"
  | "getAccountInfoAndContext"
  | "getMultipleAccountsInfoAndContext"
>;
export type QuantumReleaseRpc = {
  /** An operator-reviewed provider identity, not an RPC-supplied claim. */
  provider: string;
  connection: ReleaseConnection;
};
export type QuantumReleaseReport = {
  protocolVersion: 1;
  signatureSuite: "ml-dsa-44";
  verifiedAt: string;
  network: "mainnet-beta";
  programId: string;
  programDataId: string;
  configId: string;
  domain: string;
  operatorKeyRecord: string;
  operatorFingerprint: string;
  operatorEpoch: string;
  binarySha256: string;
  binaryByteLength: number;
  immutable: true;
  observations: { provider: string; hostname: string; finalizedSlot: number }[];
};
const verifiedReports = new WeakSet<object>();
export function isVerifiedQuantumRelease(
  value: unknown,
): value is QuantumReleaseReport {
  return (
    typeof value === "object" && value !== null && verifiedReports.has(value)
  );
}

class PreflightError extends Error {}
function demand(condition: unknown, message: string): asserts condition {
  if (!condition) throw new PreflightError(message);
}
function canonicalKey(value: string): PublicKey {
  const key = new PublicKey(value);
  demand(key.toBase58() === value, "Noncanonical release address.");
  return key;
}
function base64(value: string, length: number): Buffer {
  const decoded = Buffer.from(value, "base64");
  demand(
    decoded.length === length && decoded.toString("base64") === value,
    "Invalid release key or domain encoding.",
  );
  return decoded;
}
function account(
  value: AccountInfo<Buffer> | null | undefined,
  owner: PublicKey,
  length?: number,
): AccountInfo<Buffer> {
  demand(
    value && value.owner.equals(owner) && !value.executable,
    "Release account owner or executable state differs.",
  );
  if (length !== undefined)
    demand(value.data.length === length, "Release account length differs.");
  return value;
}

/**
 * Read-only release evidence. It neither sends transactions nor changes a runtime
 * gate. Callers must pin this manifest from their reviewed build, not from RPC.
 */
export async function verifyQuantumRelease(
  manifest: QuantumReleaseManifest,
  artifact: Uint8Array,
  rpcs: readonly [QuantumReleaseRpc, QuantumReleaseRpc],
): Promise<QuantumReleaseReport> {
  // Freeze the reviewed values against caller mutation during asynchronous reads.
  manifest = { ...manifest };
  artifact = Buffer.from(artifact);
  demand(
    manifest.protocolVersion === 1 && manifest.signatureSuite === "ml-dsa-44",
    "The release does not match the supported on-chain signature suite.",
  );
  const program = canonicalKey(manifest.programId);
  const config = canonicalKey(manifest.configId);
  const operatorRecord = canonicalKey(manifest.operatorKeyRecord);
  const domain = base64(manifest.domain, 32);
  const publicKey = base64(manifest.operatorPublicKey, PQ_PUBLIC_KEY_BYTES);
  const fingerprint = Buffer.from(keyFingerprint(publicKey));
  demand(
    /^(0|[1-9][0-9]*)$/.test(manifest.operatorEpoch) &&
      BigInt(manifest.operatorEpoch) <= 0xffffffffffffffffn,
    "Invalid release operator epoch.",
  );
  demand(
    /^[a-f0-9]{64}$/.test(manifest.binarySha256) &&
      Number.isSafeInteger(manifest.binaryByteLength) &&
      manifest.binaryByteLength > 0 &&
      manifest.binaryByteLength === artifact.length &&
      createHash("sha256").update(artifact).digest("hex") ===
        manifest.binarySha256,
    "Reviewed build artifact does not match the release manifest.",
  );
  const endpoints = rpcs.map(({ provider, connection }) => {
    const url = new URL(connection.rpcEndpoint);
    demand(
      /^[a-zA-Z0-9][a-zA-Z0-9 ._-]{0,63}$/.test(provider) &&
        url.protocol === "https:" &&
        !url.username &&
        !url.password &&
        !url.hash,
      "Release RPC requires a named provider and HTTPS.",
    );
    return { provider, hostname: url.hostname.toLowerCase() };
  });
  demand(
    endpoints[0]!.provider.toLowerCase() !==
      endpoints[1]!.provider.toLowerCase() &&
      endpoints[0]!.hostname !== endpoints[1]!.hostname,
    "Release verification requires two independently configured providers.",
  );
  const [programData] = PublicKey.findProgramAddressSync(
    [program.toBuffer()],
    UPGRADEABLE_LOADER,
  );

  let deadline: NodeJS.Timeout | undefined;
  const observations = await Promise.race([
    Promise.all(
      rpcs.map(async ({ connection }, i) => {
        try {
          demand(
            (await connection.getGenesisHash()) === MAINNET_GENESIS,
            "Release RPC is not Solana mainnet.",
          );
          const programResponse = await connection.getAccountInfoAndContext(
            program,
            "finalized",
          );
          const programSlot = programResponse.context?.slot;
          demand(
            Number.isSafeInteger(programSlot) && programSlot >= 0,
            "Release RPC returned an invalid finalized program slot.",
          );
          const deployed = programResponse.value;
          demand(
            deployed &&
              deployed.executable &&
              deployed.owner.equals(UPGRADEABLE_LOADER) &&
              deployed.data.length === 36 &&
              deployed.data.readUInt32LE(0) === 2 &&
              new PublicKey(deployed.data.subarray(4, 36)).equals(programData),
            "Deployed program does not reference its canonical program data.",
          );
          const snapshot = await connection.getMultipleAccountsInfoAndContext(
            [programData, config, operatorRecord],
            {
              commitment: "finalized",
              minContextSlot: programSlot,
            },
          );
          const finalizedSlot = snapshot.context?.slot;
          demand(
            Number.isSafeInteger(finalizedSlot) && finalizedSlot >= programSlot,
            "Release RPC returned a stale finalized snapshot.",
          );
          const code = account(snapshot.value[0], UPGRADEABLE_LOADER).data;
          demand(
            code.length >= 45 + artifact.length &&
              code.readUInt32LE(0) === 3 &&
              code[12] === 0,
            "Release program is not immutable or has invalid program data.",
          );
          // ProgramData uses a fixed 45-byte metadata offset even with no authority.
          demand(
            code
              .subarray(45, 45 + artifact.length)
              .equals(Buffer.from(artifact)) &&
              code.subarray(45 + artifact.length).every((byte) => byte === 0),
            "Deployed program bytes differ from the reviewed artifact.",
          );
          const configuration = account(snapshot.value[1], program, 113).data;
          const [expectedConfig, bump] = PublicKey.findProgramAddressSync(
            [Buffer.from("config"), configuration.subarray(8, 40)],
            program,
          );
          demand(
            configuration
              .subarray(0, 8)
              .equals(discriminator("account", "QuantumConfig")) &&
              expectedConfig.equals(config) &&
              configuration[104] === bump &&
              new PublicKey(configuration.subarray(40, 72)).equals(
                operatorRecord,
              ) &&
              configuration.subarray(72, 104).equals(domain) &&
              configuration.readBigUInt64LE(105).toString() ===
                manifest.operatorEpoch,
            "On-chain release configuration differs from the manifest.",
          );
          const operator = account(snapshot.value[2], program, KEY_SPACE).data;
          demand(
            operator
              .subarray(0, 8)
              .equals(discriminator("account", "QuantumKey")) &&
              operator.readBigUInt64LE(72) === 1n &&
              operator.subarray(40, 72).equals(fingerprint) &&
              operator.subarray(80, 80 + PQ_PUBLIC_KEY_BYTES).equals(publicKey),
            "On-chain operator key differs from the sealed release key.",
          );
          return {
            ...endpoints[i]!,
            finalizedSlot,
          };
        } catch (error) {
          // RPC transport errors may contain API-key URLs; never propagate them.
          if (error instanceof PreflightError)
            throw new Error(`Release RPC ${i + 1}: ${error.message}`);
          throw new Error(`Release RPC ${i + 1} could not be verified.`);
        }
      }),
    ),
    new Promise<never>((_, reject) => {
      deadline = setTimeout(
        () =>
          reject(
            new Error("Release verification exceeded its 30-second deadline."),
          ),
        30_000,
      );
      deadline.unref();
    }),
  ]).finally(() => {
    if (deadline) clearTimeout(deadline);
  });
  const report: QuantumReleaseReport = {
    protocolVersion: 1,
    signatureSuite: "ml-dsa-44",
    verifiedAt: new Date().toISOString(),
    network: "mainnet-beta",
    programId: manifest.programId,
    programDataId: programData.toBase58(),
    configId: manifest.configId,
    domain: manifest.domain,
    operatorKeyRecord: manifest.operatorKeyRecord,
    operatorFingerprint: fingerprint.toString("base64"),
    operatorEpoch: manifest.operatorEpoch,
    binarySha256: manifest.binarySha256,
    binaryByteLength: manifest.binaryByteLength,
    immutable: true,
    observations,
  };
  Object.freeze(report.observations);
  Object.freeze(report);
  verifiedReports.add(report);
  return report;
}
