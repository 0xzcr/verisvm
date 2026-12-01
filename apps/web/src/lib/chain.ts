import { createKeyPairSignerFromPrivateKeyBytes, createSolanaRpc, type KeyPairSigner } from '@solana/kit';
import { fromHex, toHex } from '@zkinfer/core';

/** Same-origin proxy to the Solana RPC node (see vite.config.ts). */
export const rpc = createSolanaRpc(`${window.location.origin}/rpc`);

/** RPC URL used in Solana Explorer links (the explorer runs in your browser, so localhost works). */
export const EXPLORER_RPC = 'http://localhost:8899';

const WALLET_KEY = 'zkinfer.burner-wallet.v1';

/**
 * The customer's wallet for this demo: a localnet-only burner key kept in localStorage.
 * (A production client would use a Wallet Standard wallet; nothing here touches mainnet.)
 */
export async function loadBurnerWallet(): Promise<KeyPairSigner> {
  let seed: Uint8Array | null = null;
  try {
    const stored = localStorage.getItem(WALLET_KEY);
    if (stored) seed = fromHex(stored);
  } catch {
    /* storage unavailable: fall back to an ephemeral key */
  }
  if (!seed || seed.length !== 32) {
    seed = crypto.getRandomValues(new Uint8Array(32));
    try {
      localStorage.setItem(WALLET_KEY, toHex(seed));
    } catch {
      /* ephemeral */
    }
  }
  return createKeyPairSignerFromPrivateKeyBytes(seed);
}

export function resetBurnerWallet(): void {
  try {
    localStorage.removeItem(WALLET_KEY);
  } catch {
    /* ignore */
  }
}
