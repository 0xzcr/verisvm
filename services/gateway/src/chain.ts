import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  address,
  createSolanaRpc,
  lamports,
  type Address,
  type KeyPairSigner,
  type Signature,
} from '@solana/kit';
import {
  encodeProof,
  encodePublicSignals,
  encodeVerifyingKey,
  toHex,
  verifyingKeyHash,
  type SnarkjsProof,
  type SnarkjsVerifyingKey,
} from '@zkinfer/core';
import {
  fetchTransaction,
  findCircuitPda,
  findModelPda,
  findProviderPda,
  getCircuit,
  getCircuitRegisterInstructionAsync,
  getModel,
  getModelRegisterInstructionAsync,
  getModelSetActiveInstruction,
  getProvider,
  getProviderRegisterInstructionAsync,
  getProviderSubmitProofInstructionAsync,
  getRequest,
  sendAndConfirm,
  type ModelView,
  type ProviderView,
  type RequestView,
  type ZkRpc,
} from '@zkinfer/client';
import type { Config } from './config.js';
import type { EventHub } from './events.js';
import { loadOrCreateSigner } from './keys.js';
import type { LoadedModel } from './models.js';

const SOL = 1_000_000_000n;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const sol = (l: bigint) => (Number(l) / 1e9).toLocaleString('en-US', { maximumFractionDigits: 4 });

export interface SubmitResult {
  signature: Signature;
  slot: bigint;
  computeUnits: number | null;
  logs: string[];
}

/**
 * Everything the provider does on Solana. Reads go straight to the RPC; writes are signed
 * by the provider authority keypair.
 */
export class ProviderChain {
  readonly rpc: ZkRpc;
  readonly circuitName: string;
  readonly vk: SnarkjsVerifyingKey;
  readonly vkBytes: Uint8Array;
  readonly vkHash: Uint8Array;
  providerPda!: Address;
  circuitPda!: Address;

  private constructor(
    readonly config: Config,
    readonly signer: KeyPairSigner,
    private readonly events: EventHub,
  ) {
    this.rpc = createSolanaRpc(config.rpcUrl);
    this.vk = JSON.parse(readFileSync(join(config.circuitDir, 'verification_key.json'), 'utf8'));
    this.circuitName = JSON.parse(readFileSync(join(config.circuitDir, 'circuit.json'), 'utf8')).name.slice(0, 32);
    const enc = encodeVerifyingKey(this.vk);
    this.vkBytes = new Uint8Array([...enc.alpha, ...enc.beta, ...enc.gamma, ...enc.delta, ...enc.ic.flatMap((p) => [...p])]);
    this.vkHash = verifyingKeyHash(enc);
  }

  static async connect(config: Config, events: EventHub): Promise<ProviderChain> {
    const signer = await loadOrCreateSigner(config.keypairPath);
    const chain = new ProviderChain(config, signer, events);
    [chain.providerPda] = await findProviderPda({ authority: signer.address });
    [chain.circuitPda] = await findCircuitPda({ vkHash: chain.vkHash });
    return chain;
  }

  get authority(): Address {
    return this.signer.address;
  }

  async waitForRpc(timeoutMs = 90_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    let announced = false;
    for (;;) {
      try {
        await this.rpc.getLatestBlockhash().send();
        return;
      } catch {
        if (Date.now() > deadline) throw new Error(`Solana RPC ${this.config.rpcUrl} is not reachable`);
        if (!announced) {
          this.events.emit('chain.waiting', 'info', `Waiting for Solana RPC at ${this.config.rpcUrl}…`);
          announced = true;
        }
        await sleep(1000);
      }
    }
  }

  async balance(): Promise<bigint> {
    const { value } = await this.rpc.getBalance(this.authority, { commitment: 'confirmed' }).send();
    return value;
  }

  /** Localnet convenience: keep the provider wallet funded for fees, bond and rent. */
  async ensureFunds(): Promise<void> {
    if ((await this.balance()) >= BigInt(this.config.minProviderSol) * SOL) return;
    const sig = await this.rpc.requestAirdrop(this.authority, lamports(50n * SOL), { commitment: 'confirmed' }).send();
    for (let i = 0; i < 60; i++) {
      const { value } = await this.rpc.getSignatureStatuses([sig]).send();
      if (value[0]?.confirmationStatus === 'confirmed' || value[0]?.confirmationStatus === 'finalized') break;
      await sleep(500);
    }
    this.events.emit('chain.airdrop', 'info', `Airdropped 50 SOL to provider wallet ${this.authority}`);
  }

