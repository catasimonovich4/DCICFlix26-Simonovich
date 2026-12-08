import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router';
import type { MatchReason, MovieDetail, MovieSummary, Page, Reason, RecommendedMovie } from './api';
import { CardSkeletons, ImdbRating, MovieCard, MovieRow, Pagination, Poster, type CardMovie } from './components';
import { useCurrentUser } from './current-user';
import { genreLabel } from './genres';
import { NOT_READY_HINT, useSystemStatus } from './system-status';
import { useApi } from './use-api';
import './styles/explore.css';

const PAGE_SIZE = 24;
const HERO_SIZE = 7;
// The most voted movies, re-sorted by rating: with that many votes the IMDb weighted rating is
// practically the rating itself, so this is the WR top without another endpoint.
const TOP_POOL_URL = '/api/movies?pageSize=50';
const GENRE_ROWS = ['Action', 'Comedy', 'Drama'];
const PLOT_MAX = 240;
const SWIPE_MIN_PX = 40;
const MATCH_LABELS: Record<MatchReason['field'], string> = {
  director: 'Director',
  cast: 'Reparto',
  genre: 'Género',
  year: 'Año',
};

const two = (value: number) => String(value).padStart(2, '0');

function shorten(text: string): string {
  if (text.length <= PLOT_MAX) return text;
  return `${text.slice(0, text.lastIndexOf(' ', PLOT_MAX))}…`;
}

function fromSummary(movie: MovieSummary): CardMovie {
  return { id: movie._id, title: movie.title, poster: movie.poster, year: movie.year, rating: movie.imdb?.rating };
}

function fromRecommendation(movie: RecommendedMovie): CardMovie {
  return { id: movie.movieId, title: movie.title ?? 'Sin título', poster: movie.poster, year: movie.year, rating: movie.imdb.rating };
}

const POPULAR = {
  label: <>Popular entre todos</>,
  short: <>Popular entre todos</>,
  detail: 'De las mejor puntuadas en IMDb (puntaje ponderado por cantidad de votos).',
};

/** The name a card's reason refers to: the only part of the short label that is cut, with an ellipsis. */
const Ref = ({ children }: { children: ReactNode }) => <em className="reason-ref">{children}</em>;

/**
 * A recommendation's reason: `label` is the whole text (hero chip), `short` the card version that always
 * fits in two lines (a phrase that is never cut plus one truncatable name) and `detail` the tooltip.
 */
function describeReason(reason?: Reason): { label: ReactNode; short: ReactNode; detail: string } {
  switch (reason?.type) {
    case 'porque_te_gusto':
      if (!reason.title) return POPULAR;
      return {
        label: <>Porque te gustó <em>{reason.title}</em></>,
        short: <>Porque te gustó <Ref>{reason.title}</Ref></>,
        detail: `Se parece a ${reason.title}, una de las que mejor calificaste.`,
      };
    case 'mismo_director':
      return {
        label: reason.title ? <>Del mismo director que <em>{reason.title}</em></> : <>Dirigida por <em>{reason.director}</em></>,
        short: reason.title ? <>Mismo director que <Ref>{reason.title}</Ref></> : <>Dirigida por <Ref>{reason.director}</Ref></>,
        detail: `Dirigida por ${reason.director}${reason.title ? `, como ${reason.title}, que te gustó` : ''}.`,
      };
    case 'mismo_actor':
      return {
        label: reason.title ? <>Con <em>{reason.actor}</em> (también en <em>{reason.title}</em>)</> : <>Con <em>{reason.actor}</em></>,
        short: <>Con <Ref>{reason.actor}</Ref></>,
        detail: `${reason.actor} actúa en esta película${reason.title ? ` y en ${reason.title}, que te gustó` : ''}.`,
      };
    case 'gustos_parecidos':
      return {
        label: <>Popular entre usuarios con gustos parecidos</>,
        short: <>Gustos parecidos a los tuyos</>,
        detail: 'Los usuarios que califican parecido a vos la puntuaron alto (filtrado colaborativo).',
      };
    case 'joya_poco_vista':
      return {
        label: <>Joya poco vista</>,
        short: <>Joya poco vista</>,
        detail: 'Nadie la reseñó todavía: llegó por su parecido con el conjunto de lo que te gusta y su nota en IMDb.',
      };
    default:
      return POPULAR;
  }
}

