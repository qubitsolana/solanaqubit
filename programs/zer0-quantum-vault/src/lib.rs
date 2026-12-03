use anchor_lang::prelude::*;
use anchor_lang::solana_program::{hash::hash, system_instruction};
use anchor_spl::{
    associated_token::AssociatedToken,
    token::{self, Mint, Token, TokenAccount, TransferChecked},
};
use solana_ml_dsa::ml_dsa_44::{PreparedVerifyingKey, Signature, VerifyingKey};

include!(concat!(env!("OUT_DIR"), "/program_id.rs"));

const CONTEXT: &[u8] = b"Solana zer0 quantum v1";
const REGISTER: u8 = 1;
const WITHDRAW: u8 = 2;
const RECOVER: u8 = 3;
const ROTATE_OPERATOR: u8 = 4;
const MIGRATE: u8 = 5;
pub const KEY_SPACE: usize = 8 + 32 + 32 + 8 + 1312 + 20544;
pub const PROOF_SPACE: usize = 8 + 32 * 3 + 217 + 4 + 2420 + 2;

#[program]
pub mod zer0_quantum_vault {
    use super::*;

    pub fn initialize_key(ctx: Context<InitializeKey>, fingerprint: [u8; 32]) -> Result<()> {
        let mut key = ctx.accounts.key.load_init()?;
        key.writer = ctx.accounts.payer.key();
        key.fingerprint = fingerprint;
        key.sealed = 0;
        Ok(())
    }

    pub fn write_key(ctx: Context<WriteKey>, offset: u16, bytes: Vec<u8>) -> Result<()> {
        let mut key = ctx.accounts.key.load_mut()?;
        require!(key.sealed == 0, QuantumError::Sealed);
        require!(
            key.writer == ctx.accounts.writer.key(),
            QuantumError::WrongWriter
        );
        let start = offset as usize;
        require!(
            bytes.len() <= 900 && start + bytes.len() <= key.raw.len(),
            QuantumError::Bounds
        );
        key.raw[start..start + bytes.len()].copy_from_slice(&bytes);
        Ok(())
    }

    pub fn prepare_key(ctx: Context<PrepareKey>) -> Result<()> {
        let mut key = ctx.accounts.key.load_mut()?;
        require!(key.sealed == 0, QuantumError::Sealed);
        require!(
            hash(&key.raw).to_bytes() == key.fingerprint,
            QuantumError::WrongKey
        );
        let raw = key.raw;
        let verifier =
            VerifyingKey::<false>::ref_from_bytes(&raw).map_err(|_| QuantumError::WrongKey)?;
        let prepared = PreparedVerifyingKey::<false>::mut_from_bytes(&mut key.prepared)
            .map_err(|_| QuantumError::WrongKey)?;
        verifier.prepare_into(prepared);
        key.sealed = 1;
        Ok(())
    }

    pub fn initialize(
        ctx: Context<Initialize>,
        domain: [u8; 32],
        operator_fingerprint: [u8; 32],
    ) -> Result<()> {
        require!(
            ctx.accounts.operator_key.load()?.sealed == 1
                && ctx.accounts.operator_key.load()?.fingerprint == operator_fingerprint,
            QuantumError::UnpreparedKey
        );
        *ctx.accounts.config = QuantumConfig {
            seed: ctx.accounts.payer.key(),
            operator_key: ctx.accounts.operator_key.key(),
            domain,
            bump: ctx.bumps.config,
            operator_epoch: 0,
        };
        *ctx.accounts.operator_history = OperatorHistory {
            config: ctx.accounts.config.key(),
            fingerprint: operator_fingerprint,
            first_epoch: 0,
        };
        *ctx.accounts.sol_pool = SolPool {
            config: ctx.accounts.config.key(),
            bump: ctx.bumps.sol_pool,
        };
        Ok(())
    }

    pub fn start_proof(ctx: Context<StartProof>, command: Command) -> Result<()> {
        require!(
            ctx.accounts.key.load()?.sealed == 1,
            QuantumError::UnpreparedKey
        );
        check_expiry(command.expires_at)?;
        require!(
            [REGISTER, WITHDRAW, RECOVER, ROTATE_OPERATOR, MIGRATE].contains(&command.kind),
            QuantumError::WrongCommand
        );
        *ctx.accounts.proof = Proof {
            writer: ctx.accounts.payer.key(),
            config: ctx.accounts.config.key(),
            key_record: ctx.accounts.key.key(),
            command,
            signature: vec![0; 2420],
            verified: false,
            used: false,
        };
        Ok(())
    }

    pub fn write_proof(ctx: Context<WriteProof>, offset: u16, bytes: Vec<u8>) -> Result<()> {
        let proof = &mut ctx.accounts.proof;
        require!(!proof.verified && !proof.used, QuantumError::Sealed);
        require!(
            proof.writer == ctx.accounts.writer.key(),
            QuantumError::WrongWriter
        );
        let start = offset as usize;
        require!(
            bytes.len() <= 900 && start + bytes.len() <= proof.signature.len(),
            QuantumError::Bounds
        );
        proof.signature[start..start + bytes.len()].copy_from_slice(&bytes);
        Ok(())
    }

