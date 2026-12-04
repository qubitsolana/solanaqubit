import { createHash } from "node:crypto";
import { Keypair, PublicKey } from "@solana/web3.js";
import type { LegacyEscrowBankAccount } from "../src/legacy-escrow-bank.js";
import { discriminator } from "../src/vault.js";

const loader = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");

const row = (key: PublicKey, owner: PublicKey, data: Buffer, executable = false): LegacyEscrowBankAccount => ({
  address: key.toBase58(), owner: owner.toBase58(), executable, lamports: "1", data: data.toString("base64"),
});

function syntheticLoaderProgram(program: PublicKey, artifact: Buffer, upgradeAuthority: string | null) {
  const [programData] = PublicKey.findProgramAddressSync([program.toBuffer()], loader);
  return {
    programDataId: programData.toBase58(),
    releaseSha256: createHash("sha256").update(artifact).digest("hex"),
    binaryByteLength: artifact.length,
    accounts(deploymentSlot = 1): LegacyEscrowBankAccount[] {
      const programAccount = Buffer.alloc(36);
      programAccount.writeUInt32LE(2, 0);
      programData.toBuffer().copy(programAccount, 4);
      const code = Buffer.alloc(45 + artifact.length + 8);
      code.writeUInt32LE(3, 0);
      code.writeBigUInt64LE(BigInt(deploymentSlot), 4);
      if (upgradeAuthority !== null) {
        code[12] = 1;
        new PublicKey(upgradeAuthority).toBuffer().copy(code, 13);
      }
      artifact.copy(code, 45);
      return [row(program, loader, programAccount, true), row(programData, loader, code)];
    },
  };
}

/** Raw fixture rows for a legacy escrow and its fake artifact. */
export function syntheticLegacyEscrowProgram(
  programId: string, upgradeAuthority: string | null = Keypair.fromSeed(Buffer.alloc(32, 166)).publicKey.toBase58(),
) {
  const program = syntheticLoaderProgram(
    new PublicKey(programId), Buffer.from([0x7f, 0x45, 0x4c, 0x46, 4, 5, 6]), upgradeAuthority,
  );
  return {
    programDataId: program.programDataId,
    releaseSha256: program.releaseSha256,
    sourceProgramReview: { binaryByteLength: program.binaryByteLength, upgradeAuthority },
    accounts: program.accounts,
  };
}

/** Raw fixture rows for a paused ordinary vault and its immutable fake artifact. */
export function syntheticReceivingVault(options: { programId?: string; admin?: string; operator?: string } = {}) {
  const program = new PublicKey(options.programId ?? Buffer.alloc(32, 163));
  const admin = options.admin
    ? new PublicKey(options.admin)
    : Keypair.fromSeed(Buffer.alloc(32, 164)).publicKey;
  const operator = options.operator
    ? new PublicKey(options.operator)
    : Keypair.fromSeed(Buffer.alloc(32, 165)).publicKey;
  const [config, configBump] = PublicKey.findProgramAddressSync([Buffer.from("config"), admin.toBuffer()], program);
  const deployment = syntheticLoaderProgram(program, Buffer.from([0x7f, 0x45, 0x4c, 0x46, 1, 2, 3]), null);
  const policyAddress = (mint: PublicKey) =>
    PublicKey.findProgramAddressSync([Buffer.from("asset"), config.toBuffer(), mint.toBuffer()], program);

  return {
    programId: program.toBase58(),
    programDataId: deployment.programDataId,
    configId: config.toBase58(),
    releaseSha256: deployment.releaseSha256,
    vaultReview: { admin: admin.toBase58(), operator: operator.toBase58(), binaryByteLength: deployment.binaryByteLength },
    policyId(mint: string) {
      return policyAddress(new PublicKey(mint))[0].toBase58();
    },
    accounts(mints: readonly string[], deploymentSlot = 1): LegacyEscrowBankAccount[] {
      const configuration = Buffer.alloc(106);
      discriminator("account", "Configuration").copy(configuration);
      admin.toBuffer().copy(configuration, 8);
      admin.toBuffer().copy(configuration, 40);
      operator.toBuffer().copy(configuration, 72);
      configuration[104] = 1;
      configuration[105] = configBump;
      const policies = mints.map((value) => {
        const mint = new PublicKey(value);
        const [policy, bump] = policyAddress(mint);
        const state = Buffer.alloc(74);
        discriminator("account", "AssetPolicy").copy(state);
        config.toBuffer().copy(state, 8);
        mint.toBuffer().copy(state, 40);
        state[72] = 1;
        state[73] = bump;
        return row(policy, program, state);
      });
      return [...deployment.accounts(deploymentSlot), row(config, program, configuration), ...policies];
    },
  };
}