function ReasonChip({ reason }: { reason: Reason }) {
  const { label, detail } = describeReason(reason);
  return (
    <span className="chip chip--accent" title={detail}>
      <span>{label}</span>
    </span>
  );
}

function ReasonBadge({ reason }: { reason?: Reason }) {
  const { short, detail } = describeReason(reason);
  return <span title={detail}>{short}</span>;
}

interface HeroItem extends CardMovie {
  reason?: Reason;
}

const mod = (value: number, size: number) => ((value % size) + size) % size;

/**
 * Featured movie on the left, a circular carousel on the right (01 — 07) whose active card is
 * always the first one. `position` is a virtual index that grows or shrinks without bound: card
 * `i` sits in slot `i - position` (CSS turns the slot into an offset, so a resize needs no JS) and
 * keeps its key, so moving slides every card. A full lap of copies waits hidden to the left
 * (negative slots), so a jump of several cards also slides out instead of vanishing.
 */
function Hero({ items, eyebrow }: { items: HeroItem[] | null; eyebrow: string }) {
  const [position, setPosition] = useState(0);
  const swipeStart = useRef<number | null>(null);
  const size = items?.length ?? 0;
  const active = size ? mod(position, size) : 0;
  const current = items?.[active];
  const { data: detail } = useApi<MovieDetail>(current ? `/api/movies/${current.id}` : null);
  const plot = detail?._id === current?.id ? detail?.plot ?? detail?.fullplot : undefined;

  // A new list (another user, the system became ready) starts from the first movie.
  const signature = items?.map((item) => item.id).join(',');
  useEffect(() => setPosition(0), [signature]);

  // Roving focus: only the active card is tabbable, so focus follows it when it changes.
  const track = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (track.current?.contains(document.activeElement)) {
      track.current.querySelector<HTMLElement>('.hero-card--active')?.focus({ preventScroll: true });
    }
  }, [position]);

  const step = (direction: 1 | -1) => setPosition((value) => value + direction);

  if (!items || !current) {
    return (
      <section className="hero hero--loading" aria-busy="true" aria-label="Destacadas">
        <div className="hero__inner">
          <div className="hero__copy">
            <div className="skeleton skeleton--line skeleton--short" />
            <div className="skeleton hero__title-skeleton" />
            <div className="skeleton skeleton--line" />
            <div className="skeleton skeleton--line skeleton--short" />
          </div>
          <div className="hero__carousel">
            <div className="hero__track">
              <CardSkeletons count={4} />
            </div>
          </div>
        </div>
      </section>
    );
  }

  return (
    <section className="hero" aria-roledescription="carrusel" aria-label="Destacadas">
      <div className="hero__backdrop" aria-hidden="true">
        <Poster key={current.id} src={current.poster} title={current.title} width={300} alt="" className="hero__backdrop-img" />
      </div>
      <div className="hero__inner">
        <div className="hero__copy" aria-live="polite">
          <p className="hero__eyebrow">{eyebrow}</p>
          {typeof current.rating === 'number' && <ImdbRating rating={current.rating} />}
          <h1 className="hero__title brand-heading">{current.title}</h1>
          <p className="hero__meta">
            {current.year && <span className="chip">{current.year}</span>}
            {current.reason && <ReasonChip reason={current.reason} />}
          </p>
          <p className="hero__plot justified" lang="en">{plot ? shorten(plot) : detail ? 'Sin sinopsis.' : ' '}</p>
          <div className="hero__actions">
            <Link to={`/movies/${current.id}`} className="button button--large">
              ▶ Ver ficha
            </Link>
            <Link to={`/movies/${current.id}#calificar`} className="button button--ghost button--large">
              ★ Calificar
            </Link>
          </div>
        </div>
        <div
          className="hero__carousel"
          onKeyDown={(event) => {
            if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
              event.preventDefault();
              step(event.key === 'ArrowRight' ? 1 : -1);
            }
          }}
        >
          <div
            className="hero__track"
            ref={track}
            onTouchStart={(event) => {
              swipeStart.current = event.touches[0]?.clientX ?? null;
            }}
            onTouchEnd={(event) => {
              const end = event.changedTouches[0]?.clientX;
              if (swipeStart.current !== null && end !== undefined && Math.abs(end - swipeStart.current) > SWIPE_MIN_PX) {
                step(end < swipeStart.current ? 1 : -1);
              }
              swipeStart.current = null;
            }}
          >
            {Array.from({ length: 2 * size }, (_, offset) => {
              const index = position - size + offset;
              const slot = offset - size;
              const item = items[mod(index, size)]!;
              const hidden = slot < 0;
              return (
                <button
                  key={index}
                  type="button"
                  className={slot === 0 ? 'hero-card hero-card--active' : 'hero-card'}
                  style={{ '--slot': slot } as CSSProperties}
                  aria-pressed={slot === 0}
                  aria-hidden={hidden || undefined}
                  tabIndex={slot === 0 ? 0 : -1}
                  aria-label={`${item.title}${typeof item.rating === 'number' ? `, IMDb ${item.rating.toFixed(1)}` : ''}`}
                  onClick={() => setPosition(index)}
                >
                  <Poster src={item.poster} title={item.title} width={300} alt="" />
                  <span className="hero-card__info" aria-hidden="true">
                    <span className="hero-card__title">{item.title}</span>
                    {typeof item.rating === 'number' && <span className="hero-card__rating">★ {item.rating.toFixed(1)}</span>}
                  </span>
                </button>
              );
            })}
          </div>
          <div className="hero__controls">
            <button type="button" className="icon-button" aria-label="Película anterior" onClick={() => step(-1)}>
              ‹
            </button>
            <button type="button" className="icon-button" aria-label="Película siguiente" onClick={() => step(1)}>
              ›
            </button>
            <span className="hero__counter" aria-label={`Película ${active + 1} de ${items.length}`}>
              <strong>{two(active + 1)}</strong> — {two(items.length)}
            </span>
          </div>
        </div>
      </div>
    </section>
  );
}

