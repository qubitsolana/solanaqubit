import { readFile } from "node:fs/promises";
import { PublicKey, type Connection } from "@solana/web3.js";
import { assertSolanaGenesis } from "../network.js";
import { keyFingerprint } from "./crypto.js";
import { verifyQuantumRelease, type QuantumReleaseManifest, type QuantumReleaseReport } from "./release-preflight.js";
import type { QuantumAsset } from "./service.js";
import { signingProfileHash, type QuantumSigningProfile } from "./signer.js";
import { assertQuantumSponsorshipLimits } from "./sponsor.js";
import { KEY_SPACE, QuantumVault } from "./vault.js";

export function required(key: string): string {
  const value = process.env[key];
  if (!value) throw new Error(`Missing configuration: ${key}`);
  return value;
}

export async function startupCheck<T>(message: string, check: () => T | Promise<T>): Promise<T> {
  try {
    return await check();
  } catch {
    throw new Error(message);
  }
}

function amountSetting(key: string): bigint {
  const value = required(key);
  if (!/^(0|[1-9][0-9]*)$/.test(value)) throw new Error(`Invalid configuration: ${key}`);
  return BigInt(value);
}

function configuredAssets(value: string): QuantumAsset[] {
  const assets: QuantumAsset[] = JSON.parse(value);
  if (!Array.isArray(assets) || !assets.length || assets.some((asset) =>
    !asset || typeof asset.mint !== "string" || typeof asset.symbol !== "string" ||
    !asset.symbol.trim() || !Number.isInteger(asset.decimals) || asset.decimals < 0 || asset.decimals > 18
  ) || new Set(assets.map((asset) => asset.mint)).size !== assets.length) {
    throw new Error("Invalid asset metadata");
  }
  return assets.map(({ mint, symbol, decimals }) => ({ mint, symbol, decimals }));
}

/** Read only the network, release, operator identity and fee settings needed before startup. */
export async function checkQuantumStartup(
  network: string,
  connection: Connection,
  fallback: () => Promise<Connection>,
) {
  const assetSetting = required("ZER0_QUANTUM_ASSETS");
  const assets = await startupCheck("Invalid configuration: ZER0_QUANTUM_ASSETS", () => configuredAssets(assetSetting));
  const profile: QuantumSigningProfile = {
    programId: required("ZER0_QUANTUM_PROGRAM_ID"),
    configId: required("ZER0_QUANTUM_CONFIG_ID"),
    domain: required("ZER0_QUANTUM_DOMAIN"),
    assets: assets.map(({ mint }) => mint),
  };
  await startupCheck("Invalid quantum program, vault, domain or asset configuration.", () => signingProfileHash(profile));
  const limits = {
    enroll: amountSetting("ZER0_QUANTUM_ENROLL_DAILY_BUDGET_LAMPORTS"),
    recover: amountSetting("ZER0_QUANTUM_RECOVERY_DAILY_BUDGET_LAMPORTS"),
  };
  const feeReserve = amountSetting("ZER0_QUANTUM_FEE_RESERVE_LAMPORTS");
  const domain = Buffer.from(profile.domain, "base64");
  let release: QuantumReleaseReport | undefined;
  if (network === "mainnet-beta") {
    const manifestFile = required("ZER0_QUANTUM_RELEASE_MANIFEST");
    const binaryFile = required("ZER0_QUANTUM_RELEASE_BINARY");
    const primaryProvider = required("ZER0_QUANTUM_PRIMARY_PROVIDER");
    const fallbackProvider = required("ZER0_QUANTUM_FALLBACK_PROVIDER");
    const manifest: QuantumReleaseManifest = await startupCheck("Quantum release manifest could not be read.", async () => {
      const value = JSON.parse(await readFile(manifestFile, "utf8"));
      if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error();
      return value;
    });
    if (manifest.programId !== profile.programId || manifest.configId !== profile.configId || manifest.domain !== profile.domain)
      throw new Error("Quantum startup settings differ from the reviewed release.");
    const binary = await startupCheck("Quantum release binary could not be read.", () => readFile(binaryFile));
    const fallbackConnection = await fallback();
    release = await startupCheck("Quantum release was not verified by both RPC providers. Check the reviewed manifest and ELF.", () =>
      verifyQuantumRelease(manifest, binary, [
        { provider: primaryProvider, connection },
        { provider: fallbackProvider, connection: fallbackConnection },
      ]),
    );
  } else {
    const genesis = await startupCheck("Quantum RPC genesis could not be read.", () => connection.getGenesisHash());
    assertSolanaGenesis(network, genesis);
  }

  const vault = new QuantumVault(connection, profile.programId, profile.configId, PublicKey.default.toBase58(), async () => {
    throw new Error("Quantum startup checks cannot submit transactions.");
  });
  const config = await startupCheck("Quantum vault configuration could not be verified.", () => vault.configuration());
  if (!Buffer.from(config.domain).equals(domain)) throw new Error("Quantum vault domain mismatch.");
  if (release && (config.operatorKey !== release.operatorKeyRecord || config.operatorEpoch !== release.operatorEpoch))
    throw new Error("Quantum vault operator differs from the verified release.");
  const publicKey = await startupCheck("Quantum vault operator key could not be verified.", () => vault.publicKey(config.operatorKey));
  if (release && Buffer.from(keyFingerprint(publicKey)).toString("base64") !== release.operatorFingerprint)
    throw new Error("Quantum vault operator differs from the verified release.");

  const rent = await startupCheck("Quantum sponsorship rent could not be quoted.", async () => {
    const values = await Promise.all([KEY_SPACE, 2747, 145].map((size) => connection.getMinimumBalanceForRentExemption(size)));
    if (values.some((value) => !Number.isSafeInteger(value) || value <= 0)) throw new Error();
    return values.reduce((total, value) => total + BigInt(value), 5_000_000n);
  });
  assertQuantumSponsorshipLimits(rent, limits, feeReserve);
  return { profile, assets, domain, release, publicKey, rent, limits, feeReserve };
}
