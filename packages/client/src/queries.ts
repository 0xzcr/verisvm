/**
 * Read-side helpers: list registry accounts and decode them into display-friendly views.
 * Everything here reads the chain directly — clients never need to trust the provider's API
 * for registry data, verifying keys or verdicts.
 */
import {
  getAddressEncoder,
  getBase64Codec,
  type Address,
  type ReadonlyUint8Array,
} from '@solana/kit';
import {
  REJECT_REASON_NAMES,
  REQUEST_STATUS_NAMES,
  bytes32BEToBigint,
  decodeVerifyingKey,
  fieldToHex,
  modelIdFromBytes,
  toHex,
  type RejectReasonName,
  type RequestStatusName,
  type SnarkjsVerifyingKey,
} from '@zkinfer/core';
import {
  CIRCUIT_DISCRIMINATOR,
  INFERENCE_REQUEST_DISCRIMINATOR,
  MODEL_DISCRIMINATOR,
  PROVIDER_DISCRIMINATOR,
  ZKINFER_PROGRAM_ADDRESS,
  getCircuitDecoder,
  getInferenceRequestDecoder,
  getModelDecoder,
  getProviderDecoder,
  type Circuit,
  type InferenceRequest,
  type Model,
  type Provider,
} from './generated/index.js';
import type { ZkRpc } from './tx.js';

const b64 = getBase64Codec();
const hex = (b: ReadonlyUint8Array) => '0x' + toHex(new Uint8Array(b));

async function listByDiscriminator<T>(
  rpc: ZkRpc,
  discriminator: ReadonlyUint8Array,
  decode: (data: Uint8Array) => T,
  extraFilters: { memcmp: { offset: bigint; bytes: string; encoding: 'base64' } }[] = [],
): Promise<{ address: Address; data: T; lamports: bigint }[]> {
  const res = await rpc
    .getProgramAccounts(ZKINFER_PROGRAM_ADDRESS, {
      encoding: 'base64',
      commitment: 'confirmed',
      filters: [
        { memcmp: { offset: 0n, bytes: b64.decode(discriminator) as never, encoding: 'base64' } },
        ...(extraFilters as never[]),
      ],
    })
    .send();
  const list = Array.isArray(res) ? res : (res as { value: typeof res }).value;
  return (list as unknown as { pubkey: Address; account: { data: [string, string]; lamports: bigint } }[]).map((r) => ({
    address: r.pubkey,
    lamports: r.account.lamports,
    data: decode(new Uint8Array(b64.encode(r.account.data[0]))),
  }));
}

// ----------------------------------------------------------------------------------- views

export interface ProviderView {
  address: Address;
  authority: Address;
  name: string;
  endpoint: string;
  bondLamports: bigint;
  verifiedCount: bigint;
  rejectedCount: bigint;
  totalEarnedLamports: bigint;
  totalSlashedLamports: bigint;
  modelsRegistered: number;
  registeredAt: bigint;
}

export interface CircuitView {
  address: Address;
  vkHash: string;
  name: string;
  numPublicInputs: number;
  authority: Address;
  registeredAt: bigint;
  verifyingKey: SnarkjsVerifyingKey;
}

export interface ModelView {
  address: Address;
  provider: Address;
  authority: Address;
  circuit: Address;
  modelId: string;
  name: string;
  version: string;
  commitment: string;
  metadataHash: string;
  priceLamports: bigint;
  active: boolean;
  registeredAt: bigint;
  registeredSlot: bigint;
}

export interface RequestView {
  address: Address;
  user: Address;
  provider: Address;
  model: Address;
  requestId: string;
  inputCommitment: string;
  outputCommitment: string;
  outputLabel: number | null;
  amountLamports: bigint;
  slashedLamports: bigint;
  createdSlot: bigint;
  expiresSlot: bigint;
  resolvedSlot: bigint;
  status: RequestStatusName;
  rejectReason: RejectReasonName;
}

export function providerView(address: Address, p: Provider): ProviderView {
  return {
    address,
    authority: p.authority,
    name: p.name,
    endpoint: p.endpoint,
    bondLamports: p.bondLamports,
    verifiedCount: p.verifiedCount,
    rejectedCount: p.rejectedCount,
    totalEarnedLamports: p.totalEarnedLamports,
    totalSlashedLamports: p.totalSlashedLamports,
    modelsRegistered: p.modelsRegistered,
    registeredAt: p.registeredAt,
  };
}

export function circuitView(address: Address, c: Circuit): CircuitView {
  return {
    address,
    vkHash: toHex(new Uint8Array(c.vkHash)),
    name: c.name,
    numPublicInputs: c.numPublicInputs,
    authority: c.authority,
    registeredAt: c.registeredAt,
    verifyingKey: decodeVerifyingKey({
      alpha: new Uint8Array(c.vkAlphaG1),
      beta: new Uint8Array(c.vkBetaG2),
      gamma: new Uint8Array(c.vkGammaG2),
      delta: new Uint8Array(c.vkDeltaG2),
      ic: c.vkIc.map((p) => new Uint8Array(p)),
    }),
  };
}

