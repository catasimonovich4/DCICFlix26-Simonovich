import { useEffect, useState } from 'react';
import { fetchStatus, type SystemStatus } from './api';

const POLL_INTERVAL_MS = 5_000;
const numberFormat = new Intl.NumberFormat('es-AR');

function formatCount(value: number | null): string {
  return value === null ? '—' : numberFormat.format(value);
}

function ServiceBadge({ name, up }: { name: string; up: boolean }) {
  return (
    <li className={up ? 'badge badge--up' : 'badge badge--down'}>
      {name}: {up ? 'conectado' : 'sin conexión'}
    </li>
  );
}

export function App() {
  const [status, setStatus] = useState<SystemStatus | null>(null);
  const [error, setError] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    const load = () =>
      fetchStatus(controller.signal)
        .then((next) => {
          setStatus(next);
          setError(false);
        })
        .catch(() => {
          if (!controller.signal.aborted) setError(true);
        });

    void load();
    const timer = setInterval(() => void load(), POLL_INTERVAL_MS);
    return () => {
      clearInterval(timer);
      controller.abort();
    };
  }, []);

  return (
    <main className="page">
      <h1>DCIC-Flix26</h1>
      {error && <p className="error">No se pudo contactar al gateway. Reintentando…</p>}
      {!status && !error && <p>Consultando el estado del sistema…</p>}
      {status && (
        <>
          <ul className="badges">
            <ServiceBadge name="MongoDB" up={status.mongo} />
            <ServiceBadge name="RabbitMQ" up={status.rabbitmq} />
          </ul>
          <dl className="counts">
            <div>
              <dt>Películas</dt>
              <dd>{formatCount(status.counts.movies)}</dd>
            </div>
            <div>
              <dt>Reseñas</dt>
              <dd>{formatCount(status.counts.reviews)}</dd>
            </div>
          </dl>
        </>
      )}
    </main>
  );
}
