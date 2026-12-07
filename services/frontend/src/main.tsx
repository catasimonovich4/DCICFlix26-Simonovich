import '@fontsource/inter/latin-400.css';
import '@fontsource/inter/latin-500.css';
import '@fontsource/inter/latin-600.css';
import '@fontsource/inter/latin-700.css';
import '@fontsource/russo-one/latin-400.css';
// Before the components: each page imports its own stylesheet, which must win over the base.
import './styles/base.css';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, Route, Routes } from 'react-router';
import { Layout, NotFound } from './App';
import { AuditPage } from './audit/AuditPage';
import { CurrentUserProvider } from './current-user';
import { AppErrorBoundary } from './ErrorBoundary';
import { ExplorePage } from './ExplorePage';
import { LanguageProvider } from './language';
import { MoviePage } from './MoviePage';
import { Splash } from './startup';
import { SystemStatusProvider } from './system-status';
import { WelcomePage } from './WelcomePage';

// Nginx serves index.html for every non-asset path, so these routes work on reload too.
createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <SystemStatusProvider>
      <CurrentUserProvider>
        <LanguageProvider>
          <BrowserRouter>
            <Splash />
            <AppErrorBoundary>
              <Routes>
                <Route index element={<WelcomePage />} />
                {/* Reachable only by URL: no navigation link points here. */}
                <Route path="/audit" element={<AuditPage />} />
                <Route element={<Layout />}>
                  <Route path="/explorar" element={<ExplorePage />} />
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
