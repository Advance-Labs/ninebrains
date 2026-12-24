import { createRoot } from 'react-dom/client';
import { App, type AppDeps } from './app';
import { pinServiceWorker } from './lib/service-worker';
import { takePairingCode } from './pairing/pairing';
import './styles';

const deps: AppDeps = {
  // First, so the code is gone from the URL before anything else runs.
  code: takePairingCode(window.location, window.history),
  // N-02's `websocketTransport` is not merged yet: until it is, the app shows the offline banner.
  openHost: () => Promise.reject(new Error('no transport')),
  // The contract has no procedure that returns the host's VAPID key yet.
  applicationServerKey: async () => null,
};

const dark = window.matchMedia('(prefers-color-scheme: dark)');
const applyTheme = () => {
  document.documentElement.classList.toggle('emdark', dark.matches);
  document.documentElement.classList.toggle('emlight', !dark.matches);
};
applyTheme();
dark.addEventListener('change', applyTheme);

// Vite writes the built worker's name here; the dev server has none.
const worker = document.querySelector<HTMLMetaElement>('meta[name="nb-sw"]')?.content;
if (worker?.startsWith('/') && 'serviceWorker' in navigator) {
  void pinServiceWorker(navigator.serviceWorker, worker);
}

createRoot(document.getElementById('root')!).render(<App deps={deps} />);
