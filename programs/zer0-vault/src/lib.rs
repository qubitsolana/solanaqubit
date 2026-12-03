use anchor_lang::prelude::*;
use anchor_spl::{
    associated_token::AssociatedToken,
    token::{self, Mint, Token, TokenAccount, TransferChecked},
};

declare_id!("B6cPFKXvUfofqHcjGQo3mfpw54RYwpyr2EdQUudKL8Ut");

#[program]
pub mod zer0_vault {
    use super::*;
    pub fn initialize(ctx: Context<Initialize>, operator: Pubkey) -> Result<()> {
        require!(operator != Pubkey::default(), VaultError::InvalidOperator);
        *ctx.accounts.config = Configuration {
            seed: ctx.accounts.admin.key(),
            admin: ctx.accounts.admin.key(),
            operator,
            paused: false,
            bump: ctx.bumps.config,
        };
        Ok(())
    }
    pub fn configure(ctx: Context<Configure>, operator: Pubkey, paused: bool) -> Result<()> {
        require!(operator != Pubkey::default(), VaultError::InvalidOperator);
        ctx.accounts.config.operator = operator;
        ctx.accounts.config.paused = paused;
        Ok(())
    }
    pub fn set_asset(ctx: Context<SetAsset>, enabled: bool) -> Result<()> {
        *ctx.accounts.policy = AssetPolicy {
            config: ctx.accounts.config.key(),
            mint: ctx.accounts.mint.key(),
            enabled,
            bump: ctx.bumps.policy,
        };
        Ok(())
    }
    pub fn deposit(ctx: Context<Deposit>, nonce: [u8; 32], amount: u64) -> Result<()> {
        require!(amount > 0, VaultError::ZeroAmount);
        require!(!ctx.accounts.config.paused, VaultError::Paused);
        require!(ctx.accounts.policy.enabled, VaultError::AssetDisabled);
        token::transfer_checked(
            CpiContext::new(
                ctx.accounts.token_program.to_account_info(),
                TransferChecked {
                    from: ctx.accounts.source.to_account_info(),
                    mint: ctx.accounts.mint.to_account_info(),
                    to: ctx.accounts.vault.to_account_info(),
                    authority: ctx.accounts.owner.to_account_info(),
                },
            ),
            amount,
            ctx.accounts.mint.decimals,
        )?;
        *ctx.accounts.receipt = DepositReceipt {
            config: ctx.accounts.config.key(),
            owner: ctx.accounts.owner.key(),
            mint: ctx.accounts.mint.key(),
            amount,
            nonce,
            bump: ctx.bumps.receipt,
        };
        emit!(Deposited {
            receipt: ctx.accounts.receipt.key(),
            owner: ctx.accounts.owner.key(),
            mint: ctx.accounts.mint.key(),
            amount
        });
        Ok(())
    }
    pub fn payout(ctx: Context<Payout>, payout_id: [u8; 32], amount: u64) -> Result<()> {
        require!(amount > 0, VaultError::ZeroAmount);
        // Pausing stops new deposits, not already owed exits. The ledger must
        // reserve and authorize the payout before the operator signs it.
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
            amount,
            ctx.accounts.mint.decimals,
        )?;
        *ctx.accounts.receipt = PayoutReceipt {
            config: ctx.accounts.config.key(),
            payout_id,
            recipient: ctx.accounts.recipient.key(),
            mint: ctx.accounts.mint.key(),
            amount,
        };
        emit!(PaidOut {
            receipt: ctx.accounts.receipt.key(),
            recipient: ctx.accounts.recipient.key(),
            mint: ctx.accounts.mint.key(),
            amount
        });
        Ok(())
    }
}

