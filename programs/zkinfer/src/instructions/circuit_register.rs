use anchor_lang::prelude::*;

use crate::{
    constants::*, error::ZkInferError, events::CircuitRegistered, state::Circuit, utils::require_max_len,
};

#[derive(Accounts)]
#[instruction(vk_hash: [u8; 32])]
pub struct CircuitRegister<'info> {
    #[account(mut)]
    pub authority: Signer<'info>,
    #[account(
        init,
        payer = authority,
        space = 8 + Circuit::INIT_SPACE,
        seeds = [CIRCUIT_SEED, vk_hash.as_ref()],
        bump
    )]
    pub circuit: Box<Account<'info, Circuit>>,
    pub system_program: Program<'info, System>,
}

/// Publish a Groth16 verifying key. Permissionless and content-addressed: the account
/// address is derived from sha256(vk), so a circuit can only ever hold the key it names.
///
/// `vk_bytes` = alpha (64) ‖ beta (128) ‖ gamma (128) ‖ delta (128) ‖ ic[0..=n] (64 each).
pub fn handle_circuit_register(
    ctx: Context<CircuitRegister>,
    vk_hash: [u8; 32],
    name: String,
    vk_bytes: Vec<u8>,
) -> Result<()> {
    require_max_len(&name, MAX_NAME_LEN)?;
    require!(
        vk_bytes.len() > VK_FIXED_LEN && (vk_bytes.len() - VK_FIXED_LEN) % G1_LEN == 0,
        ZkInferError::InvalidVerifyingKeyLength
    );
    let ic_len = (vk_bytes.len() - VK_FIXED_LEN) / G1_LEN;
    let num_public = ic_len - 1;
    require!(
        (MIN_PUBLIC_INPUTS..=MAX_PUBLIC_INPUTS).contains(&num_public),
        ZkInferError::UnsupportedPublicInputCount
    );
    let computed = solana_sha256_hasher::hashv(&[&vk_bytes]).to_bytes();
    require!(computed == vk_hash, ZkInferError::VerifyingKeyHashMismatch);

    let circuit = &mut ctx.accounts.circuit;
    circuit.vk_hash = vk_hash;
    circuit.authority = ctx.accounts.authority.key();
    circuit.registered_at = Clock::get()?.unix_timestamp;
    circuit.num_public_inputs = num_public as u8;
    circuit.bump = ctx.bumps.circuit;
    circuit.vk_alpha_g1.copy_from_slice(&vk_bytes[0..64]);
    circuit.vk_beta_g2.copy_from_slice(&vk_bytes[64..192]);
    circuit.vk_gamma_g2.copy_from_slice(&vk_bytes[192..320]);
    circuit.vk_delta_g2.copy_from_slice(&vk_bytes[320..448]);
    circuit.name = name;
    circuit.vk_ic = vk_bytes[VK_FIXED_LEN..]
        .chunks_exact(G1_LEN)
        .map(|c| {
            let mut p = [0u8; 64];
            p.copy_from_slice(c);
            p
        })
        .collect();

    emit!(CircuitRegistered {
        circuit: circuit.key(),
        vk_hash,
        num_public_inputs: circuit.num_public_inputs,
    });
    msg!("zkInfer: circuit registered ({} public inputs)", num_public);
    Ok(())
}
