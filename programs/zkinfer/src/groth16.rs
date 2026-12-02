//! Groth16 verification over BN254 with Solana's `alt_bn128` syscalls.
//!
//! Checks the same equation as snarkjs (and Light Protocol's `groth16-solana`):
//!
//! ```text
//!   e(-A, B) · e(vk_x, γ) · e(C, δ) · e(α, β) == 1,   vk_x = IC₀ + Σ pubᵢ · ICᵢ₊₁
//! ```
//!
//! All encodings are big-endian EIP-196/197 (G1 = x‖y, G2 = x.c1‖x.c0‖y.c1‖y.c0).
//! Unlike `groth16-solana`, proof A is negated here, so callers submit snarkjs proofs
//! unmodified, and the number of public inputs is read from the on-chain verifying key
//! (one program serves many circuits).
//!
//! Cost: one G1 mul + add per public input and a single 4-pair pairing (~90k CU of syscalls).

use solana_bn254::prelude::{
    alt_bn128_g1_addition_be, alt_bn128_g1_multiplication_be, alt_bn128_pairing_be,
};

/// BN254 scalar field modulus r (big-endian).
pub const FR_MODULUS_BE: [u8; 32] = [
    0x30, 0x64, 0x4e, 0x72, 0xe1, 0x31, 0xa0, 0x29, 0xb8, 0x50, 0x45, 0xb6, 0x81, 0x81, 0x58, 0x5d,
    0x28, 0x33, 0xe8, 0x48, 0x79, 0xb9, 0x70, 0x91, 0x43, 0xe1, 0xf5, 0x93, 0xf0, 0x00, 0x00, 0x01,
];

/// BN254 base field modulus q (big-endian).
pub const FQ_MODULUS_BE: [u8; 32] = [
    0x30, 0x64, 0x4e, 0x72, 0xe1, 0x31, 0xa0, 0x29, 0xb8, 0x50, 0x45, 0xb6, 0x81, 0x81, 0x58, 0x5d,
    0x97, 0x81, 0x6a, 0x91, 0x68, 0x71, 0xca, 0x8d, 0x3c, 0x20, 0x8c, 0x16, 0xd8, 0x7c, 0xfd, 0x47,
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Groth16Error {
    /// `public_inputs.len() + 1 != vk.ic.len()`
    PublicInputCountMismatch,
    /// A public input is not a canonical scalar (>= r).
    PublicInputNotInField,
    /// Proof A's y-coordinate is not a canonical base-field element.
    InvalidG1Encoding,
    /// A syscall rejected its input (e.g. a point not on the curve / not in the subgroup).
    SyscallFailed,
    /// Well-formed proof, but the pairing equation does not hold.
    ProofInvalid,
}

pub struct VerifyingKey<'a> {
    pub alpha_g1: &'a [u8; 64],
    pub beta_g2: &'a [u8; 128],
    pub gamma_g2: &'a [u8; 128],
    pub delta_g2: &'a [u8; 128],
    pub ic: &'a [[u8; 64]],
}

/// Big-endian `a < b`.
fn lt_be(a: &[u8; 32], b: &[u8; 32]) -> bool {
    for i in 0..32 {
        if a[i] != b[i] {
            return a[i] < b[i];
        }
    }
    false
}

/// True when `x` is the canonical encoding of an element of Fr.
pub fn is_canonical_scalar(x: &[u8; 32]) -> bool {
    lt_be(x, &FR_MODULUS_BE)
}

/// -(x, y) = (x, q - y); the point at infinity (0, 0) is its own negation.
pub fn negate_g1(p: &[u8; 64]) -> Result<[u8; 64], Groth16Error> {
    let mut out = *p;
    let mut y = [0u8; 32];
    y.copy_from_slice(&p[32..]);
    if y.iter().all(|b| *b == 0) {
        return Ok(out);
    }
    if !lt_be(&y, &FQ_MODULUS_BE) {
        return Err(Groth16Error::InvalidG1Encoding);
    }
    let mut borrow = 0i16;
    for i in (0..32).rev() {
        let mut d = FQ_MODULUS_BE[i] as i16 - y[i] as i16 - borrow;
        if d < 0 {
            d += 256;
            borrow = 1;
        } else {
            borrow = 0;
        }
        out[32 + i] = d as u8;
    }
    Ok(out)
}

pub fn verify(
    vk: &VerifyingKey,
    proof_a: &[u8; 64],
    proof_b: &[u8; 128],
    proof_c: &[u8; 64],
    public_inputs: &[[u8; 32]],
) -> Result<(), Groth16Error> {
    if public_inputs.len() + 1 != vk.ic.len() {
        return Err(Groth16Error::PublicInputCountMismatch);
    }

    // vk_x = IC0 + sum(pub_i * IC_{i+1})
    let mut vk_x = vk.ic[0];
    let mut buf = [0u8; 128];
    for (i, input) in public_inputs.iter().enumerate() {
        if !is_canonical_scalar(input) {
            return Err(Groth16Error::PublicInputNotInField);
        }
        buf[..64].copy_from_slice(&vk.ic[i + 1]);
        buf[64..96].copy_from_slice(input);
        let product =
            alt_bn128_g1_multiplication_be(&buf[..96]).map_err(|_| Groth16Error::SyscallFailed)?;
        buf[..64].copy_from_slice(&vk_x);
        buf[64..128].copy_from_slice(&product);
        let sum = alt_bn128_g1_addition_be(&buf).map_err(|_| Groth16Error::SyscallFailed)?;
        vk_x.copy_from_slice(&sum);
    }

    let neg_a = negate_g1(proof_a)?;
    let mut pairing = [0u8; 4 * 192];
    pairing[0..64].copy_from_slice(&neg_a);
    pairing[64..192].copy_from_slice(proof_b);
    pairing[192..256].copy_from_slice(&vk_x);
    pairing[256..384].copy_from_slice(vk.gamma_g2);
    pairing[384..448].copy_from_slice(proof_c);
    pairing[448..576].copy_from_slice(vk.delta_g2);
    pairing[576..640].copy_from_slice(vk.alpha_g1);
    pairing[640..768].copy_from_slice(vk.beta_g2);

    let result = alt_bn128_pairing_be(&pairing).map_err(|_| Groth16Error::SyscallFailed)?;
    if result.len() == 32 && result[..31].iter().all(|b| *b == 0) && result[31] == 1 {
        Ok(())
    } else {
        Err(Groth16Error::ProofInvalid)
    }
}

