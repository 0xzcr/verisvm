use anchor_lang::prelude::*;

use crate::{constants::*, error::ZkInferError, events::ProviderRegistered, state::Provider, utils::require_max_len};

#[derive(Accounts)]
pub struct ProviderRegister<'info> {
    #[account(mut)]
    pub authority: Signer<'info>,
    #[account(
        init,
        payer = authority,
        space = 8 + Provider::INIT_SPACE,
        seeds = [PROVIDER_SEED, authority.key().as_ref()],
        bump
    )]
    pub provider: Account<'info, Provider>,
    pub system_program: Program<'info, System>,
}

/// Register as an inference provider and post a bond that backs every proof you submit.
pub fn handle_provider_register(
    ctx: Context<ProviderRegister>,
    name: String,
    endpoint: String,
    bond_lamports: u64,
) -> Result<()> {
    require_max_len(&name, MAX_NAME_LEN)?;
    require_max_len(&endpoint, MAX_ENDPOINT_LEN)?;
    require!(bond_lamports >= MIN_PROVIDER_BOND_LAMPORTS, ZkInferError::BondTooSmall);

    let cpi = anchor_lang::system_program::Transfer {
        from: ctx.accounts.authority.to_account_info(),
        to: ctx.accounts.provider.to_account_info(),
    };
    anchor_lang::system_program::transfer(CpiContext::new(anchor_lang::system_program::ID, cpi), bond_lamports)?;

    let provider = &mut ctx.accounts.provider;
    provider.authority = ctx.accounts.authority.key();
    provider.bond_lamports = bond_lamports;
    provider.verified_count = 0;
    provider.rejected_count = 0;
    provider.total_earned_lamports = 0;
    provider.total_slashed_lamports = 0;
    provider.registered_at = Clock::get()?.unix_timestamp;
    provider.models_registered = 0;
    provider.bump = ctx.bumps.provider;
    provider.name = name;
    provider.endpoint = endpoint;

    emit!(ProviderRegistered {
        provider: provider.key(),
        authority: provider.authority,
        bond_lamports,
    });
    msg!("zkInfer: provider registered with a {} lamport bond", bond_lamports);
    Ok(())
}
