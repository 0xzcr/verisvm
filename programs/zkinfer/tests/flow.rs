//! End-to-end program tests on the compiled SBF binary (LiteSVM), using the real proof
//! fixture produced by `npm run circuits`. Run with `cargo test -p zkinfer` after `anchor build`.
//!
//! Covers the honest path and every attack the protocol must reject:
//!   verified + payout | model substitution | forged label | replayed proof | expiry | close

use {
    anchor_lang::{
        prelude::Pubkey,
        solana_program::{instruction::{AccountMeta, Instruction}, system_program},
        AccountDeserialize, InstructionData, ToAccountMetas,
    },
    litesvm::LiteSVM,
    solana_keypair::Keypair,
    solana_message::{Message, VersionedMessage},
    solana_signer::Signer,
    solana_transaction::versioned::VersionedTransaction,
    zkinfer::{
        state::{InferenceRequest, Model, Provider, RejectReason, RequestStatus},
        CIRCUIT_SEED, MODEL_SEED, PROVIDER_SEED, REQUEST_SEED,
    },
};

const SOL: u64 = 1_000_000_000;
const PRICE: u64 = SOL / 50; // 0.02 SOL
const BOND: u64 = SOL;

struct Fixture {
    a: [u8; 64],
    b: [u8; 128],
    c: [u8; 64],
    inputs: Vec<[u8; 32]>,
    vk_bytes: Vec<u8>,
}

fn unhex(s: &str) -> Vec<u8> {
    (0..s.len()).step_by(2).map(|i| u8::from_str_radix(&s[i..i + 2], 16).unwrap()).collect()
}

fn arr<const N: usize>(v: &serde_json::Value) -> [u8; N] {
    unhex(v.as_str().unwrap()).try_into().unwrap()
}

fn fixture() -> Option<Fixture> {
    let path = concat!(env!("CARGO_MANIFEST_DIR"), "/../../artifacts/circuit/fixture.json");
    let raw = std::fs::read_to_string(path).ok()?;
    let j: serde_json::Value = serde_json::from_str(&raw).unwrap();
    let (e, vk) = (&j["encoded"], &j["verifyingKey"]);
    let mut vk_bytes = Vec::new();
    for k in ["alpha", "beta", "gamma", "delta"] {
        vk_bytes.extend(unhex(vk[k].as_str().unwrap()));
    }
    for p in vk["ic"].as_array().unwrap() {
        vk_bytes.extend(unhex(p.as_str().unwrap()));
    }
    Some(Fixture {
        a: arr(&e["proofA"]),
        b: arr(&e["proofB"]),
        c: arr(&e["proofC"]),
        inputs: e["publicInputs"].as_array().unwrap().iter().map(arr::<32>).collect(),
        vk_bytes,
    })
}

fn program_so() -> Option<Vec<u8>> {
    std::fs::read(concat!(env!("CARGO_MANIFEST_DIR"), "/../../target/deploy/zkinfer.so")).ok()
}

/// SetComputeUnitLimit(units) without pulling in the compute-budget crate.
fn cu_limit(units: u32) -> Instruction {
    let mut data = vec![2u8];
    data.extend_from_slice(&units.to_le_bytes());
    Instruction::new_with_bytes("ComputeBudget111111111111111111111111111111".parse().unwrap(), &data, vec![])
}

struct Env {
    svm: LiteSVM,
    authority: Keypair,
    user: Keypair,
    provider: Pubkey,
    circuit: Pubkey,
    f: Fixture,
}

impl Env {
    fn send(&mut self, ixs: &[Instruction], signer: &Keypair) -> Result<u64, String> {
        let blockhash = self.svm.latest_blockhash();
        let msg = Message::new_with_blockhash(ixs, Some(&signer.pubkey()), &blockhash);
        let tx = VersionedTransaction::try_new(VersionedMessage::Legacy(msg), &[signer]).unwrap();
        let res = self.svm.send_transaction(tx).map(|m| m.compute_units_consumed).map_err(|e| format!("{:?}", e.err));
        self.svm.expire_blockhash();
        res
    }

