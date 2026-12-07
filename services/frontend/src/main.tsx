import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, Route, Routes } from 'react-router';
import { Layout, NotFound } from './App';
import { AuditPage } from './audit/AuditPage';
import { CurrentUserProvider } from './current-user';
import { AppErrorBoundary } from './ErrorBoundary';
import { HomePage } from './HomePage';
import { LanguageProvider } from './language';
import { MoviePage } from './MoviePage';
import { SystemStatusProvider } from './system-status';
import './styles.css';

// Nginx serves index.html for every non-asset path, so these routes work on reload too.
createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <SystemStatusProvider>
      <CurrentUserProvider>
        <LanguageProvider>
          <BrowserRouter>
            <AppErrorBoundary>
              <Routes>
                {/* Reachable only by URL: no navigation link points here. */}
                <Route path="/audit" element={<AuditPage />} />
                <Route element={<Layout />}>
                  <Route index element={<HomePage />} />
                  <Route path="/movies/:id" element={<MoviePage />} />
                  <Route path="*" element={<NotFound />} />
                </Route>
              </Routes>
            </AppErrorBoundary>
          </BrowserRouter>
        </LanguageProvider>
      </CurrentUserProvider>
    </SystemStatusProvider>
  </StrictMode>,
);