    pub fn verify_proof(ctx: Context<VerifyProof>) -> Result<()> {
        let proof = &mut ctx.accounts.proof;
        require!(!proof.verified && !proof.used, QuantumError::Sealed);
        check_expiry(proof.command.expires_at)?;
        let key = ctx.accounts.key.load()?;
        require!(
            key.sealed == 1 && proof.key_record == ctx.accounts.key.key(),
            QuantumError::WrongKey
        );
        if proof.command.kind == REGISTER {
            require!(
                proof.command.next_key_hash == key.fingerprint,
                QuantumError::WrongKey
            );
        }
        require!(
            proof.config == ctx.accounts.config.key(),
            QuantumError::WrongCommand
        );
        let message = message(
            &ctx.accounts.config,
            &ctx.accounts.config.key(),
            &proof.command,
        )?;
        PreparedVerifyingKey::<false>::ref_from_bytes(&key.prepared)
            .map_err(|_| QuantumError::WrongKey)?
            .verify_with_context(
                &message,
                CONTEXT,
                Signature::ref_from_bytes(&proof.signature)
                    .map_err(|_| QuantumError::BadSignature)?,
            )
            .map_err(|_| QuantumError::BadSignature)?;
        proof.verified = true;
        Ok(())
    }

    pub fn register(ctx: Context<Register>) -> Result<()> {
        let proof = &mut ctx.accounts.proof;
        checked(proof, ctx.accounts.config.key(), REGISTER)?;
        let command = &proof.command;
        require!(
            command.policy == ctx.accounts.policy.key()
                && command.epoch == 0
                && command.amount == 0
                && command.asset == Pubkey::default(),
            QuantumError::WrongCommand
        );
        require!(command.next_key == proof.key_record, QuantumError::WrongKey);
        require!(
            command.destination != Pubkey::default(),
            QuantumError::InvalidDestination
        );
        *ctx.accounts.policy = QuantumPolicy {
            config: ctx.accounts.config.key(),
            key_record: proof.key_record,
            wallet: command.destination,
            epoch: 0,
            nonce: command.nonce,
            bump: ctx.bumps.policy,
        };
        proof.used = true;
        Ok(())
    }

    pub fn recover(ctx: Context<Recover>) -> Result<()> {
        let proof = &mut ctx.accounts.proof;
        checked(proof, ctx.accounts.config.key(), RECOVER)?;
        let policy = &mut ctx.accounts.policy;
        require!(
            proof.command.policy == policy.key() && proof.command.epoch == policy.epoch,
            QuantumError::StalePolicy
        );
        require!(
            proof.key_record == policy.key_record,
            QuantumError::WrongKey
        );
        let next_key = ctx.accounts.next_key.load()?;
        require!(
            proof.command.next_key == ctx.accounts.next_key.key()
                && next_key.sealed == 1
                && proof.command.next_key_hash == next_key.fingerprint,
            QuantumError::WrongKey
        );
        require!(
            proof.command.asset == Pubkey::default() && proof.command.amount == 0,
            QuantumError::WrongCommand
        );
        require!(
            proof.command.destination != Pubkey::default(),
            QuantumError::InvalidDestination
        );
        policy.epoch = policy.epoch.checked_add(1).ok_or(QuantumError::Overflow)?;
        policy.key_record = ctx.accounts.next_key.key();
        policy.wallet = proof.command.destination;
        proof.used = true;
        Ok(())
    }

    pub fn rotate_operator(ctx: Context<RotateOperator>) -> Result<()> {
        let proof = &mut ctx.accounts.proof;
        checked(proof, ctx.accounts.config.key(), ROTATE_OPERATOR)?;
        let config = &mut ctx.accounts.config;
        let command = &proof.command;
        require!(
            proof.key_record == config.operator_key,
            QuantumError::WrongKey
        );
        require!(
            command.policy == config.key() && command.epoch == config.operator_epoch,
            QuantumError::StalePolicy
        );
        require!(
            command.asset == Pubkey::default()
                && command.amount == 0
                && command.destination == Pubkey::default(),
            QuantumError::WrongCommand
        );
        let next = ctx.accounts.next_key.load()?;
        require!(
            next.sealed == 1
                && command.next_key == ctx.accounts.next_key.key()
                && command.next_key_hash == next.fingerprint,
            QuantumError::WrongKey
        );
        let next_epoch = config
            .operator_epoch
            .checked_add(1)
            .ok_or(QuantumError::Overflow)?;
        *ctx.accounts.operator_history = OperatorHistory {
            config: config.key(),
            fingerprint: next.fingerprint,
            first_epoch: next_epoch,
        };
        config.operator_epoch = next_epoch;
        config.operator_key = ctx.accounts.next_key.key();
        proof.used = true;
        Ok(())
    }

