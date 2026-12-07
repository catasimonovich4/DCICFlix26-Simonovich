import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Link, useParams } from 'react-router';
import { postReview, type MovieDetail, type Page, type RecommendedMovie, type Review } from './api';
import { MovieCard, MovieRow, Pagination, Poster, Stars } from './components';
import { useCurrentUser } from './current-user';
import { NOT_READY_HINT } from './HomePage';
import { useSystemStatus } from './system-status';
import { useApi } from './use-api';

const REVIEWS_PAGE_SIZE = 10;
// The worker usually persists within a second; refresh a bit later so the new review shows up.
const REFRESH_AFTER_SEND_MS = 3_000;
const MAX_COMMENT = 2000;
const dateFormat = new Intl.DateTimeFormat('es-AR', { dateStyle: 'medium' });

/** Each name opens the catalog searching for that person. */
function People({ names }: { names?: string[] }) {
  if (!names?.length) return <>—</>;
  return (
    <>
      {names.map((name, index) => (
        <span key={name}>
          {index > 0 && ', '}
          <Link to={`/?search=${encodeURIComponent(name)}`}>{name}</Link>
        </span>
      ))}
    </>
  );
}

function list(values?: string[]): string {
  return values?.length ? values.join(', ') : '—';
}

function Details({ movie }: { movie: MovieDetail }) {
  return (
    <section className="detail">
      <Poster src={movie.poster} title={movie.title} className="detail__poster" />
      <div className="detail__info">
        <h1>{movie.title}</h1>
        <p className="detail__meta">
          {[movie.year, movie.runtime ? `${movie.runtime} min` : null, movie.rated].filter(Boolean).join(' · ')}
        </p>
        {movie.genres && movie.genres.length > 0 && (
          <ul className="tags">
            {movie.genres.map((genre) => (
              <li key={genre}>
                <Link to={`/?genre=${encodeURIComponent(genre)}`}>{genre}</Link>
              </li>
            ))}
          </ul>
        )}
        {typeof movie.imdb?.rating === 'number' && (
          <p className="detail__rating">
            IMDb <strong>{movie.imdb.rating.toFixed(1)}</strong>
            {typeof movie.imdb.votes === 'number' && (
              <span className="hint"> ({new Intl.NumberFormat('es-AR').format(movie.imdb.votes)} votos)</span>
            )}
          </p>
        )}
        <p className="detail__plot">{movie.fullplot ?? movie.plot ?? 'Sin sinopsis.'}</p>
        <dl className="detail__facts">
          <dt>Dirección</dt>
          <dd>
            <People names={movie.directors} />
          </dd>
          <dt>Reparto</dt>
          <dd>
            <People names={movie.cast} />
          </dd>
          <dt>Países</dt>
          <dd>{list(movie.countries)}</dd>
        </dl>
      </div>
    </section>
  );
}

function RatingForm({ movieId, onSent }: { movieId: string; onSent: () => void }) {
  const { isReady } = useSystemStatus();
  const { user } = useCurrentUser();
  const [rating, setRating] = useState(0);
  const [hover, setHover] = useState(0);
  const [comment, setComment] = useState('');
  const [state, setState] = useState<{ kind: 'idle' | 'sending' | 'sent' } | { kind: 'error'; message: string }>({
    kind: 'idle',
  });
  const refreshTimer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(refreshTimer.current), []);

  const disabledReason = !isReady ? NOT_READY_HINT : !user ? 'Elegí un usuario para calificar esta película.' : null;
  const canSend = !disabledReason && rating > 0 && comment.trim().length > 0 && state.kind !== 'sending';

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!canSend || !user) return;
    setState({ kind: 'sending' });
    try {
      await postReview({ movieId, userId: user.user_id, rating, comment: comment.trim() });
      setState({ kind: 'sent' });
      setRating(0);
      setComment('');
      refreshTimer.current = window.setTimeout(onSent, REFRESH_AFTER_SEND_MS);
    } catch (err) {
      setState({ kind: 'error', message: err instanceof Error ? err.message : 'No se pudo enviar la reseña.' });
    }
  };

  return (
    <form className={disabledReason ? 'panel panel--disabled rate' : 'panel rate'} onSubmit={submit}>
      <h2>Tu calificación</h2>
      <fieldset disabled={Boolean(disabledReason)}>
        <div className="rate__stars" role="radiogroup" aria-label="Calificación" onMouseLeave={() => setHover(0)}>
          {[1, 2, 3, 4, 5].map((value) => (
            <button
              key={value}
              type="button"
              role="radio"
              aria-checked={rating === value}
              aria-label={`${value} de 5`}
              className={value <= (hover || rating) ? 'rate__star rate__star--on' : 'rate__star'}
              onMouseEnter={() => setHover(value)}
              onClick={() => setRating(value)}
            >
              ★
            </button>
          ))}
        </div>
        <textarea
          placeholder="¿Qué te pareció?"
          aria-label="Comentario"
          maxLength={MAX_COMMENT}
          rows={3}
          value={comment}
          onChange={(event) => setComment(event.target.value)}
        />
        <button type="submit" className="button" disabled={!canSend}>
          {state.kind === 'sending' ? 'Enviando…' : 'Enviar reseña'}
        </button>
      </fieldset>
      {disabledReason && <p className="hint">{disabledReason}</p>}
      {state.kind === 'sent' && <p className="success">¡Gracias! Tu reseña se está procesando.</p>}
      {state.kind === 'error' && <p className="error">{state.message}</p>}
    </form>
  );
}