  async getProvider(): Promise<ProviderView | null> {
    return getProvider(this.rpc, this.providerPda);
  }

  async ensureProvider(): Promise<void> {
    if (await this.getProvider()) return;
    const ix = await getProviderRegisterInstructionAsync({
      authority: this.signer,
      name: this.config.providerName,
      endpoint: this.config.providerEndpoint,
      bondLamports: this.config.bondLamports,
    });
    const tx = await sendAndConfirm(this.rpc, this.signer, [ix]);
    this.events.emit(
      'chain.provider_registered',
      'success',
      `Provider "${this.config.providerName}" registered on-chain with a ${sol(this.config.bondLamports)} SOL bond`,
      { data: { signature: tx.signature, provider: this.providerPda } },
    );
  }

  async ensureCircuit(): Promise<void> {
    if (await getCircuit(this.rpc, this.circuitPda)) return;
    const ix = await getCircuitRegisterInstructionAsync({
      authority: this.signer,
      vkHash: this.vkHash,
      name: this.circuitName,
      vkBytes: this.vkBytes,
    });
    const tx = await sendAndConfirm(this.rpc, this.signer, [ix]);
    this.events.emit(
      'chain.circuit_registered',
      'success',
      `Verifying key for ${this.circuitName} published on-chain (sha256 ${toHex(this.vkHash).slice(0, 12)}…)`,
      { data: { signature: tx.signature, circuit: this.circuitPda } },
    );
  }

  async modelPda(model: LoadedModel): Promise<Address> {
    const [pda] = await findModelPda({ provider: this.providerPda, modelId: model.modelIdBytes });
    return pda;
  }

  async getModel(model: LoadedModel): Promise<ModelView | null> {
    return getModel(this.rpc, await this.modelPda(model));
  }

  async registerModel(model: LoadedModel): Promise<{ signature: string; address: Address; existed: boolean }> {
    const pda = await this.modelPda(model);
    if (await getModel(this.rpc, pda)) return { signature: '', address: pda, existed: true };
    const ix = await getModelRegisterInstructionAsync({
      authority: this.signer,
      circuit: this.circuitPda,
      modelId: model.modelIdBytes,
      name: model.file.name,
      version: model.file.version,
      commitment: model.commitmentBytes,
      metadataHash: model.cardHash,
      priceLamports: model.priceLamports,
    });
    const tx = await sendAndConfirm(this.rpc, this.signer, [ix]);
    this.events.emit(
      'chain.model_registered',
      'success',
      `${model.file.name} v${model.file.version} registered: commitment ${model.commitmentHex.slice(0, 14)}… @ ${sol(model.priceLamports)} SOL`,
      { data: { signature: tx.signature, model: pda, modelId: model.id } },
    );
    return { signature: tx.signature, address: pda, existed: false };
  }

  async setModelActive(model: LoadedModel, active: boolean): Promise<string> {
    const ix = getModelSetActiveInstruction({ authority: this.signer, model: await this.modelPda(model), active });
    const tx = await sendAndConfirm(this.rpc, this.signer, [ix]);
    return tx.signature;
  }

  async getRequest(addr: string): Promise<RequestView | null> {
    return getRequest(this.rpc, address(addr));
  }

  async submitProof(args: {
    request: Address;
    model: Address;
    user: Address;
    proof: SnarkjsProof;
    publicSignals: string[];
  }): Promise<SubmitResult> {
    const enc = encodeProof(args.proof);
    const ix = await getProviderSubmitProofInstructionAsync({
      authority: this.signer,
      model: args.model,
      circuit: this.circuitPda,
      request: args.request,
      user: args.user,
      proofA: enc.a,
      proofB: enc.b,
      proofC: enc.c,
      publicInputs: encodePublicSignals(args.publicSignals),
    });
    const tx = await sendAndConfirm(this.rpc, this.signer, [ix], { computeUnits: this.config.submitComputeUnits });
    const details = await fetchTransaction(this.rpc, tx.signature);
    return { signature: tx.signature, slot: tx.slot, computeUnits: details?.computeUnits ?? null, logs: details?.logs ?? [] };
  }
}
