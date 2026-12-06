import { Link, Outlet } from 'react-router';
import { Header } from './Header';
import { PhaseBanner } from './PhaseBanner';
import { useSystemStatus } from './system-status';

/** Shell of the public pages: fixed header, phase banner and the routed page. */
export function Layout() {
  const { error } = useSystemStatus();
  return (
    <>
      <Header />
      <PhaseBanner />
      {error && <p className="error error--bar">No se pudo contactar al gateway. Reintentando…</p>}
      <Outlet />
    </>
  );
}

export function NotFound() {
  return (
    <main className="page">
      <h1>Página no encontrada</h1>
      <Link to="/">Volver al inicio</Link>
    </main>
  );
}