    fn account<T: AccountDeserialize>(&self, key: &Pubkey) -> T {
        let acc = self.svm.get_account(key).expect("account exists");
        T::try_deserialize(&mut acc.data.as_slice()).unwrap()
    }

    fn register_model(&mut self, id: &str, commitment: [u8; 32]) -> Pubkey {
        let mut model_id = [0u8; 32];
        model_id[..id.len()].copy_from_slice(id.as_bytes());
        let model = Pubkey::find_program_address(&[MODEL_SEED, self.provider.as_ref(), &model_id], &zkinfer::id()).0;
        let ix = Instruction::new_with_bytes(
            zkinfer::id(),
            &zkinfer::instruction::ModelRegister {
                model_id,
                name: id.to_string(),
                version: "1.0.0".into(),
                commitment,
                metadata_hash: [7u8; 32],
                price_lamports: PRICE,
            }
            .data(),
            zkinfer::accounts::ModelRegister {
                authority: self.authority.pubkey(),
                provider: self.provider,
                circuit: self.circuit,
                model,
                system_program: system_program::ID,
            }
            .to_account_metas(None),
        );
        let authority = self.authority.insecure_clone();
        self.send(&[ix], &authority).expect("model_register");
        model
    }

    fn create_request(&mut self, model: Pubkey, tag: u8, input_commitment: [u8; 32], timeout: u64) -> Result<Pubkey, String> {
        let request_id = [tag; 16];
        let request =
            Pubkey::find_program_address(&[REQUEST_SEED, self.user.pubkey().as_ref(), &request_id], &zkinfer::id()).0;
        let ix = Instruction::new_with_bytes(
            zkinfer::id(),
            &zkinfer::instruction::UserCreateRequest { request_id, input_commitment, timeout_slots: timeout }.data(),
            zkinfer::accounts::UserCreateRequest {
                user: self.user.pubkey(),
                model,
                request,
                system_program: system_program::ID,
            }
            .to_account_metas(None),
        );
        let user = self.user.insecure_clone();
        self.send(&[ix], &user).map(|_| request)
    }

    fn submit(&mut self, model: Pubkey, request: Pubkey, a: [u8; 64], inputs: Vec<[u8; 32]>) -> Result<u64, String> {
        let ix = Instruction::new_with_bytes(
            zkinfer::id(),
            &zkinfer::instruction::ProviderSubmitProof { proof_a: a, proof_b: self.f.b, proof_c: self.f.c, public_inputs: inputs }
                .data(),
            zkinfer::accounts::ProviderSubmitProof {
                authority: self.authority.pubkey(),
                provider: self.provider,
                model,
                circuit: self.circuit,
                request,
                user: self.user.pubkey(),
            }
            .to_account_metas(None),
        );
        let authority = self.authority.insecure_clone();
        self.send(&[cu_limit(400_000), ix], &authority)
    }
}

fn setup() -> Option<Env> {
    let (Some(so), Some(f)) = (program_so(), fixture()) else {
        eprintln!("skipping: run `anchor build` and `npm run circuits` first");
        return None;
    };
    let mut svm = LiteSVM::new();
    svm.add_program(zkinfer::id(), &so).unwrap();
    let authority = Keypair::new();
    let user = Keypair::new();
    svm.airdrop(&authority.pubkey(), 10 * SOL).unwrap();
    svm.airdrop(&user.pubkey(), 10 * SOL).unwrap();

    let provider = Pubkey::find_program_address(&[PROVIDER_SEED, authority.pubkey().as_ref()], &zkinfer::id()).0;
    let vk_hash = solana_sha256_hasher::hashv(&[&f.vk_bytes]).to_bytes();
    let circuit = Pubkey::find_program_address(&[CIRCUIT_SEED, &vk_hash], &zkinfer::id()).0;
    let mut env = Env { svm, authority, user, provider, circuit, f };

    let ix = Instruction::new_with_bytes(
        zkinfer::id(),
        &zkinfer::instruction::ProviderRegister { name: "Test Provider".into(), endpoint: "http://localhost".into(), bond_lamports: BOND }
            .data(),
        zkinfer::accounts::ProviderRegister { authority: env.authority.pubkey(), provider, system_program: system_program::ID }
            .to_account_metas(None),
    );
    let authority = env.authority.insecure_clone();
    env.send(&[ix], &authority).expect("provider_register");

    let ix = Instruction::new_with_bytes(
        zkinfer::id(),
        &zkinfer::instruction::CircuitRegister { vk_hash, name: "mlp-64x32x10".into(), vk_bytes: env.f.vk_bytes.clone() }.data(),
        zkinfer::accounts::CircuitRegister { authority: env.authority.pubkey(), circuit, system_program: system_program::ID }
            .to_account_metas(None),
    );
    env.send(&[ix], &authority).expect("circuit_register");
    Some(env)
}

