import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  createKeyPairSignerFromBytes,
  createKeyPairSignerFromPrivateKeyBytes,
  getAddressEncoder,
  type KeyPairSigner,
} from '@solana/kit';

/**
 * Load the provider's keypair (Solana CLI JSON format), creating one on first run.
 * LOCALNET DEMO ONLY: production providers should sign with an HSM/KMS-backed signer.
 */
export async function loadOrCreateSigner(path: string): Promise<KeyPairSigner> {
  if (existsSync(path)) {
    const bytes = new Uint8Array(JSON.parse(readFileSync(path, 'utf8')) as number[]);
    return createKeyPairSignerFromBytes(bytes);
  }
  const seed = globalThis.crypto.getRandomValues(new Uint8Array(32));
  const signer = await createKeyPairSignerFromPrivateKeyBytes(seed);
  const publicKey = getAddressEncoder().encode(signer.address);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify([...seed, ...publicKey]), { mode: 0o600 });
  return signer;
}