    pub fn deposit_sol(ctx: Context<DepositSol>, nonce: [u8; 32], amount: u64) -> Result<()> {
        require!(amount > 0, QuantumError::ZeroAmount);
        anchor_lang::solana_program::program::invoke(
            &system_instruction::transfer(
                &ctx.accounts.payer.key(),
                &ctx.accounts.sol_pool.key(),
                amount,
            ),
            &[
                ctx.accounts.payer.to_account_info(),
                ctx.accounts.sol_pool.to_account_info(),
                ctx.accounts.system_program.to_account_info(),
            ],
        )?;
        *ctx.accounts.receipt = Receipt {
            config: ctx.accounts.config.key(),
            policy: ctx.accounts.policy.key(),
            nonce,
            asset: Pubkey::default(),
            wallet: ctx.accounts.payer.key(),
            amount,
            direction: 0,
        };
        Ok(())
    }

    pub fn deposit_token(ctx: Context<DepositToken>, nonce: [u8; 32], amount: u64) -> Result<()> {
        require!(amount > 0, QuantumError::ZeroAmount);
        token::transfer_checked(
            CpiContext::new(
                ctx.accounts.token_program.to_account_info(),
                TransferChecked {
                    from: ctx.accounts.source.to_account_info(),
                    mint: ctx.accounts.mint.to_account_info(),
                    to: ctx.accounts.vault.to_account_info(),
                    authority: ctx.accounts.payer.to_account_info(),
                },
            ),
            amount,
            ctx.accounts.mint.decimals,
        )?;
        *ctx.accounts.receipt = Receipt {
            config: ctx.accounts.config.key(),
            policy: ctx.accounts.policy.key(),
            nonce,
            asset: ctx.accounts.mint.key(),
            wallet: ctx.accounts.payer.key(),
            amount,
            direction: 0,
        };
        Ok(())
    }

    pub fn withdraw_sol(ctx: Context<WithdrawSol>) -> Result<()> {
        withdrawal(
            &ctx.accounts.owner_proof,
            &ctx.accounts.operator_proof,
            &ctx.accounts.config,
            ctx.accounts.config.key(),
            &ctx.accounts.policy,
            ctx.accounts.policy.key(),
        )?;
        let cmd = &ctx.accounts.owner_proof.command;
        require!(
            cmd.asset == Pubkey::default() && cmd.destination == ctx.accounts.destination.key(),
            QuantumError::WrongCommand
        );
        wallet_destination(&ctx.accounts.destination.to_account_info())?;
        let pool = ctx.accounts.sol_pool.to_account_info();
        let remaining = pool
            .lamports()
            .checked_sub(cmd.amount)
            .ok_or(QuantumError::InsufficientFunds)?;
        require!(
            remaining >= Rent::get()?.minimum_balance(pool.data_len()),
            QuantumError::InsufficientFunds
        );
        **pool.try_borrow_mut_lamports()? = remaining;
        **ctx.accounts.destination.try_borrow_mut_lamports()? = ctx
            .accounts
            .destination
            .lamports()
            .checked_add(cmd.amount)
            .ok_or(QuantumError::Overflow)?;
        *ctx.accounts.receipt = Receipt {
            config: ctx.accounts.config.key(),
            policy: ctx.accounts.policy.key(),
            nonce: cmd.nonce,
            asset: cmd.asset,
            wallet: cmd.destination,
            amount: cmd.amount,
            direction: 1,
        };
        ctx.accounts.owner_proof.used = true;
        ctx.accounts.operator_proof.used = true;
        Ok(())
    }

