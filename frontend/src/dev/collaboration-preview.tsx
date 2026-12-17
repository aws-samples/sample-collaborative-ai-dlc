import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { CollaborationPreview } from './CollaborationPreview';
import '@/index.css';

if (!import.meta.env.DEV) throw new Error('The collaboration preview is development-only.');

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <CollaborationPreview />
  </StrictMode>,
);