#[test]
fn honest_proof_is_verified_and_paid() {
    let Some(mut env) = setup() else { return };
    let model = env.register_model("digits-pro", env.f.inputs[0]);
    let request = env.create_request(model, 1, env.f.inputs[1], 100).unwrap();
    let before = env.svm.get_balance(&env.authority.pubkey()).unwrap();

    let cu = env.submit(model, request, env.f.a, env.f.inputs.clone()).expect("submit_proof");
    println!("provider_submit_proof (verified) consumed {cu} CU");

    let r: InferenceRequest = env.account(&request);
    assert_eq!(r.status, RequestStatus::Verified);
    assert_eq!(r.output_commitment, env.f.inputs[2]);
    assert_eq!(r.output_label, u64::from(env.f.inputs[3][31]));
    let after = env.svm.get_balance(&env.authority.pubkey()).unwrap();
    assert_eq!(after + 5_000, before + PRICE, "provider receives the escrow (minus the tx fee)");
    let p: Provider = env.account(&env.provider);
    assert_eq!((p.verified_count, p.total_earned_lamports), (1, PRICE));

    // A settled request can't be settled twice.
    assert!(env.submit(model, request, env.f.a, env.f.inputs.clone()).is_err());
}

#[test]
fn substituted_model_is_rejected_refunded_and_slashed() {
    let Some(mut env) = setup() else { return };
    // The user pays for a model whose registered commitment differs from the proof's.
    let mut other = env.f.inputs[0];
    other[31] ^= 1;
    let premium = env.register_model("digits-premium", other);
    let request = env.create_request(premium, 2, env.f.inputs[1], 100).unwrap();
    let user_before = env.svm.get_balance(&env.user.pubkey()).unwrap();

    env.submit(premium, request, env.f.a, env.f.inputs.clone()).expect("tx succeeds, verdict is recorded");

    let r: InferenceRequest = env.account(&request);
    assert_eq!(r.status, RequestStatus::Rejected);
    assert_eq!(r.reject_reason, RejectReason::ModelCommitmentMismatch);
    assert_eq!(r.slashed_lamports, 2 * PRICE);
    let user_after = env.svm.get_balance(&env.user.pubkey()).unwrap();
    assert_eq!(user_after, user_before + PRICE + 2 * PRICE, "refund + 2x slash");
    let p: Provider = env.account(&env.provider);
    assert_eq!((p.rejected_count, p.bond_lamports), (1, BOND - 2 * PRICE));
}

#[test]
fn tampered_label_fails_the_pairing_check() {
    let Some(mut env) = setup() else { return };
    let model = env.register_model("digits-pro", env.f.inputs[0]);
    let request = env.create_request(model, 3, env.f.inputs[1], 100).unwrap();
    let mut inputs = env.f.inputs.clone();
    inputs[3][31] = (inputs[3][31] + 1) % 10;
    let cu = env.submit(model, request, env.f.a, inputs).unwrap();
    println!("provider_submit_proof (invalid proof) consumed {cu} CU");
    let r: InferenceRequest = env.account(&request);
    assert_eq!((r.status, r.reject_reason), (RequestStatus::Rejected, RejectReason::InvalidProof));
}

#[test]
fn replayed_proof_fails_the_input_binding() {
    let Some(mut env) = setup() else { return };
    let model = env.register_model("digits-pro", env.f.inputs[0]);
    // The user escrowed a different input (different nonce) than the one the proof covers.
    let mut input = env.f.inputs[1];
    input[31] ^= 1;
    let request = env.create_request(model, 4, input, 100).unwrap();
    env.submit(model, request, env.f.a, env.f.inputs.clone()).unwrap();
    let r: InferenceRequest = env.account(&request);
    assert_eq!((r.status, r.reject_reason), (RequestStatus::Rejected, RejectReason::InputCommitmentMismatch));
}