export function modelView(address: Address, m: Model): ModelView {
  return {
    address,
    provider: m.provider,
    authority: m.authority,
    circuit: m.circuit,
    modelId: modelIdFromBytes(new Uint8Array(m.modelId)),
    name: m.name,
    version: m.version,
    commitment: fieldToHex(bytes32BEToBigint(new Uint8Array(m.commitment))),
    metadataHash: toHex(new Uint8Array(m.metadataHash)),
    priceLamports: m.priceLamports,
    active: m.active,
    registeredAt: m.registeredAt,
    registeredSlot: m.registeredSlot,
  };
}

const NO_LABEL = 0xffff_ffff_ffff_ffffn;

export function requestView(address: Address, r: InferenceRequest): RequestView {
  return {
    address,
    user: r.user,
    provider: r.provider,
    model: r.model,
    requestId: toHex(new Uint8Array(r.requestId)),
    inputCommitment: hex(r.inputCommitment),
    outputCommitment: hex(r.outputCommitment),
    outputLabel: r.outputLabel === NO_LABEL ? null : Number(r.outputLabel),
    amountLamports: r.amountLamports,
    slashedLamports: r.slashedLamports,
    createdSlot: r.createdSlot,
    expiresSlot: r.expiresSlot,
    resolvedSlot: r.resolvedSlot,
    status: REQUEST_STATUS_NAMES[r.status],
    rejectReason: REJECT_REASON_NAMES[r.rejectReason],
  };
}

// --------------------------------------------------------------------------------- queries

export async function listProviders(rpc: ZkRpc): Promise<ProviderView[]> {
  const rows = await listByDiscriminator(rpc, PROVIDER_DISCRIMINATOR, (d) => getProviderDecoder().decode(d));
  return rows.map((r) => providerView(r.address, r.data));
}

export async function listCircuits(rpc: ZkRpc): Promise<CircuitView[]> {
  const rows = await listByDiscriminator(rpc, CIRCUIT_DISCRIMINATOR, (d) => getCircuitDecoder().decode(d));
  return rows.map((r) => circuitView(r.address, r.data));
}

export async function listModels(rpc: ZkRpc): Promise<ModelView[]> {
  const rows = await listByDiscriminator(rpc, MODEL_DISCRIMINATOR, (d) => getModelDecoder().decode(d));
  return rows.map((r) => modelView(r.address, r.data)).sort((a, b) => Number(a.registeredSlot - b.registeredSlot));
}

/** Requests, optionally filtered by user (memcmp on the fixed `user` field at offset 8). */
export async function listRequests(rpc: ZkRpc, user?: Address): Promise<RequestView[]> {
  const filters = user
    ? [{ memcmp: { offset: 8n, bytes: b64.decode(addressBytes(user)), encoding: 'base64' as const } }]
    : [];
  const rows = await listByDiscriminator(
    rpc,
    INFERENCE_REQUEST_DISCRIMINATOR,
    (d) => getInferenceRequestDecoder().decode(d),
    filters,
  );
  return rows.map((r) => requestView(r.address, r.data)).sort((a, b) => Number(b.createdSlot - a.createdSlot));
}

export async function fetchAccountData(rpc: ZkRpc, address: Address): Promise<Uint8Array | null> {
  const { value } = await rpc.getAccountInfo(address, { encoding: 'base64', commitment: 'confirmed' }).send();
  if (!value) return null;
  if (value.owner !== ZKINFER_PROGRAM_ADDRESS) throw new Error(`account ${address} is not owned by the zkInfer program`);
  return new Uint8Array(b64.encode(value.data[0]));
}

export async function getRequest(rpc: ZkRpc, address: Address): Promise<RequestView | null> {
  const data = await fetchAccountData(rpc, address);
  return data ? requestView(address, getInferenceRequestDecoder().decode(data)) : null;
}

export async function getModel(rpc: ZkRpc, address: Address): Promise<ModelView | null> {
  const data = await fetchAccountData(rpc, address);
  return data ? modelView(address, getModelDecoder().decode(data)) : null;
}

export async function getProvider(rpc: ZkRpc, address: Address): Promise<ProviderView | null> {
  const data = await fetchAccountData(rpc, address);
  return data ? providerView(address, getProviderDecoder().decode(data)) : null;
}

export async function getCircuit(rpc: ZkRpc, address: Address): Promise<CircuitView | null> {
  const data = await fetchAccountData(rpc, address);
  return data ? circuitView(address, getCircuitDecoder().decode(data)) : null;
}

function addressBytes(a: Address): Uint8Array {
  return new Uint8Array(getAddressEncoder().encode(a));
}