function Recommendations({ data, error, loading }: { data: RecommendedMovie[] | null; error: Error | null; loading: boolean }) {
  const { isReady } = useSystemStatus();
  const { user } = useCurrentUser();

  let hint: string | null = null;
  if (!isReady) hint = NOT_READY_HINT;
  else if (!user) hint = 'Elegí un usuario arriba a la derecha para ver recomendaciones personalizadas.';
  else if (error) hint = error.message;
  else if (data?.length === 0) hint = 'Todavía no hay recomendaciones para este usuario.';

  return (
    <MovieRow title="Recomendadas para vos" hint={hint} disabled={!isReady || !user} loading={loading && !data}>
      {data?.map((movie) => (
        <MovieCard key={movie.movieId} movie={fromRecommendation(movie)} badge={<ReasonBadge reason={movie.reason} />} />
      ))}
    </MovieRow>
  );
}

function GenreRow({ genre }: { genre: string }) {
  const { data, error } = useApi<Page<MovieSummary>>(`/api/movies?genre=${encodeURIComponent(genre)}&pageSize=20`);
  return (
    <MovieRow title={genreLabel(genre)} hint={error ? 'No se pudo cargar esta fila.' : null} loading={!data && !error}>
      {data?.items.map((movie) => <MovieCard key={movie._id} movie={fromSummary(movie)} />)}
    </MovieRow>
  );
}

