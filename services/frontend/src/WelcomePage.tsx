import { Link } from 'react-router';
import type { MovieSummary, Page, Phase } from './api';
import { Footer, Poster } from './components';
import { UserPicker } from './Header';
import { Logo } from './Logo';
import { useSystemStatus } from './system-status';
import { useApi } from './use-api';
import './styles/welcome.css';

// The catalog's default order is by IMDb votes: the 30 best-known posters.
const MOSAIC_URL = '/api/movies?pageSize=30';
const numberFormat = new Intl.NumberFormat('es-AR');

const PHASE_LABELS: Record<Phase, string> = {
  iniciando: 'Iniciando',
  curando: 'Curando el catálogo',
  indexando: 'Indexando recomendaciones',
  listo: 'Sistema listo',
};

function Mosaic() {
  const { data } = useApi<Page<MovieSummary>>(MOSAIC_URL);
  if (!data) return <div className="mosaic" aria-hidden="true" />;
  // Drawn twice so the slow drift never shows an edge.
  const tiles = [...data.items, ...data.items];
  return (
    <div className="mosaic" aria-hidden="true">
      <div className="mosaic__grid">
        {tiles.map((movie, index) => (
          <Poster key={`${movie._id}-${index}`} src={movie.poster} title={movie.title} width={200} alt="" />
        ))}
      </div>
    </div>
  );
}

function Stat({ value, label }: { value: number | null | undefined; label: string }) {
  return (
    <div className="welcome__stat">
      <dt>{label}</dt>
      <dd>{typeof value === 'number' ? numberFormat.format(value) : <span className="skeleton welcome__stat-skeleton" />}</dd>
    </div>
  );
}

export function WelcomePage() {
  const { status, error } = useSystemStatus();
  const phase = status?.phase;

  return (
    <div className="welcome">
      <Mosaic />
      <main className="welcome__content">
        <h1 className="visually-hidden">DCIC-Flix26</h1>
        <Logo variant="full" className="welcome__logo" />
        <p className="welcome__tagline brand-heading">Tu próxima película, curada por datos e IA</p>
        <p className="welcome__lead">
          Explorá miles de películas con un catálogo saneado por un agente inteligente, recomendaciones personalizadas que te
          explican el porqué y reseñas que podés leer en tu idioma.
        </p>
        <dl className="welcome__stats" aria-label="El catálogo en números">
          <Stat value={status?.counts.movies} label="películas" />
          <Stat value={status?.counts.reviews} label="reseñas" />
          <Stat value={status?.counts.users} label="usuarios" />
        </dl>
        <div className="welcome__actions">
          <Link to="/explorar" className="button button--large">
            Explorar catálogo →
          </Link>
          <UserPicker align="center" />
        </div>
        <p className={`status-chip status-chip--${error ? 'error' : (phase ?? 'iniciando')}`} role="status">
          <span className="status-chip__dot" aria-hidden="true" />
          {error ? 'Sin conexión con el servidor' : PHASE_LABELS[phase ?? 'iniciando']}
        </p>
      </main>
      <Footer />
    </div>
  );
}
