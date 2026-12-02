import { install as installEd25519 } from '@solana/webcrypto-ed25519-polyfill';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { StoreProvider } from './lib/store';
import './styles.css';

// Kit signs with WebCrypto Ed25519; the polyfill only activates on browsers that lack it.
installEd25519();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <StoreProvider>
      <App />
    </StoreProvider>
  </StrictMode>,
);