    pub fn withdraw_token(ctx: Context<WithdrawToken>) -> Result<()> {
        withdrawal(
            &ctx.accounts.owner_proof,
            &ctx.accounts.operator_proof,
            &ctx.accounts.config,
            ctx.accounts.config.key(),
            &ctx.accounts.policy,
            ctx.accounts.policy.key(),
        )?;
        let cmd = &ctx.accounts.owner_proof.command;
        require!(
            cmd.asset == ctx.accounts.mint.key() && cmd.destination == ctx.accounts.recipient.key(),
            QuantumError::WrongCommand
        );
        wallet_destination(&ctx.accounts.recipient.to_account_info())?;
        let seed = ctx.accounts.config.seed;
        let bump = [ctx.accounts.config.bump];
        let seeds: &[&[u8]] = &[b"config", seed.as_ref(), &bump];
        token::transfer_checked(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.to_account_info(),
                TransferChecked {
                    from: ctx.accounts.vault.to_account_info(),
                    mint: ctx.accounts.mint.to_account_info(),
                    to: ctx.accounts.destination.to_account_info(),
                    authority: ctx.accounts.config.to_account_info(),
                },
                &[seeds],
            ),
            cmd.amount,
            ctx.accounts.mint.decimals,
        )?;
        *ctx.accounts.receipt = Receipt {
            config: ctx.accounts.config.key(),
            policy: ctx.accounts.policy.key(),
            nonce: cmd.nonce,
            asset: cmd.asset,
            wallet: cmd.destination,
            amount: cmd.amount,
            direction: 1,
        };
        ctx.accounts.owner_proof.used = true;
        ctx.accounts.operator_proof.used = true;
        Ok(())
    }

    pub fn migrate_sol(ctx: Context<MigrateSol>, target: MigrationTarget) -> Result<()> {
        migration_authorization(
            &ctx.accounts.owner_proof,
            &ctx.accounts.operator_proof,
            &ctx.accounts.config,
            ctx.accounts.config.key(),
            &ctx.accounts.policy,
            ctx.accounts.policy.key(),
            &target,
        )?;
        validate_migration_target(
            &target,
            &ctx.accounts.target_program,
            &ctx.accounts.target_program_data,
            &ctx.accounts.target_config,
            &ctx.accounts.target_policy,
        )?;
        let cmd = &ctx.accounts.owner_proof.command;
        let (expected, _) =
            Pubkey::find_program_address(&[b"sol", target.config.as_ref()], &target.program);
        require!(
            cmd.asset == Pubkey::default()
                && target.vault == expected
                && target.vault == ctx.accounts.destination.key()
                && *ctx.accounts.destination.owner == target.program
                && !ctx.accounts.destination.executable,
            QuantumError::WrongMigrationTarget
        );
        let pool = ctx.accounts.sol_pool.to_account_info();
        let remaining = pool
            .lamports()
            .checked_sub(cmd.amount)
            .ok_or(QuantumError::InsufficientFunds)?;
        require!(
            remaining >= Rent::get()?.minimum_balance(pool.data_len()),
            QuantumError::InsufficientFunds
        );
        let destination_balance = ctx
            .accounts
            .destination
            .lamports()
            .checked_add(cmd.amount)
            .ok_or(QuantumError::Overflow)?;
        **pool.try_borrow_mut_lamports()? = remaining;
        **ctx.accounts.destination.try_borrow_mut_lamports()? = destination_balance;
        **ctx.accounts.receipt = MigrationReceipt {
            config: ctx.accounts.config.key(),
            policy: ctx.accounts.policy.key(),
            nonce: cmd.nonce,
            asset: cmd.asset,
            amount: cmd.amount,
            target,
        };
        ctx.accounts.owner_proof.used = true;
        ctx.accounts.operator_proof.used = true;
        Ok(())
    }

    pub fn migrate_token(ctx: Context<MigrateToken>, target: MigrationTarget) -> Result<()> {
        migration_authorization(
            &ctx.accounts.owner_proof,
            &ctx.accounts.operator_proof,
            &ctx.accounts.config,
            ctx.accounts.config.key(),
            &ctx.accounts.policy,
            ctx.accounts.policy.key(),
            &target,
        )?;
        validate_migration_target(
            &target,
            &ctx.accounts.target_program,
            &ctx.accounts.target_program_data,
            &ctx.accounts.target_config,
            &ctx.accounts.target_policy,
        )?;
        let cmd = &ctx.accounts.owner_proof.command;
        require!(
            cmd.asset == ctx.accounts.mint.key() && target.vault == ctx.accounts.destination.key(),
            QuantumError::WrongMigrationTarget
        );
        let seed = ctx.accounts.config.seed;
        let bump = [ctx.accounts.config.bump];
        let seeds: &[&[u8]] = &[b"config", seed.as_ref(), &bump];
        token::transfer_checked(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.to_account_info(),
                TransferChecked {
                    from: ctx.accounts.vault.to_account_info(),
                    mint: ctx.accounts.mint.to_account_info(),
                    to: ctx.accounts.destination.to_account_info(),
                    authority: ctx.accounts.config.to_account_info(),
                },
                &[seeds],
            ),
            cmd.amount,
            ctx.accounts.mint.decimals,
        )?;
        **ctx.accounts.receipt = MigrationReceipt {
            config: ctx.accounts.config.key(),
            policy: ctx.accounts.policy.key(),
            nonce: cmd.nonce,
            asset: cmd.asset,
            amount: cmd.amount,
            target,
        };
        ctx.accounts.owner_proof.used = true;
        ctx.accounts.operator_proof.used = true;
        Ok(())
    }
}

fn migration_authorization(
    owner: &Proof,
    operator: &Proof,
    config: &QuantumConfig,
    config_key: Pubkey,
    policy: &QuantumPolicy,
    policy_key: Pubkey,
    target: &MigrationTarget,
) -> Result<()> {
    checked(owner, config_key, MIGRATE)?;
    checked(operator, config_key, MIGRATE)?;
    require!(
        owner.command == operator.command
            && owner.command.policy == policy_key
            && owner.command.epoch == policy.epoch,
        QuantumError::StalePolicy
    );
    require!(
        owner.key_record == policy.key_record && operator.key_record == config.operator_key,
        QuantumError::WrongKey
    );
    require!(
        target.program != crate::ID
            && target.protocol_version >= 2
            && target.suite_id > 0
            && target.key_fingerprint != [0; 32]
            && target.code_len > 0,
        QuantumError::WrongMigrationTarget
    );
    let command = &owner.command;
    require!(
        command.amount > 0
            && command.destination == target.vault
            && command.next_key == target.program
            && command.next_key_hash == hash(&target.try_to_vec()?).to_bytes(),
        QuantumError::WrongMigrationTarget
    );
    Ok(())
}

