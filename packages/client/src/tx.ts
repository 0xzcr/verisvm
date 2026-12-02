/**
 * Minimal, dependency-light transaction sending for both Node and the browser.
 *
 * Confirmation polls `getSignatureStatuses` over HTTP, so no WebSocket endpoint is needed
 * (works unchanged behind the Vite dev proxy and in scripts).
 */
import {
  appendTransactionMessageInstructions,
  createTransactionMessage,
  getBase64EncodedWireTransaction,
  getSignatureFromTransaction,
  isSolanaError,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
  type Instruction,
  type Rpc,
  type Signature,
  type SolanaRpcApi,
  type TransactionSigner,
} from '@solana/kit';
import { getSetComputeUnitLimitInstruction } from '@solana-program/compute-budget';

export type ZkRpc = Rpc<SolanaRpcApi>;

export class TransactionError extends Error {
  constructor(
    message: string,
    readonly signature: string | undefined,
    readonly logs: string[],
    override readonly cause?: unknown,
  ) {
    super(message);
    this.name = 'TransactionError';
  }
}

export interface SentTransaction {
  signature: Signature;
  slot: bigint;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function extractLogs(e: unknown): string[] {
  const seen = new Set<unknown>();
  let cur: unknown = e;
  while (cur && typeof cur === 'object' && !seen.has(cur)) {
    seen.add(cur);
    const ctx = (cur as { context?: { logs?: string[] } }).context;
    if (ctx?.logs?.length) return ctx.logs;
    const logs = (cur as { logs?: string[] }).logs;
    if (logs?.length) return logs;
    cur = (cur as { cause?: unknown }).cause;
  }
  return [];
}

/** Anchor puts "Error Message: ..." in the logs; surface it as the error text. */
function describe(e: unknown, logs: string[]): string {
  const anchor = logs.find((l) => l.includes('Error Message:'));
  if (anchor) return anchor.slice(anchor.indexOf('Error Message:') + 15).trim();
  if (isSolanaError(e)) return e.message;
  return e instanceof Error ? e.message : String(e);
}

export async function sendAndConfirm(
  rpc: ZkRpc,
  feePayer: TransactionSigner,
  instructions: Instruction[],
  opts: { computeUnits?: number; timeoutMs?: number } = {},
): Promise<SentTransaction> {
  const { value: blockhash } = await rpc.getLatestBlockhash({ commitment: 'confirmed' }).send();
  const ixs = opts.computeUnits
    ? [getSetComputeUnitLimitInstruction({ units: opts.computeUnits }), ...instructions]
    : instructions;
  const message = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayerSigner(feePayer, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(blockhash, m),
    (m) => appendTransactionMessageInstructions(ixs, m),
  );
  const signed = await signTransactionMessageWithSigners(message);
  const signature = getSignatureFromTransaction(signed);

  try {
    await rpc
      .sendTransaction(getBase64EncodedWireTransaction(signed), { encoding: 'base64', preflightCommitment: 'confirmed' })
      .send();
  } catch (e) {
    const logs = extractLogs(e);
    throw new TransactionError(describe(e, logs), signature, logs, e);
  }

  const deadline = Date.now() + (opts.timeoutMs ?? 60_000);
  while (Date.now() < deadline) {
    const { value } = await rpc.getSignatureStatuses([signature]).send();
    const status = value[0];
    if (status?.err) {
      const logs = await fetchLogs(rpc, signature);
      throw new TransactionError(describe(status.err, logs), signature, logs);
    }
    if (status && (status.confirmationStatus === 'confirmed' || status.confirmationStatus === 'finalized')) {
      return { signature, slot: status.slot };
    }
    await sleep(350);
  }
  throw new TransactionError('transaction confirmation timed out', signature, []);
}

export interface TransactionDetails {
  signature: string;
  slot: bigint;
  blockTime: bigint | null;
  computeUnits: number | null;
  fee: bigint | null;
  ok: boolean;
  logs: string[];
}

export async function fetchTransaction(rpc: ZkRpc, signature: string): Promise<TransactionDetails | null> {
  for (let attempt = 0; attempt < 10; attempt++) {
    const tx = await rpc
      .getTransaction(signature as Signature, { commitment: 'confirmed', maxSupportedTransactionVersion: 0, encoding: 'json' })
      .send();
    if (tx) {
      return {
        signature,
        slot: tx.slot,
        blockTime: tx.blockTime as bigint | null,
        computeUnits: tx.meta?.computeUnitsConsumed != null ? Number(tx.meta.computeUnitsConsumed) : null,
        fee: tx.meta?.fee ?? null,
        ok: !tx.meta?.err,
        logs: [...(tx.meta?.logMessages ?? [])],
      };
    }
    await sleep(300);
  }
  return null;
}

async function fetchLogs(rpc: ZkRpc, signature: string): Promise<string[]> {
  try {
    return (await fetchTransaction(rpc, signature))?.logs ?? [];
  } catch {
    return [];
  }
}

export function explorerTxUrl(signature: string, rpcUrl = 'http://localhost:8899'): string {
  return `https://explorer.solana.com/tx/${signature}?cluster=custom&customUrl=${encodeURIComponent(rpcUrl)}`;
}

export function explorerAddressUrl(address: string, rpcUrl = 'http://localhost:8899'): string {
  return `https://explorer.solana.com/address/${address}?cluster=custom&customUrl=${encodeURIComponent(rpcUrl)}`;
}
