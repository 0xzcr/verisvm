/**
 * Generate the typed @solana/kit client for the zkInfer program from its Anchor IDL.
 *
 *   target/idl/zkinfer.json  (anchor build)  ->  packages/client/src/generated  (Codama)
 *
 * The generated code is checked in, so consumers never need Rust or Anchor installed.
 */
import { copyFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { rootNodeFromAnchor } from '@codama/nodes-from-anchor';
import { renderVisitor } from '@codama/renderers-js';
import { createFromRoot } from 'codama';

const root = resolve(import.meta.dirname, '..');
const idlPath = join(root, 'target', 'idl', 'zkinfer.json');
const idl = JSON.parse(readFileSync(idlPath, 'utf8'));

// Keep a copy of the IDL next to the client: it is a product artifact (explorers, indexers, other SDKs).
mkdirSync(join(root, 'packages', 'client', 'idl'), { recursive: true });
copyFileSync(idlPath, join(root, 'packages', 'client', 'idl', 'zkinfer.json'));

const codama = createFromRoot(rootNodeFromAnchor(idl));
await codama.accept(
  renderVisitor(join(root, 'packages', 'client'), {
    deleteFolderBeforeRendering: true,
    formatCode: true,
    syncPackageJson: true,
  }),
);
console.log('generated packages/client/src/generated from target/idl/zkinfer.json');
