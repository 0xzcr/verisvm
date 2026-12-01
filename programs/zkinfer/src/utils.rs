use anchor_lang::prelude::*;

use crate::error::ZkInferError;

/// Move lamports out of an account owned by this program (PDAs we created) into any account.
pub fn transfer_from_program_account(from: &AccountInfo, to: &AccountInfo, lamports: u64) -> Result<()> {
    if lamports == 0 {
        return Ok(());
    }
    let new_from = from.lamports().checked_sub(lamports).ok_or(ZkInferError::MathOverflow)?;
    let new_to = to.lamports().checked_add(lamports).ok_or(ZkInferError::MathOverflow)?;
    **from.try_borrow_mut_lamports()? = new_from;
    **to.try_borrow_mut_lamports()? = new_to;
    Ok(())
}

pub fn require_max_len(value: &str, max: usize) -> Result<()> {
    require!(value.len() <= max, ZkInferError::StringTooLong);
    Ok(())
}
