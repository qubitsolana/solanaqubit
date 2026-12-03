import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { Connection, PublicKey } from "@solana/web3.js";
import {
  MAINNET_GENESIS,
  UPGRADEABLE_LOADER,
  verifyQuantumRelease,
} from "../build/src/quantum/release-preflight.js";

const HELP = `Verify a Qubit vault deployment with finalized, read-only Solana RPC calls.

Usage:
  node scripts/verify-mainnet.mjs --manifest FILE --artifact FILE
  node scripts/verify-mainnet.mjs --manifest FILE --from-chain

First run npm run build. Choose two independently operated HTTPS RPCs.
Set QUBIT_RPC_PRIMARY_URL, QUBIT_RPC_PRIMARY_NAME,
QUBIT_RPC_SECONDARY_URL and QUBIT_RPC_SECONDARY_NAME in your environment.
Use --artifact with a reviewed local ELF to compare that build with mainnet.
Use --from-chain to compare the pinned digest and two finalized snapshots.
`;

const PROGRAM_DATA_HEADER_BYTES = 45;
const MAX_ACCOUNT_BYTES = 10 * 1024 * 1024;
const PROVIDER_NAME = /^[a-zA-Z0-9][a-zA-Z0-9 ._-]{0,63}$/;

class VerificationError extends Error {}

function parseOptions(args) {
  try {
    const { values } = parseArgs({
      args,
      options: {
        manifest: { type: "string" },
        artifact: { type: "string" },
        "from-chain": { type: "boolean", default: false },
      },
    });
    if (values.manifest && Boolean(values.artifact) !== values["from-chain"]) {
      return values;
    }
  } catch {
    // Parser errors can include arbitrary arguments supplied by the caller.
  }
  throw new VerificationError("Specify --manifest and exactly one of --artifact or --from-chain.");
}

function readProvider(env, side) {
  const name = env[`QUBIT_RPC_${side}_NAME`];
  const endpoint = env[`QUBIT_RPC_${side}_URL`];
  let url;
  try {
    url = new URL(endpoint);
  } catch {
    throw new VerificationError(`Set a valid HTTPS URL for the ${side.toLowerCase()} RPC.`);
  }
  if (url.protocol !== "https:" || url.username || url.password ||
      url.hash || !name || !PROVIDER_NAME.test(name)) {
    throw new VerificationError(`Set a provider name and an HTTPS endpoint for the ${side.toLowerCase()} RPC.`);
  }
  return { name, endpoint: url.href, hostname: url.hostname.toLowerCase() };
}

function connect(endpoint) {
  return new Connection(endpoint, {
    commitment: "finalized",
    disableRetryOnRateLimit: true,
    fetch: (input, options) => fetch(input, {
      ...options,
      redirect: "error",
      signal: AbortSignal.timeout(12_000),
    }),
  });
}

async function readManifest(path) {
  try {
    const manifest = JSON.parse(await readFile(path, "utf8"));
    if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
      throw new Error();
    }
    return manifest;
  } catch {
    throw new VerificationError("The release manifest could not be read as a JSON object.");
  }
}

async function readChainArtifact(manifest, connection) {
  const length = manifest.binaryByteLength;
  if (!Number.isSafeInteger(length) || length <= 0 ||
      length > MAX_ACCOUNT_BYTES - PROGRAM_DATA_HEADER_BYTES ||
      typeof manifest.binarySha256 !== "string" ||
      !/^[a-f0-9]{64}$/.test(manifest.binarySha256)) {
    throw new VerificationError("The pinned ELF length or SHA-256 is invalid.");
  }

  let programData;
  try {
    const program = new PublicKey(manifest.programId);
    if (program.toBase58() !== manifest.programId) throw new Error();
    [programData] = PublicKey.findProgramAddressSync(
      [program.toBuffer()], UPGRADEABLE_LOADER,
    );
  } catch {
    throw new VerificationError("The pinned program address is invalid.");
  }

  let account;
  try {
    if (await connection.getGenesisHash() !== MAINNET_GENESIS) {
      throw new VerificationError("The primary RPC does not serve Solana mainnet.");
    }
    account = (await connection.getAccountInfoAndContext(programData, "finalized")).value;
  } catch (error) {
    if (error instanceof VerificationError) throw error;
    throw new VerificationError("Could not read finalized ProgramData from the primary RPC.");
  }
  const end = PROGRAM_DATA_HEADER_BYTES + length;
  if (!account || !account.owner.equals(UPGRADEABLE_LOADER) || account.executable ||
      account.data.length < end || account.data.readUInt32LE(0) !== 3 ||
      account.data[12] !== 0) {
    throw new VerificationError("The primary RPC did not return immutable ProgramData at the pinned address.");
  }
  // verifyQuantumRelease hashes these bytes against the manifest, then checks
  // the program link, immutable header, byte range and padding on both RPCs.
  return Buffer.from(account.data.subarray(PROGRAM_DATA_HEADER_BYTES, end));
}

export async function verifyMainnetDeployment(args, env, openConnection = connect) {
  const options = parseOptions(args);
  const manifest = await readManifest(options.manifest);
  const primary = readProvider(env, "PRIMARY");
  const secondary = readProvider(env, "SECONDARY");
  if (primary.name.toLowerCase() === secondary.name.toLowerCase() ||
      primary.hostname === secondary.hostname) {
    throw new VerificationError("Provide two independently operated RPCs with different names and hostnames.");
  }
  let rpcs;
  try {
    rpcs = [primary, secondary].map(({ name, endpoint }) => ({
      provider: name,
      connection: openConnection(endpoint),
    }));
  } catch {
    throw new VerificationError("Could not initialize the supplied RPC connections.");
  }

  let artifact;
  if (options["from-chain"]) {
    artifact = await readChainArtifact(manifest, rpcs[0].connection);
  } else {
    try {
      artifact = await readFile(options.artifact);
    } catch {
      throw new VerificationError("The reviewed local ELF could not be read.");
    }
  }

  const report = await verifyQuantumRelease(manifest, artifact, rpcs);
  return {
    ...report,
    artifactSource: options["from-chain"] ? "on-chain-bytes" : "local-artifact",
  };
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) {
    process.stdout.write(HELP);
    return;
  }
  try {
    const output = await verifyMainnetDeployment(args, process.env);
    console.log(JSON.stringify(output, null, 2));
  } catch (error) {
    // Only report CLI-generated messages. Transport or parser exceptions may
    // include an RPC credential or a filesystem path.
    const message = error instanceof VerificationError
      ? error.message
      : "Release verification failed. Check the pinned artifact and both finalized RPC endpoints.";
    console.error(message);
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