#[account]
pub struct Configuration {
    pub seed: Pubkey,
    pub admin: Pubkey,
    pub operator: Pubkey,
    pub paused: bool,
    pub bump: u8,
}
#[account]
pub struct AssetPolicy {
    pub config: Pubkey,
    pub mint: Pubkey,
    pub enabled: bool,
    pub bump: u8,
}
#[account]
pub struct DepositReceipt {
    pub config: Pubkey,
    pub owner: Pubkey,
    pub mint: Pubkey,
    pub amount: u64,
    pub nonce: [u8; 32],
    pub bump: u8,
}
#[account]
pub struct PayoutReceipt {
    pub config: Pubkey,
    pub payout_id: [u8; 32],
    pub recipient: Pubkey,
    pub mint: Pubkey,
    pub amount: u64,
}

#[derive(Accounts)]
pub struct Initialize<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,
    #[account(init,payer=admin,space=8+98,seeds=[b"config",admin.key().as_ref()],bump)]
    pub config: Account<'info, Configuration>,
    pub system_program: Program<'info, System>,
}
#[derive(Accounts)]
pub struct Configure<'info> {
    pub admin: Signer<'info>,
    #[account(mut,seeds=[b"config",config.seed.as_ref()],bump=config.bump,has_one=admin)]
    pub config: Account<'info, Configuration>,
}
#[derive(Accounts)]
pub struct SetAsset<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,
    #[account(seeds=[b"config",config.seed.as_ref()],bump=config.bump,has_one=admin)]
    pub config: Account<'info, Configuration>,
    pub mint: Account<'info, Mint>,
    #[account(init_if_needed,payer=admin,space=8+66,seeds=[b"asset",config.key().as_ref(),mint.key().as_ref()],bump)]
    pub policy: Account<'info, AssetPolicy>,
    #[account(init_if_needed,payer=admin,associated_token::mint=mint,associated_token::authority=config)]
    pub vault: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}
#[derive(Accounts)]
#[instruction(nonce: [u8;32])]
pub struct Deposit<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(seeds=[b"config",config.seed.as_ref()],bump=config.bump)]
    pub config: Account<'info, Configuration>,
    pub mint: Account<'info, Mint>,
    #[account(seeds=[b"asset",config.key().as_ref(),mint.key().as_ref()],bump=policy.bump,has_one=config,has_one=mint)]
    pub policy: Account<'info, AssetPolicy>,
    #[account(mut,token::mint=mint,token::authority=owner)]
    pub source: Account<'info, TokenAccount>,
    #[account(mut,associated_token::mint=mint,associated_token::authority=config)]
    pub vault: Account<'info, TokenAccount>,
    #[account(init,payer=owner,space=8+137,seeds=[b"deposit",config.key().as_ref(),owner.key().as_ref(),nonce.as_ref()],bump)]
    pub receipt: Account<'info, DepositReceipt>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}
#[derive(Accounts)]
#[instruction(payout_id: [u8;32])]
pub struct Payout<'info> {
    #[account(mut)]
    pub operator: Signer<'info>,
    #[account(seeds=[b"config",config.seed.as_ref()],bump=config.bump,has_one=operator)]
    pub config: Account<'info, Configuration>,
    pub mint: Account<'info, Mint>,
    #[account(mut,associated_token::mint=mint,associated_token::authority=config)]
    pub vault: Account<'info, TokenAccount>,
    /// CHECK: destination token account is constrained to this recipient.
    pub recipient: UncheckedAccount<'info>,
    #[account(mut,token::mint=mint,token::authority=recipient)]
    pub destination: Account<'info, TokenAccount>,
    #[account(init,payer=operator,space=8+136,seeds=[b"payout",config.key().as_ref(),payout_id.as_ref()],bump)]
    pub receipt: Account<'info, PayoutReceipt>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[event]
pub struct Deposited {
    pub receipt: Pubkey,
    pub owner: Pubkey,
    pub mint: Pubkey,
    pub amount: u64,
}
#[event]
pub struct PaidOut {
    pub receipt: Pubkey,
    pub recipient: Pubkey,
    pub mint: Pubkey,
    pub amount: u64,
}
#[error_code]
pub enum VaultError {
    #[msg("Amount must be positive")]
    ZeroAmount,
    #[msg("New deposits are paused")]
    Paused,
    #[msg("This asset is disabled")]
    AssetDisabled,
    #[msg("An operator must be specified")]
    InvalidOperator,
}
