import { QuantumVault } from "./vault.js";
import { RecoveryKey } from "./crypto.js";
import {
  PostgresReservationReader,
  ReservedWithdrawalAuthorizer,
  readProtectedFile,
  startQuantumSigner,
  type QuantumSigningProfile,
} from "./signer.js";
import { sealQuantumOperator, unsealQuantumOperator } from "./signer-vault.js";
import { createSignerConnection } from "./signer-rpc.js";

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing signer setting: ${name}`);
  return value;
}
const action = process.argv[2] ?? "serve";
if (action === "--help") {
  console.log(
    "Quantum signer commands: provision, serve. A scoped profile, Unix socket, Vault Transit credentials and read-only reservation database are required. No private key export endpoint exists.",
  );
  process.exit(0);
}
let operator: RecoveryKey | undefined;
let reader: PostgresReservationReader | undefined;
try {
  const profile = JSON.parse(
    (await readProtectedFile(required("ZER0_QSIGN_PROFILE_FILE"))).toString(),
  ) as QuantumSigningProfile;
  const seal = {
    address: required("ZER0_QSIGN_VAULT_ADDRESS"),
    keyName: required("ZER0_QSIGN_VAULT_KEY"),
    tokenFile: required("ZER0_QSIGN_VAULT_TOKEN_FILE"),
  };
  const sealedFile = required("ZER0_QSIGN_SEALED_KEY_FILE");
  if (action === "provision") {
    operator = RecoveryKey.generate();
    const result = await sealQuantumOperator(
      operator,
      sealedFile,
      profile,
      seal,
    );
    console.log(JSON.stringify(result));
    operator.destroy();
  } else if (action === "serve") {
    operator = await unsealQuantumOperator(sealedFile, profile, seal);
    const secret = await readProtectedFile(
        required("ZER0_QSIGN_DATABASE_URL_FILE"),
        8192,
      ),
      databaseUrl = secret.toString().trim();
    secret.fill(0);
    reader = new PostgresReservationReader(
      databaseUrl,
      required("ZER0_QSIGN_DATABASE_SCHEMA"),
    );
    await reader.verifyReadOnlyRole();
    const rpcSecret = await readProtectedFile(
        required("ZER0_QSIGN_RPC_URL_FILE"),
        8192,
      ),
      rpc = rpcSecret.toString().trim();
    rpcSecret.fill(0);
    const connection = createSignerConnection(rpc);
    const chain = new QuantumVault(
      connection,
      profile.programId,
      profile.configId,
      profile.configId,
      async () => {
        throw new Error("The signing service cannot submit transactions.");
      },
    );
    const authorization = new ReservedWithdrawalAuthorizer(
      profile,
      reader,
      chain,
    );
    // Fail before opening the socket if the configured key is not the chain's operator.
    const config = await chain.configuration();
    if (
      config.domain.length !== 32 ||
      !Buffer.from(config.domain).equals(
        Buffer.from(profile.domain, "base64"),
      ) ||
      !Buffer.from(await chain.publicKey(config.operatorKey)).equals(
        Buffer.from(operator.publicKey),
      )
    )
      throw new Error("Operator does not match the pinned vault.");
    const service = await startQuantumSigner({
      socketPath: required("ZER0_QSIGN_SOCKET"),
      tokenFile: required("ZER0_QSIGN_TOKEN_FILE"),
      profile,
      key: operator,
      authorizer: authorization,
      socketMode: 0o660,
    });
    console.log(
      "Quantum withdrawal signer listening on its protected Unix socket.",
    );
    for (const signal of ["SIGTERM", "SIGINT"])
      process.on(
        signal,
        () =>
          void service
            .close()
            .then(() => reader!.close())
            .then(() => process.exit(0)),
      );
  } else throw new Error("Unknown signer command.");
} catch {
  operator?.destroy();
  await reader?.close();
  console.error(
    "Quantum signer could not initialize; check its protected configuration and dependencies.",
  );
  process.exitCode = 1;
}