#[test]
fn expired_request_is_refunded_and_closable() {
    let Some(mut env) = setup() else { return };
    let model = env.register_model("digits-pro", env.f.inputs[0]);
    let request = env.create_request(model, 5, env.f.inputs[1], 10).unwrap();

    let slot = env.svm.get_sysvar::<anchor_lang::prelude::Clock>().slot;
    env.svm.warp_to_slot(slot + 50);
    let err = env.submit(model, request, env.f.a, env.f.inputs.clone()).unwrap_err();
    assert!(err.contains("Custom"), "late proofs are refused: {err}");

    let user_before = env.svm.get_balance(&env.user.pubkey()).unwrap();
    let ix = Instruction::new_with_bytes(
        zkinfer::id(),
        &zkinfer::instruction::PublicRefundExpired {}.data(),
        zkinfer::accounts::PublicRefundExpired { caller: env.authority.pubkey(), request, user: env.user.pubkey() }
            .to_account_metas(None),
    );
    let authority = env.authority.insecure_clone();
    env.send(&[ix], &authority).expect("anyone can crank a refund");
    let r: InferenceRequest = env.account(&request);
    assert_eq!(r.status, RequestStatus::Expired);
    assert_eq!(env.svm.get_balance(&env.user.pubkey()).unwrap(), user_before + PRICE);

    let ix = Instruction::new_with_bytes(
        zkinfer::id(),
        &zkinfer::instruction::UserCloseRequest {}.data(),
        zkinfer::accounts::UserCloseRequest { user: env.user.pubkey(), request }.to_account_metas(None),
    );
    let user = env.user.insecure_clone();
    env.send(&[ix], &user).expect("close settled request");
    assert!(env.svm.get_account(&request).map(|a| a.data.is_empty()).unwrap_or(true));
}

#[test]
fn circuit_registration_rejects_a_wrong_hash() {
    let Some(mut env) = setup() else { return };
    let bogus_hash = [9u8; 32];
    let circuit = Pubkey::find_program_address(&[CIRCUIT_SEED, &bogus_hash], &zkinfer::id()).0;
    let ix = Instruction::new_with_bytes(
        zkinfer::id(),
        &zkinfer::instruction::CircuitRegister { vk_hash: bogus_hash, name: "evil".into(), vk_bytes: env.f.vk_bytes.clone() }.data(),
        zkinfer::accounts::CircuitRegister { authority: env.authority.pubkey(), circuit, system_program: system_program::ID }
            .to_account_metas(None),
    );
    let authority = env.authority.insecure_clone();
    assert!(env.send(&[ix], &authority).is_err());
}

#[test]
fn only_the_provider_can_settle() {
    let Some(mut env) = setup() else { return };
    let model = env.register_model("digits-pro", env.f.inputs[0]);
    let request = env.create_request(model, 6, env.f.inputs[1], 100).unwrap();
    // An outsider tries to settle (and could otherwise grief the provider with bad proofs).
    let outsider = Keypair::new();
    env.svm.airdrop(&outsider.pubkey(), SOL).unwrap();
    let mut metas = zkinfer::accounts::ProviderSubmitProof {
        authority: outsider.pubkey(),
        provider: env.provider,
        model,
        circuit: env.circuit,
        request,
        user: env.user.pubkey(),
    }
    .to_account_metas(None);
    metas[0] = AccountMeta::new(outsider.pubkey(), true);
    let ix = Instruction::new_with_bytes(
        zkinfer::id(),
        &zkinfer::instruction::ProviderSubmitProof { proof_a: [0; 64], proof_b: [0; 128], proof_c: [0; 64], public_inputs: vec![] }.data(),
        metas,
    );
    assert!(env.send(&[cu_limit(400_000), ix], &outsider).is_err());
    let m: Model = env.account(&model);
    assert!(m.active);
}
