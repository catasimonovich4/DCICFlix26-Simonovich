import { Link, Outlet } from 'react-router';
import { ChatWidget } from './chat/ChatWidget';
import { Footer } from './components';
import { Header } from './Header';
import { StartupProgress } from './startup';
import { useSystemStatus } from './system-status';

export function GatewayError() {
  const { error } = useSystemStatus();
  if (!error) return null;
  return (
    <p className="gateway-error" role="alert">
      No se pudo contactar al gateway. Reintentando…
    </p>
  );
}

/**
 * Shell of the browsing pages: header, cold start progress, the routed page, the credits and the
 * film assistant (not on the welcome page nor /audit, which are outside this layout).
 */
export function Layout() {
  return (
    <>
      <Header />
      <GatewayError />
      <StartupProgress />
      <Outlet />
      <Footer />
      <ChatWidget />
    </>
  );
}

export function NotFound() {
  return (
    <main className="page not-found">
      <p className="not-found__code brand-heading" aria-hidden="true">
        404
      </p>
      <h1 className="brand-heading">Página no encontrada</h1>
      <p className="hint">La dirección no corresponde a ninguna sección de DCIC-Flix26.</p>
      <Link to="/explorar" className="button">
        Ir al catálogo
      </Link>
    </main>
  );
}