#[cfg(test)]
mod tests {
    //! Host-side tests: off-chain, solana-bn254 runs the same math with arkworks.
    //! They use the real proof produced by `npm run circuits` (artifacts/circuit/fixture.json).
    use super::*;

    struct Fixture {
        a: [u8; 64],
        b: [u8; 128],
        c: [u8; 64],
        inputs: Vec<[u8; 32]>,
        alpha: [u8; 64],
        beta: [u8; 128],
        gamma: [u8; 128],
        delta: [u8; 128],
        ic: Vec<[u8; 64]>,
    }

    fn unhex<const N: usize>(v: &serde_json::Value) -> [u8; N] {
        let s = v.as_str().expect("hex string");
        let mut out = [0u8; N];
        assert_eq!(s.len(), 2 * N, "unexpected hex length");
        for i in 0..N {
            out[i] = u8::from_str_radix(&s[2 * i..2 * i + 2], 16).unwrap();
        }
        out
    }

    fn load() -> Option<Fixture> {
        let path = concat!(env!("CARGO_MANIFEST_DIR"), "/../../artifacts/circuit/fixture.json");
        let Ok(raw) = std::fs::read_to_string(path) else {
            eprintln!("skipping: {path} not found (run `npm run circuits`)");
            return None;
        };
        let j: serde_json::Value = serde_json::from_str(&raw).unwrap();
        let e = &j["encoded"];
        let vk = &j["verifyingKey"];
        Some(Fixture {
            a: unhex(&e["proofA"]),
            b: unhex(&e["proofB"]),
            c: unhex(&e["proofC"]),
            inputs: e["publicInputs"].as_array().unwrap().iter().map(unhex::<32>).collect(),
            alpha: unhex(&vk["alpha"]),
            beta: unhex(&vk["beta"]),
            gamma: unhex(&vk["gamma"]),
            delta: unhex(&vk["delta"]),
            ic: vk["ic"].as_array().unwrap().iter().map(unhex::<64>).collect(),
        })
    }

    fn run(f: &Fixture, a: &[u8; 64], inputs: &[[u8; 32]]) -> Result<(), Groth16Error> {
        let vk = VerifyingKey {
            alpha_g1: &f.alpha,
            beta_g2: &f.beta,
            gamma_g2: &f.gamma,
            delta_g2: &f.delta,
            ic: &f.ic,
        };
        verify(&vk, a, &f.b, &f.c, inputs)
    }

    #[test]
    fn valid_proof_verifies() {
        let Some(f) = load() else { return };
        assert_eq!(run(&f, &f.a, &f.inputs), Ok(()));
    }

    #[test]
    fn swapped_model_commitment_fails() {
        let Some(f) = load() else { return };
        let mut inputs = f.inputs.clone();
        inputs[0][31] ^= 1;
        assert_eq!(run(&f, &f.a, &inputs), Err(Groth16Error::ProofInvalid));
    }

    #[test]
    fn tampered_label_fails() {
        let Some(f) = load() else { return };
        let mut inputs = f.inputs.clone();
        inputs[3][31] = (inputs[3][31] + 1) % 10;
        assert_eq!(run(&f, &f.a, &inputs), Err(Groth16Error::ProofInvalid));
    }

    #[test]
    fn non_canonical_input_rejected() {
        let Some(f) = load() else { return };
        let mut inputs = f.inputs.clone();
        inputs[2] = FR_MODULUS_BE;
        assert_eq!(run(&f, &f.a, &inputs), Err(Groth16Error::PublicInputNotInField));
    }

    #[test]
    fn wrong_input_count_rejected() {
        let Some(f) = load() else { return };
        assert_eq!(run(&f, &f.a, &f.inputs[..3]), Err(Groth16Error::PublicInputCountMismatch));
    }

    #[test]
    fn negated_a_is_rejected() {
        // Passing -A (what groth16-solana expects) must fail here because we negate internally.
        let Some(f) = load() else { return };
        let neg = negate_g1(&f.a).unwrap();
        assert_eq!(run(&f, &neg, &f.inputs), Err(Groth16Error::ProofInvalid));
    }

    #[test]
    fn negation_is_an_involution() {
        let Some(f) = load() else { return };
        assert_eq!(negate_g1(&negate_g1(&f.a).unwrap()).unwrap(), f.a);
    }

    #[test]
    fn off_curve_point_is_rejected() {
        let Some(f) = load() else { return };
        let mut a = f.a;
        a[63] ^= 1; // perturb y: no longer on the curve
        assert_eq!(run(&f, &a, &f.inputs), Err(Groth16Error::SyscallFailed));
    }
}
