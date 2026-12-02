/**
 * User-side actions (run in the browser or in scripts, signed by the user's own key).
 */
import type { Address, TransactionSigner } from '@solana/kit';
import { bigintToBytes32BE, fieldToHex, inputCommitment, randomFieldElement, validateFeatures } from '@zkinfer/core';
import { findRequestPda, getPublicRefundExpiredInstruction, getUserCreateRequestInstructionAsync } from './generated/index.js';
import { sendAndConfirm, type SentTransaction, type ZkRpc } from './tx.js';

export interface EscrowedRequest {
  request: Address;
  requestId: Uint8Array;
  /** Keep secret until you send it to the provider: it blinds the input commitment. */
  nonce: string;
  inputCommitment: string;
  signature: string;
  slot: bigint;
}

/**
 * Step 1 of a verifiable inference: commit to the input and escrow the model's price.
 * Nothing about the input is revealed on-chain (the commitment is blinded by `nonce`).
 */
export async function createEscrowedRequest(args: {
  rpc: ZkRpc;
  user: TransactionSigner;
  model: Address;
  features: number[];
  timeoutSlots?: bigint;
  nonce?: bigint;
}): Promise<EscrowedRequest> {
  validateFeatures(args.features);
  const nonce = args.nonce ?? randomFieldElement();
  const commitment = inputCommitment(args.features, nonce);
  const requestId = globalThis.crypto.getRandomValues(new Uint8Array(16));
  const ix = await getUserCreateRequestInstructionAsync({
    user: args.user,
    model: args.model,
    requestId,
    inputCommitment: bigintToBytes32BE(commitment),
    timeoutSlots: args.timeoutSlots ?? 300n,
  });
  const [request] = await findRequestPda({ user: args.user.address, requestId });
  const tx: SentTransaction = await sendAndConfirm(args.rpc, args.user, [ix]);
  return {
    request,
    requestId,
    nonce: nonce.toString(),
    inputCommitment: fieldToHex(commitment),
    signature: tx.signature,
    slot: tx.slot,
  };
}

/** Reclaim the escrow of a request whose provider never delivered a proof. */
export async function refundExpiredRequest(args: {
  rpc: ZkRpc;
  caller: TransactionSigner;
  request: Address;
  user: Address;
}): Promise<SentTransaction> {
  const ix = getPublicRefundExpiredInstruction({ caller: args.caller, request: args.request, user: args.user });
  return sendAndConfirm(args.rpc, args.caller, [ix]);
}
