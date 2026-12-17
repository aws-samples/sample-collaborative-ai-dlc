import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { LocalCopilotPanel } from './LocalCopilotPanel';
import '@/index.css';

const access = new URLSearchParams(location.hash.slice(1)).get('access');
if (access && /^[a-f0-9]{64}$/.test(access)) {
  localStorage.setItem('aidlc.local.access', access);
  history.replaceState(null, '', `${location.pathname}${location.search}`);
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <LocalCopilotPanel />
  </StrictMode>,
);
