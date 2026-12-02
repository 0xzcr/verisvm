use anchor_lang::prelude::*;

use crate::{
    constants::*,
    error::ZkInferError,
    events::ModelRegistered,
    groth16::is_canonical_scalar,
    state::{Circuit, Model, Provider},
    utils::require_max_len,
};

#[derive(Accounts)]
#[instruction(model_id: [u8; 32])]
pub struct ModelRegister<'info> {
    #[account(mut)]
    pub authority: Signer<'info>,
    #[account(
        mut,
        seeds = [PROVIDER_SEED, authority.key().as_ref()],
        bump = provider.bump,
        has_one = authority
    )]
    pub provider: Account<'info, Provider>,
    pub circuit: Box<Account<'info, Circuit>>,
    #[account(
        init,
        payer = authority,
        space = 8 + Model::INIT_SPACE,
        seeds = [MODEL_SEED, provider.key().as_ref(), model_id.as_ref()],
        bump
    )]
    pub model: Box<Account<'info, Model>>,
    pub system_program: Program<'info, System>,
}

/// Bind a model id to a Poseidon commitment of its weights, forever.
/// There is deliberately no instruction to change a commitment: new weights = new model id.
pub fn handle_model_register(
    ctx: Context<ModelRegister>,
    model_id: [u8; 32],
    name: String,
    version: String,
    commitment: [u8; 32],
    metadata_hash: [u8; 32],
    price_lamports: u64,
) -> Result<()> {
    require!(model_id.iter().any(|b| *b != 0), ZkInferError::EmptyModelId);
    require_max_len(&name, MAX_NAME_LEN)?;
    require_max_len(&version, MAX_VERSION_LEN)?;
    require!(is_canonical_scalar(&commitment), ZkInferError::NotAFieldElement);
    require!(price_lamports > 0, ZkInferError::InvalidPrice);

    let clock = Clock::get()?;
    let model = &mut ctx.accounts.model;
    model.provider = ctx.accounts.provider.key();
    model.authority = ctx.accounts.authority.key();
    model.circuit = ctx.accounts.circuit.key();
    model.model_id = model_id;
    model.commitment = commitment;
    model.metadata_hash = metadata_hash;
    model.price_lamports = price_lamports;
    model.registered_at = clock.unix_timestamp;
    model.registered_slot = clock.slot;
    model.active = true;
    model.bump = ctx.bumps.model;
    model.name = name;
    model.version = version;

    let provider = &mut ctx.accounts.provider;
    provider.models_registered = provider.models_registered.checked_add(1).ok_or(ZkInferError::MathOverflow)?;

    emit!(ModelRegistered {
        model: model.key(),
        provider: model.provider,
        model_id,
        commitment,
        price_lamports,
    });
    msg!("zkInfer: model '{}' v{} registered", model.name, model.version);
    Ok(())
}
