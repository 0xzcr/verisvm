use anchor_lang::prelude::*;

#[error_code]
pub enum ZkInferError {
    #[msg("A string field exceeds its maximum length")]
    StringTooLong,
    #[msg("The provider bond is below the protocol minimum")]
    BondTooSmall,
    #[msg("Verifying key bytes have an invalid length")]
    InvalidVerifyingKeyLength,
    #[msg("Number of public inputs is outside the supported range")]
    UnsupportedPublicInputCount,
    #[msg("The verifying key does not hash to the declared vk_hash")]
    VerifyingKeyHashMismatch,
    #[msg("Value is not a canonical BN254 scalar field element")]
    NotAFieldElement,
    #[msg("Model id must not be empty")]
    EmptyModelId,
    #[msg("Price must be greater than zero")]
    InvalidPrice,
    #[msg("Model is not accepting requests")]
    ModelInactive,
    #[msg("Timeout is outside the allowed range")]
    InvalidTimeout,
    #[msg("Request is not pending")]
    RequestNotPending,
    #[msg("Request has expired; the user can reclaim the escrow")]
    RequestExpired,
    #[msg("Request has not expired yet")]
    RequestNotExpired,
    #[msg("Request is still pending")]
    RequestStillPending,
    #[msg("Arithmetic overflow")]
    MathOverflow,
}
