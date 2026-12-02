import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// The browser talks to two independent backends through same-origin proxies:
//   /gw  -> the provider's gateway (untrusted: everything it returns gets verified)
//   /rpc -> a Solana RPC node      (the source of truth for registry, keys and verdicts)
const GATEWAY = process.env.ZKINFER_GATEWAY ?? 'http://127.0.0.1:8787';
const RPC = process.env.ZKINFER_RPC ?? 'http://127.0.0.1:8899';

const proxy = {
  '/gw': { target: GATEWAY, changeOrigin: true, rewrite: (p: string) => p.replace(/^\/gw/, '') },
  '/rpc': { target: RPC, changeOrigin: true, rewrite: (p: string) => p.replace(/^\/rpc/, '') },
};

export default defineConfig(({ mode }) => ({
  plugins: [react()],
  // Codama-generated clients read process.env["NODE_ENV"] to include readable error messages.
  define: { 'process.env': JSON.stringify({ NODE_ENV: mode === 'production' ? 'production' : 'development' }) },
  server: { host: 'localhost', proxy },
  preview: { host: 'localhost', proxy },
  build: { target: 'es2022', chunkSizeWarningLimit: 4096 },
}));