// A source vault does not decide which future algorithm is safe. The owner pins
// the reviewed target code, state and key fingerprint in the signed command.
// No administrator can replace a verifier or redirect an approved migration.
fn validate_migration_target(
    target: &MigrationTarget,
    program: &AccountInfo,
    program_data: &AccountInfo,
    config: &AccountInfo,
    policy: &AccountInfo,
) -> Result<()> {
    let loader = anchor_lang::solana_program::bpf_loader_upgradeable::ID;
    let (data_address, _) = Pubkey::find_program_address(&[target.program.as_ref()], &loader);
    require!(
        program.key() == target.program
            && program.executable
            && *program.owner == loader
            && program_data.key() == data_address
            && *program_data.owner == loader
            && !program_data.executable
            && config.key() == target.config
            && policy.key() == target.policy
            && *config.owner == target.program
            && *policy.owner == target.program
            && !config.executable
            && !policy.executable
            && config.data_len() <= 65536
            && policy.data_len() <= 65536,
        QuantumError::WrongMigrationTarget
    );
    let program_bytes = program.try_borrow_data()?;
    require!(
        program_bytes.len() == 36
            && program_bytes[..4] == 2u32.to_le_bytes()
            && program_bytes[4..] == data_address.to_bytes(),
        QuantumError::WrongMigrationTarget
    );
    let code = program_data.try_borrow_data()?;
    let end = 45usize
        .checked_add(target.code_len as usize)
        .ok_or(QuantumError::Overflow)?;
    require!(
        code.len() >= end
            && code[..4] == 3u32.to_le_bytes()
            && code[12] == 0
            && code[end..].iter().all(|byte| *byte == 0)
            && hash(&code[45..end]).to_bytes() == target.code_hash,
        QuantumError::WrongMigrationTarget
    );
    let config_bytes = config.try_borrow_data()?;
    let policy_bytes = policy.try_borrow_data()?;
    let state = anchor_lang::solana_program::hash::hashv(&[
        b"Solana zer0 migration target state v1",
        &hash(&config_bytes).to_bytes(),
        &hash(&policy_bytes).to_bytes(),
    ])
    .to_bytes();
    require!(
        state == target.state_hash,
        QuantumError::WrongMigrationTarget
    );
    Ok(())
}

fn check_expiry(expires: i64) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    require!(
        expires > now && expires <= now.saturating_add(900),
        QuantumError::Expired
    );
    Ok(())
}
fn message(config: &QuantumConfig, address: &Pubkey, command: &Command) -> Result<Vec<u8>> {
    let mut bytes = Vec::with_capacity(313);
    bytes.extend_from_slice(crate::ID.as_ref());
    bytes.extend_from_slice(address.as_ref());
    bytes.extend_from_slice(&config.domain);
    command.serialize(&mut bytes)?;
    Ok(bytes)
}
fn checked(proof: &Proof, config: Pubkey, kind: u8) -> Result<()> {
    require!(proof.verified && !proof.used, QuantumError::Unverified);
    require!(
        proof.config == config && proof.command.kind == kind,
        QuantumError::WrongCommand
    );
    check_expiry(proof.command.expires_at)
}
fn wallet_destination(account: &AccountInfo) -> Result<()> {
    require!(
        *account.owner == anchor_lang::system_program::ID
            && account.data_is_empty()
            && !account.executable,
        QuantumError::InvalidDestination
    );
    Ok(())
}
fn withdrawal(
    owner: &Proof,
    operator: &Proof,
    config: &QuantumConfig,
    config_key: Pubkey,
    policy: &QuantumPolicy,
    policy_key: Pubkey,
) -> Result<()> {
    checked(owner, config_key, WITHDRAW)?;
    checked(operator, config_key, WITHDRAW)?;
    require!(
        owner.command == operator.command && owner.command.policy == policy_key,
        QuantumError::WrongCommand
    );
    require!(
        owner.key_record == policy.key_record && operator.key_record == config.operator_key,
        QuantumError::WrongKey
    );
    require!(
        owner.command.epoch == policy.epoch,
        QuantumError::StalePolicy
    );
    require!(
        owner.command.amount > 0
            && owner.command.next_key == Pubkey::default()
            && owner.command.next_key_hash == [0; 32],
        QuantumError::WrongCommand
    );
    Ok(())
}

