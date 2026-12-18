import './ui/styles.css';
import { AntiAstraMosaicApp } from './ui/app';

const root = document.querySelector<HTMLDivElement>('#app');
if (!root) {
  throw new Error('Anti-Astra Mosaic: #app mount point was not found.');
}

// All application state lives in memory for this tab only; nothing is uploaded
// or persisted, and every redaction run uses a fresh CSPRNG stream.
new AntiAstraMosaicApp(root);
