import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { SystemStatusProvider } from './system-status';
import './styles.css';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <SystemStatusProvider>
      <App />
    </SystemStatusProvider>
  </StrictMode>,
);