#[account(zero_copy)]
pub struct QuantumKey {
    pub writer: Pubkey,
    pub fingerprint: [u8; 32],
    pub sealed: u64,
    pub raw: [u8; 1312],
    pub prepared: [u8; 20544],
}
#[derive(AnchorSerialize, AnchorDeserialize, Clone, PartialEq, Eq)]
pub struct Command {
    pub kind: u8,
    pub policy: Pubkey,
    pub epoch: u64,
    pub nonce: [u8; 32],
    pub asset: Pubkey,
    pub amount: u64,
    pub destination: Pubkey,
    pub next_key: Pubkey,
    pub next_key_hash: [u8; 32],
    pub expires_at: i64,
}
#[account]
pub struct QuantumConfig {
    pub seed: Pubkey,
    pub operator_key: Pubkey,
    pub domain: [u8; 32],
    pub bump: u8,
    pub operator_epoch: u64,
}
#[account]
pub struct OperatorHistory {
    pub config: Pubkey,
    pub fingerprint: [u8; 32],
    pub first_epoch: u64,
}
#[account]
pub struct SolPool {
    pub config: Pubkey,
    pub bump: u8,
}
#[account]
pub struct QuantumPolicy {
    pub config: Pubkey,
    pub key_record: Pubkey,
    pub wallet: Pubkey,
    pub epoch: u64,
    pub nonce: [u8; 32],
    pub bump: u8,
}
#[account]
pub struct Proof {
    pub writer: Pubkey,
    pub config: Pubkey,
    pub key_record: Pubkey,
    pub command: Command,
    pub signature: Vec<u8>,
    pub verified: bool,
    pub used: bool,
}
#[account]
pub struct Receipt {
    pub config: Pubkey,
    pub policy: Pubkey,
    pub nonce: [u8; 32],
    pub asset: Pubkey,
    pub wallet: Pubkey,
    pub amount: u64,
    pub direction: u8,
}
#[derive(AnchorSerialize, AnchorDeserialize, Clone)]
pub struct MigrationTarget {
    pub program: Pubkey,
    pub config: Pubkey,
    pub policy: Pubkey,
    pub vault: Pubkey,
    pub code_hash: [u8; 32],
    pub state_hash: [u8; 32],
    pub key_fingerprint: [u8; 32],
    pub code_len: u32,
    pub protocol_version: u16,
    pub suite_id: u16,
}
#[account]
pub struct MigrationReceipt {
    pub config: Pubkey,
    pub policy: Pubkey,
    pub nonce: [u8; 32],
    pub asset: Pubkey,
    pub amount: u64,
    pub target: MigrationTarget,
}