function Catalog({ focused }: { focused: boolean }) {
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
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  let title = 'Catálogo completo';
  if (search) title = `Resultados para “${search}”`;
  else if (genre) title = genreLabel(genre);

  return (
    <section className={focused ? 'catalog catalog--focused' : 'catalog'} id="catalogo" aria-busy={loading}>
      <div className="catalog__header">
        <h2 className={focused ? 'catalog__title brand-heading' : 'section-title'}>{title}</h2>
        {data && (
          <span className="hint">
            {new Intl.NumberFormat('es-AR').format(data.total)} {data.total === 1 ? 'película' : 'películas'}
            {search && genre && ` en ${genreLabel(genre)}`}
          </span>
        )}
        {search && (
          <Link to="/explorar" className="link-button catalog__clear">
            Limpiar búsqueda
          </Link>
        )}
      </div>
      <div className="genre-chips" role="group" aria-label="Filtrar por género">
        <button type="button" className="chip" aria-pressed={!genre} onClick={() => update({ genre: null, page: null })}>
          Todos
        </button>
        {genres?.map((name) => (
          <button key={name} type="button" className="chip" aria-pressed={genre === name} onClick={() => update({ genre: name, page: null })}>
            {genreLabel(name)}
          </button>
        ))}
      </div>
      {error && <p className="error">No se pudo cargar el catálogo.</p>}
      {data?.items.length === 0 && <p className="row__hint">No hay películas que coincidan con la búsqueda.</p>}
      <div className={loading && data ? 'grid grid--loading' : 'grid'}>
        {!data && !error && <CardSkeletons count={12} />}
        {data?.items.map((movie) => (
          <MovieCard
            key={movie._id}
            movie={fromSummary(movie)}
            badge={
              movie.match && (
                <>
                  {MATCH_LABELS[movie.match.field]}:{' '}
                  <em>{movie.match.field === 'genre' ? genreLabel(movie.match.value) : movie.match.value}</em>
                </>
              )
            }
          />
        ))}
      </div>
      {data && <Pagination page={page} total={data.total} pageSize={PAGE_SIZE} onChange={(next) => update({ page: String(next) })} />}
    </section>
  );
}

export function ExplorePage() {
  const [params] = useSearchParams();
  const focused = Boolean(params.get('search') || params.get('genre') || Number(params.get('page')) > 1);
  const { isReady } = useSystemStatus();
  const { user } = useCurrentUser();
  const recommendations = useApi<RecommendedMovie[]>(
    !focused && isReady && user ? `/api/recommendations/user/${encodeURIComponent(user.user_id)}?limit=20` : null,
  );
  const topPool = useApi<Page<MovieSummary>>(focused ? null : TOP_POOL_URL);
  const topRated = topPool.data && [...topPool.data.items].sort((a, b) => (b.imdb?.rating ?? 0) - (a.imdb?.rating ?? 0));

  if (focused) {
    return (
      <main className="page explore">
        <Catalog focused />
      </main>
    );
  }

  const personal = recommendations.data?.length ? recommendations.data : null;
  const waitingForPersonal = Boolean(isReady && user && recommendations.loading && !recommendations.data);
  const heroItems: HeroItem[] | null = personal
    ? personal.slice(0, HERO_SIZE).map((movie) => ({ ...fromRecommendation(movie), reason: movie.reason }))
    : waitingForPersonal
      ? null
      : (topRated?.slice(0, HERO_SIZE).map(fromSummary) ?? null);
  const firstName = user?.user_name?.split(' ')[0];

  return (
    <main className="explore">
      <Hero items={heroItems} eyebrow={personal ? `Elegidas para ${firstName ?? user?.user_id}` : 'Las mejor valoradas'} />
      <div className="page page--flush explore__rows">
        <Recommendations data={recommendations.data} error={recommendations.error} loading={recommendations.loading} />
        <MovieRow title="Mejor valoradas" hint={topPool.error ? 'No se pudo cargar esta fila.' : null} loading={!topRated && !topPool.error}>
          {topRated?.slice(0, 20).map((movie) => <MovieCard key={movie._id} movie={fromSummary(movie)} />)}
        </MovieRow>
        {GENRE_ROWS.map((genre) => (
          <GenreRow key={genre} genre={genre} />
        ))}
        <div className="divider" aria-hidden="true" />
        <Catalog focused={false} />
      </div>
    </main>
  );
}
