import { useSearchParams } from 'react-router';
import type { MatchReason, MovieSummary, Page, RecommendedMovie } from './api';
import { MovieCard, MovieRow, Pagination } from './components';
import { useCurrentUser } from './current-user';
import { useSystemStatus } from './system-status';
import { useApi } from './use-api';

const PAGE_SIZE = 24;
const MATCH_LABELS: Record<MatchReason['field'], string> = {
  director: 'Director',
  cast: 'Reparto',
  genre: 'Género',
  year: 'Año',
};
export const NOT_READY_HINT = 'Disponible cuando el catálogo y las recomendaciones estén listos.';

function Recommendations() {
  const { isReady } = useSystemStatus();
  const { user } = useCurrentUser();
  const { data, error, loading } = useApi<RecommendedMovie[]>(
    isReady && user ? `/api/recommendations/user/${encodeURIComponent(user.user_id)}?limit=20` : null,
  );

  let hint: string | null = null;
  if (!isReady) hint = NOT_READY_HINT;
  else if (!user) hint = 'Elegí un usuario para ver recomendaciones personalizadas.';
  else if (error) hint = error.message;
  else if (loading && !data) hint = 'Cargando recomendaciones…';
  else if (data?.length === 0) hint = 'Todavía no hay recomendaciones para este usuario.';

  return (
    <MovieRow title="Recomendadas para vos" hint={hint} disabled={!isReady || !user}>
      {!hint &&
        data?.map((movie) => (
          <MovieCard
            key={movie.movieId}
            movie={{ id: movie.movieId, title: movie.title ?? 'Sin título', poster: movie.poster, year: movie.year, rating: movie.imdb.rating }}
            footer={
              movie.reason?.type === 'porque_te_gusto' && movie.reason.title ? (
                <span className="card__reason">
                  Porque te gustó <em>{movie.reason.title}</em>
                </span>
              ) : (
                <span className="card__reason">Popular</span>
              )
            }
          />
        ))}
    </MovieRow>
  );
}

function Catalog() {
  const [params, setParams] = useSearchParams();
  const search = params.get('search') ?? '';
  const genre = params.get('genre') ?? '';
  const page = Math.max(1, Number(params.get('page')) || 1);
  const { data: genres } = useApi<string[]>('/api/genres');

  const query = new URLSearchParams({ page: String(page), pageSize: String(PAGE_SIZE) });
  if (search) query.set('search', search);
  if (genre) query.set('genre', genre);
  const { data, error, loading } = useApi<Page<MovieSummary>>(`/api/movies?${query}`);

  const update = (changes: Record<string, string | null>) => {
    const next = new URLSearchParams(params);
    for (const [key, value] of Object.entries(changes)) {
      if (value) next.set(key, value);
      else next.delete(key);
    }
    setParams(next);
  };

  return (
    <section className="catalog">
      <div className="catalog__header">
        <h2>{search ? `Resultados para “${search}”` : 'Catálogo'}</h2>
        <label className="catalog__filter">
          Género
          <select value={genre} onChange={(event) => update({ genre: event.target.value || null, page: null })}>
            <option value="">Todos</option>
            {genres?.map((name) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </select>
        </label>
        {data && <span className="hint">{new Intl.NumberFormat('es-AR').format(data.total)} películas</span>}
      </div>
      {error && <p className="error">No se pudo cargar el catálogo.</p>}
      {data?.items.length === 0 && <p className="hint">No hay películas que coincidan con la búsqueda.</p>}
      <div className={loading ? 'grid grid--loading' : 'grid'}>
        {data?.items.map((movie) => (
          <MovieCard
            key={movie._id}
            movie={{ id: movie._id, title: movie.title, poster: movie.poster, year: movie.year, rating: movie.imdb?.rating }}
            footer={
              movie.match && (
                <span className="card__reason">
                  {MATCH_LABELS[movie.match.field]}: <em>{movie.match.value}</em>
                </span>
              )
            }
          />
        ))}
      </div>
      {data && (
        <Pagination
          page={page}
          total={data.total}
          pageSize={PAGE_SIZE}
          onChange={(next) => {
            update({ page: String(next) });
            window.scrollTo({ top: 0, behavior: 'smooth' });
          }}
        />
      )}
    </section>
  );
}

export function HomePage() {
  return (
    <main className="page page--wide">
      <Recommendations />
      <Catalog />
    </main>
  );
}