#[derive(Accounts)]
pub struct MigrateSol<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    pub config: Account<'info, QuantumConfig>,
    #[account(has_one=config)]
    pub policy: Account<'info, QuantumPolicy>,
    #[account(mut)]
    pub owner_proof: Account<'info, Proof>,
    #[account(mut)]
    pub operator_proof: Account<'info, Proof>,
    #[account(mut,seeds=[b"sol",config.key().as_ref()],bump=sol_pool.bump,has_one=config)]
    pub sol_pool: Account<'info, SolPool>,
    /// CHECK: exact immutable program and byte hash checked before transfer.
    pub target_program: UncheckedAccount<'info>,
    /// CHECK: canonical loader state and immutable authority checked before transfer.
    pub target_program_data: UncheckedAccount<'info>,
    /// CHECK: target-owned state is hashed into the owner's approval.
    pub target_config: UncheckedAccount<'info>,
    /// CHECK: target-owned policy state is hashed into the owner's approval.
    pub target_policy: UncheckedAccount<'info>,
    /// CHECK: exact canonical target SOL pool checked before transfer.
    #[account(mut)]
    pub destination: UncheckedAccount<'info>,
    #[account(init,payer=payer,space=376,seeds=[b"out",config.key().as_ref(),owner_proof.command.nonce.as_ref()],bump)]
    pub receipt: Box<Account<'info, MigrationReceipt>>,
    pub system_program: Program<'info, System>,
}
#[derive(Accounts)]
pub struct MigrateToken<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(seeds=[b"config",config.seed.as_ref()],bump=config.bump)]
    pub config: Account<'info, QuantumConfig>,
    #[account(has_one=config)]
    pub policy: Account<'info, QuantumPolicy>,
    #[account(mut)]
    pub owner_proof: Account<'info, Proof>,
    #[account(mut)]
    pub operator_proof: Account<'info, Proof>,
    pub mint: Account<'info, Mint>,
    #[account(mut,associated_token::mint=mint,associated_token::authority=config)]
    pub vault: Account<'info, TokenAccount>,
    /// CHECK: exact immutable program and byte hash checked before transfer.
    pub target_program: UncheckedAccount<'info>,
    /// CHECK: canonical loader state and immutable authority checked before transfer.
    pub target_program_data: UncheckedAccount<'info>,
    /// CHECK: target-owned state is hashed into the owner's approval.
    pub target_config: UncheckedAccount<'info>,
    /// CHECK: target-owned policy state is hashed into the owner's approval.
    pub target_policy: UncheckedAccount<'info>,
    #[account(mut,associated_token::mint=mint,associated_token::authority=target_config)]
    pub destination: Account<'info, TokenAccount>,
    #[account(init,payer=payer,space=376,seeds=[b"out",config.key().as_ref(),owner_proof.command.nonce.as_ref()],bump)]
    pub receipt: Box<Account<'info, MigrationReceipt>>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct InitializeKey<'info> {
    pub payer: Signer<'info>,
    #[account(zero)]
    pub key: AccountLoader<'info, QuantumKey>,
}
#[derive(Accounts)]
pub struct WriteKey<'info> {
    pub writer: Signer<'info>,
    #[account(mut)]
    pub key: AccountLoader<'info, QuantumKey>,
}
#[derive(Accounts)]
pub struct PrepareKey<'info> {
    #[account(mut)]
    pub key: AccountLoader<'info, QuantumKey>,
}
#[derive(Accounts)]
#[instruction(domain: [u8; 32], operator_fingerprint: [u8; 32])]
pub struct Initialize<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    pub operator_key: AccountLoader<'info, QuantumKey>,
    #[account(init,payer=payer,space=113,seeds=[b"config",payer.key().as_ref()],bump)]
    pub config: Account<'info, QuantumConfig>,
    #[account(init,payer=payer,space=41,seeds=[b"sol",config.key().as_ref()],bump)]
    pub sol_pool: Account<'info, SolPool>,
    #[account(init,payer=payer,space=80,seeds=[b"operator-key",config.key().as_ref(),operator_fingerprint.as_ref()],bump)]
    pub operator_history: Account<'info, OperatorHistory>,
    pub system_program: Program<'info, System>,
}
#[derive(Accounts)]
pub struct RotateOperator<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(mut)]
    pub config: Account<'info, QuantumConfig>,
    #[account(mut)]
    pub proof: Account<'info, Proof>,
    pub next_key: AccountLoader<'info, QuantumKey>,
    #[account(init,payer=payer,space=80,seeds=[b"operator-key",config.key().as_ref(),proof.command.next_key_hash.as_ref()],bump)]
    pub operator_history: Account<'info, OperatorHistory>,
    pub system_program: Program<'info, System>,
}
#[derive(Accounts)]
#[instruction(command: Command)]
pub struct StartProof<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    pub config: Account<'info, QuantumConfig>,
    pub key: AccountLoader<'info, QuantumKey>,
    #[account(init,payer=payer,space=PROOF_SPACE,seeds=[b"proof",config.key().as_ref(),key.key().as_ref(),payer.key().as_ref(),command.nonce.as_ref()],bump)]
    pub proof: Account<'info, Proof>,
    pub system_program: Program<'info, System>,
}
#[derive(Accounts)]
pub struct WriteProof<'info> {
    pub writer: Signer<'info>,
    #[account(mut)]
    pub proof: Account<'info, Proof>,
}
#[derive(Accounts)]
pub struct VerifyProof<'info> {
    pub config: Account<'info, QuantumConfig>,
    pub key: AccountLoader<'info, QuantumKey>,
    #[account(mut)]
    pub proof: Account<'info, Proof>,
}
#[derive(Accounts)]
pub struct Register<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    pub config: Account<'info, QuantumConfig>,
    #[account(mut)]
    pub proof: Account<'info, Proof>,
    #[account(init,payer=payer,space=145,seeds=[b"policy",config.key().as_ref(),proof.command.nonce.as_ref()],bump)]
    pub policy: Account<'info, QuantumPolicy>,
    pub system_program: Program<'info, System>,
}
#[derive(Accounts)]
pub struct Recover<'info> {
    pub config: Account<'info, QuantumConfig>,
    #[account(mut,has_one=config)]
    pub policy: Account<'info, QuantumPolicy>,
    #[account(mut)]
    pub proof: Account<'info, Proof>,
    pub next_key: AccountLoader<'info, QuantumKey>,
}
#[derive(Accounts)]
#[instruction(nonce: [u8;32])]
pub struct DepositSol<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    pub config: Account<'info, QuantumConfig>,
    #[account(has_one=config)]
    pub policy: Account<'info, QuantumPolicy>,
    #[account(mut,seeds=[b"sol",config.key().as_ref()],bump=sol_pool.bump,has_one=config)]
    pub sol_pool: Account<'info, SolPool>,
    #[account(init,payer=payer,space=177,seeds=[b"in",config.key().as_ref(),payer.key().as_ref(),nonce.as_ref()],bump)]
    pub receipt: Account<'info, Receipt>,
    pub system_program: Program<'info, System>,
}
#[derive(Accounts)]
#[instruction(nonce: [u8;32])]
pub struct DepositToken<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    pub config: Account<'info, QuantumConfig>,
    #[account(has_one=config)]
    pub policy: Account<'info, QuantumPolicy>,
    pub mint: Account<'info, Mint>,
    #[account(mut,token::mint=mint,token::authority=payer)]
    pub source: Account<'info, TokenAccount>,
    #[account(init_if_needed,payer=payer,associated_token::mint=mint,associated_token::authority=config)]
    pub vault: Account<'info, TokenAccount>,
    #[account(init,payer=payer,space=177,seeds=[b"in",config.key().as_ref(),payer.key().as_ref(),nonce.as_ref()],bump)]
    pub receipt: Account<'info, Receipt>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}
