import { PhaseBanner } from './PhaseBanner';
import { useSystemStatus } from './system-status';

const numberFormat = new Intl.NumberFormat('es-AR');
const NOT_READY_HINT = 'Disponible cuando el catálogo y las recomendaciones estén listos.';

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

function RecommendedSection() {
  const { isReady } = useSystemStatus();
  return (
    <section className={isReady ? 'panel' : 'panel panel--disabled'} aria-disabled={!isReady}>
      <h2>Recomendadas para vos</h2>
      <p className="hint">{isReady ? 'Todavía no hay recomendaciones para mostrar.' : NOT_READY_HINT}</p>
    </section>
  );
}

function RateSection() {
  const { isReady } = useSystemStatus();
  return (
    <section className="panel">
      <h2>Tu opinión</h2>
      <button type="button" className="button" disabled={!isReady}>
        Calificar
      </button>
      {!isReady && <p className="hint">{NOT_READY_HINT}</p>}
    </section>
  );
}

export function App() {
  const { status, error } = useSystemStatus();

  return (
    <>
      <PhaseBanner />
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
        <RecommendedSection />
        <RateSection />
      </main>
    </>
  );
}
