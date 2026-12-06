import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { AuditPage } from './audit/AuditPage';
import { SystemStatusProvider } from './system-status';
import './styles.css';

// /audit is reachable only by URL (no navigation link); Nginx serves index.html for it.
const isAuditRoute = window.location.pathname.replace(/\/$/, '') === '/audit';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <SystemStatusProvider>{isAuditRoute ? <AuditPage /> : <App />}</SystemStatusProvider>
  </StrictMode>,
);