#[derive(Accounts)]
pub struct WithdrawSol<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    pub config: Account<'info, QuantumConfig>,
    #[account(has_one=config)]
    pub policy: Account<'info, QuantumPolicy>,
    #[account(mut)]
    pub owner_proof: Account<'info, Proof>,
    #[account(mut)]
    pub operator_proof: Account<'info, Proof>,
    #[account(mut,seeds=[b"sol",config.key().as_ref()],bump=sol_pool.bump,has_one=config)]
    pub sol_pool: Account<'info, SolPool>,
    /// CHECK: exact destination is bound into both ML-DSA signatures.
    #[account(mut)]
    pub destination: UncheckedAccount<'info>,
    #[account(init,payer=payer,space=177,seeds=[b"out",config.key().as_ref(),owner_proof.command.nonce.as_ref()],bump)]
    pub receipt: Account<'info, Receipt>,
    pub system_program: Program<'info, System>,
}
#[derive(Accounts)]
pub struct WithdrawToken<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(seeds=[b"config",config.seed.as_ref()],bump=config.bump)]
    pub config: Account<'info, QuantumConfig>,
    #[account(has_one=config)]
    pub policy: Account<'info, QuantumPolicy>,
    #[account(mut)]
    pub owner_proof: Account<'info, Proof>,
    #[account(mut)]
    pub operator_proof: Account<'info, Proof>,
    pub mint: Account<'info, Mint>,
    #[account(mut,associated_token::mint=mint,associated_token::authority=config)]
    pub vault: Account<'info, TokenAccount>,
    /// CHECK: recipient is bound into both signatures and the destination token account.
    pub recipient: UncheckedAccount<'info>,
    #[account(mut,token::mint=mint,token::authority=recipient)]
    pub destination: Account<'info, TokenAccount>,
    #[account(init,payer=payer,space=177,seeds=[b"out",config.key().as_ref(),owner_proof.command.nonce.as_ref()],bump)]
    pub receipt: Account<'info, Receipt>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[error_code]
pub enum QuantumError {
    #[msg("This record is immutable")]
    Sealed,
    #[msg("Wrong upload authority")]
    WrongWriter,
    #[msg("Upload exceeds its buffer")]
    Bounds,
    #[msg("Public key does not match")]
    WrongKey,
    #[msg("Prepare the public key first")]
    UnpreparedKey,
    #[msg("Invalid post-quantum signature")]
    BadSignature,
    #[msg("Authorization is expired or too far in the future")]
    Expired,
    #[msg("Authorization has not been verified or has already been used")]
    Unverified,
    #[msg("Authorization does not match this action")]
    WrongCommand,
    #[msg("This authorization predates recovery")]
    StalePolicy,
    #[msg("Amount must be positive")]
    ZeroAmount,
    #[msg("Vault has insufficient backing")]
    InsufficientFunds,
    #[msg("Integer overflow")]
    Overflow,
    #[msg("Use a regular Solana wallet destination")]
    InvalidDestination,
    #[msg("Migration target does not match the reviewed immutable deployment")]
    WrongMigrationTarget,
}

#[cfg(test)]
mod verifier_tests {
    use super::*;

    fn decode_hex(value: &str) -> Vec<u8> {
        assert_eq!(value.len() % 2, 0);
        (0..value.len())
            .step_by(2)
            .map(|i| u8::from_str_radix(&value[i..i + 2], 16).unwrap())
            .collect()
    }

    #[test]
    fn immutable_key_account_layout_matches_wire_contract() {
        assert_eq!(8 + core::mem::size_of::<QuantumKey>(), KEY_SPACE);
        assert_eq!(core::mem::size_of::<PreparedVerifyingKey>(), 20544);
        let command = Command {
            kind: WITHDRAW,
            policy: Pubkey::default(),
            epoch: u64::MAX,
            nonce: [0; 32],
            asset: Pubkey::default(),
            amount: u64::MAX,
            destination: Pubkey::default(),
            next_key: Pubkey::default(),
            next_key_hash: [0; 32],
            expires_at: i64::MAX,
        };
        assert_eq!(command.try_to_vec().unwrap().len(), 217);
    }

    #[test]
    fn pinned_wycheproof_corpus_matches_compact_and_prepared_verifiers() {
        let corpus: serde_json::Value =
            serde_json::from_str(include_str!("../test-vectors/mldsa_44_verify_test.json"))
                .unwrap();
        let mut checked = 0;
        for group in corpus["testGroups"].as_array().unwrap() {
            let key_bytes = decode_hex(group["publicKey"].as_str().unwrap());
            let key = VerifyingKey::<false>::from_slice(&key_bytes);
            for case in group["tests"].as_array().unwrap() {
                let message = decode_hex(case["msg"].as_str().unwrap());
                let context = decode_hex(case["ctx"].as_str().unwrap_or(""));
                let signature_bytes = decode_hex(case["sig"].as_str().unwrap());
                let signature = Signature::from_slice(&signature_bytes);
                let expected = case["result"] == "valid";
                let mut compact = false;
                let mut prepared = false;
                if let (Ok(key), Ok(signature)) = (&key, &signature) {
                    compact = key
                        .verify_with_context(&message, &context, signature)
                        .is_ok();
                    prepared = key
                        .prepare()
                        .verify_with_context(&message, &context, signature)
                        .is_ok();
                }
                assert_eq!(
                    compact, expected,
                    "compact verifier tcId {}: {}",
                    case["tcId"], case["comment"]
                );
                assert_eq!(
                    prepared, expected,
                    "prepared verifier tcId {}: {}",
                    case["tcId"], case["comment"]
                );
                checked += 1;
            }
        }
        assert_eq!(checked, corpus["numberOfTests"].as_u64().unwrap());
    }
}