function ReviewItem({ review }: { review: Review }) {
  const when = review.date ?? review.createdAt;
  return (
    <li className="review">
      <div className="review__head">
        {review.rating !== null && <Stars value={review.rating} />}
        <strong>{review.anonymous || !review.user_id ? 'Anónimo' : review.user_name ?? review.user_id}</strong>
        {when && <span className="hint">{dateFormat.format(new Date(when))}</span>}
        {review.rating_imputed && (
          <span className="tag-ai" title="La nota la infirió un modelo de lenguaje a partir del comentario">
            Nota inferida por IA
          </span>
        )}
      </div>
      {review.comment && <p>{review.comment}</p>}
    </li>
  );
}

function Reviews({ movieId, reloadKey }: { movieId: string; reloadKey: number }) {
  const [page, setPage] = useState(1);
  const { data, error, reload } = useApi<Page<Review>>(
    `/api/movies/${movieId}/reviews?page=${page}&pageSize=${REVIEWS_PAGE_SIZE}`,
  );
  useEffect(() => {
    if (reloadKey > 0) reload();
  }, [reloadKey, reload]);

  return (
    <section className="reviews">
      <h2>Reseñas de la comunidad {data && <span className="hint">({data.total})</span>}</h2>
      {error && <p className="error">No se pudieron cargar las reseñas.</p>}
      {data?.total === 0 && <p className="hint">Todavía nadie reseñó esta película.</p>}
      <ul>{data?.items.map((review) => <ReviewItem key={review._id} review={review} />)}</ul>
      {data && <Pagination page={page} total={data.total} pageSize={REVIEWS_PAGE_SIZE} onChange={setPage} />}
    </section>
  );
}

function Similar({ movieId }: { movieId: string }) {
  const { isReady } = useSystemStatus();
  const { data, error } = useApi<RecommendedMovie[]>(isReady ? `/api/movies/${movieId}/similar?limit=12` : null);
  let hint: string | null = null;
  if (!isReady) hint = NOT_READY_HINT;
  else if (error) hint = error.message;
  else if (data?.length === 0) hint = 'No encontramos películas similares.';
  return (
    <MovieRow title="Películas similares" hint={hint} disabled={!isReady}>
      {!hint &&
        data?.map((movie) => (
          <MovieCard
            key={movie.movieId}
            movie={{ id: movie.movieId, title: movie.title ?? 'Sin título', poster: movie.poster, year: movie.year, rating: movie.imdb.rating }}
          />
        ))}
    </MovieRow>
  );
}

/** Remounted per movie (key), so the form, the review pages and the reload counter start fresh. */
function MovieView({ id }: { id: string }) {
  const { data: movie, error } = useApi<MovieDetail>(`/api/movies/${encodeURIComponent(id)}`);
  const [reloadKey, setReloadKey] = useState(0);

  if (error) {
    return (
      <main className="page">
        <p className="error">{error.message}</p>
        <Link to="/">Volver al catálogo</Link>
      </main>
    );
  }
  if (!movie) {
    return (
      <main className="page">
        <p className="hint">Cargando…</p>
      </main>
    );
  }
  return (
    <main className="page page--wide">
      <Details movie={movie} />
      <RatingForm movieId={movie._id} onSent={() => setReloadKey((key) => key + 1)} />
      <Reviews movieId={movie._id} reloadKey={reloadKey} />
      <Similar movieId={movie._id} />
    </main>
  );
}

export function MoviePage() {
  const { id = '' } = useParams();
  // Block body: scrollTo returns a Promise in current browsers, and an effect must return
  // nothing or a cleanup function (React calls whatever it gets on unmount).
  useEffect(() => {
    window.scrollTo({ top: 0 });
  }, [id]);
  return <MovieView key={id} id={id} />;
}
