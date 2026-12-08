import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Link, useLocation, useParams } from 'react-router';
import { postReview, type MovieDetail, type Page, type RecommendedMovie, type Review, type TranslatedText as Translation } from './api';
import { Avatar, ImdbRating, MovieCard, MovieRow, Pagination, Poster, Stars } from './components';
import { useCurrentUser } from './current-user';
import { genreLabel } from './genres';
import { LANGUAGE_OPTIONS, translationFailureMessage, useLanguage, useTranslations, type Translations } from './language';
import { NOT_READY_HINT, useSystemStatus } from './system-status';
import { useApi } from './use-api';
import './styles/movie.css';

const REVIEWS_PAGE_SIZE = 10;
// The worker usually persists within a second; refresh a bit later so the new review shows up.
const REFRESH_AFTER_SEND_MS = 3_000;
const MAX_COMMENT = 2000;
const CAST_SHOWN = 12;
const dateFormat = new Intl.DateTimeFormat('es-AR', { dateStyle: 'medium' });
const RATING_LABELS = ['', 'Mala', 'Regular', 'Buena', 'Muy buena', 'Excelente'];

const searchUrl = (name: string) => `/explorar?search=${encodeURIComponent(name)}`;

/** Key of the synopsis shown in the movie page, as the gateway's /api/translate expects it. */
function plotKey(movie: MovieDetail): string | null {
  if (movie.fullplot) return `movie:${movie._id}:fullplot`;
  return movie.plot ? `movie:${movie._id}:plot` : null;
}

/**
 * Language of this page's synopsis and reviews. It lives here, not in the header, because nothing
 * else is translated; the choice is remembered and applied to the next movie pages.
 */
function TranslateControl({ translations }: { translations: Translations }) {
  const { lang, setLang } = useLanguage();
  return (
    <div className="translate">
      <label className="translate__pill" title="Traduce con IA la sinopsis y las reseñas de esta ficha">
        <span aria-hidden="true">🌐</span>
        <span>Traducir:</span>
        <select
          value={lang ?? ''}
          onChange={(event) => setLang(LANGUAGE_OPTIONS.find((option) => (option.value ?? '') === event.target.value)?.value ?? null)}
        >
          {LANGUAGE_OPTIONS.map((option) => (
            <option key={option.label} value={option.value ?? ''}>
              {option.label}
            </option>
          ))}
        </select>
      </label>
      <TranslationNotice translations={translations} />
    </div>
  );
}

// After this long the answer probably comes from the local model, which is slower.
const SLOW_TRANSLATION_MS = 6_000;

/** "Traduciendo…" while the request is in flight, a discreet notice with the cause if it failed. */
function TranslationNotice({ translations }: { translations: Translations }) {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    setSlow(false);
    if (translations.status !== 'loading') return;
    const timer = window.setTimeout(() => setSlow(true), SLOW_TRANSLATION_MS);
    return () => window.clearTimeout(timer);
  }, [translations.status]);
  if (translations.status === 'loading')
    return (
      <span className="translation-notice translation-notice--loading" role="status">
        {slow ? 'Traduciendo… puede tardar hasta un minuto si responde el modelo local' : 'Traduciendo…'}
      </span>
    );
  if (translations.status === 'error')
    return (
      <span className="translation-notice" role="status">
        {translationFailureMessage(translations.reason)}
      </span>
    );
  return null;
}

/**
 * The translation when there is one, with the AI label (saying whether the local model made it)
 * and a toggle back to the original. The local model translates the short `plot` instead of the
 * `fullplot`: `shortOriginal` is then the original shown. The dataset's texts are in English;
 * `lang` lets the browser hyphenate the justified paragraph.
 */
function TranslatedText({ original, shortOriginal, translated }: { original: string; shortOriginal?: string; translated?: Translation }) {
  const { lang } = useLanguage();
  const [showOriginal, setShowOriginal] = useState(false);
  if (translated === undefined || !lang)
    return (
      <p className="justified" lang="en">
        {original}
      </p>
    );
  return (
    <>
      <p className="justified" lang={showOriginal ? 'en' : lang}>
        {showOriginal ? (translated.sourceKey && shortOriginal ? shortOriginal : original) : translated.text}
      </p>
      <div className="translated">
        {!showOriginal &&
          (translated.provider === 'ollama' ? (
            <span className="tag-ai tag-ai--local" title="Gemini no estaba disponible: tradujo un modelo que corre en el servidor. Puede ser menos precisa.">
              ✦ Traducido por IA local{translated.sourceKey ? ' (sinopsis breve)' : ''}
            </span>
          ) : (
            <span className="tag-ai">✦ Traducido por IA</span>
          ))}
        <button type="button" className="link-button" onClick={() => setShowOriginal((value) => !value)}>
          {showOriginal ? 'Ver traducción' : 'Ver original'}
        </button>
      </div>
    </>
  );
}

function Hero({ movie, translations }: { movie: MovieDetail; translations: Translations }) {
  const key = plotKey(movie);
  return (
    <section className="movie-hero">
      <div className="movie-hero__backdrop" aria-hidden="true">
        <Poster src={movie.poster} title={movie.title} width={300} alt="" className="movie-hero__backdrop-img" />
      </div>
      <div className="movie-hero__inner">
        <Poster src={movie.poster} title={movie.title} width={500} className="movie-hero__poster" alt={`Póster de ${movie.title}`} />
        <div className="movie-hero__info">
          <h1 className="movie-hero__title brand-heading">{movie.title}</h1>
          <ul className="movie-hero__chips" aria-label="Datos de la película">
            {movie.year && <li className="chip">{movie.year}</li>}
            {movie.runtime ? <li className="chip">{movie.runtime} min</li> : null}
            {movie.rated && <li className="chip">{movie.rated}</li>}
            {movie.genres?.map((genre) => (
              <li key={genre}>
                <Link className="chip chip--accent" to={`/explorar?genre=${encodeURIComponent(genre)}`}>
                  {genreLabel(genre)}
                </Link>
              </li>
            ))}
          </ul>
          {typeof movie.imdb?.rating === 'number' && (
            <p className="movie-hero__rating">
              <span className="movie-hero__imdb">IMDb</span>
              <ImdbRating rating={movie.imdb.rating} votes={movie.imdb.votes} />
            </p>
          )}
          <div className="movie-hero__plot">
            <TranslateControl translations={translations} />
            {key ? (
              <TranslatedText original={movie.fullplot ?? movie.plot ?? ''} shortOriginal={movie.plot} translated={translations.texts.get(key)} />
            ) : (
              <p className="hint">Sin sinopsis.</p>
            )}
          </div>
          {movie.countries && movie.countries.length > 0 && <p className="hint">{movie.countries.join(' · ')}</p>}
          <a className="button button--large movie-hero__cta" href="#calificar">
            ★ Calificar
          </a>
        </div>
      </div>
    </section>
  );
}

/** Director first and highlighted, then the cast; every person opens a search by name. */
function People({ movie }: { movie: MovieDetail }) {
  const directors = movie.directors ?? [];
  const cast = (movie.cast ?? []).slice(0, CAST_SHOWN);
  if (directors.length === 0 && cast.length === 0) return null;
  return (
    <section className="people" aria-labelledby="people-title">
      <h2 id="people-title" className="section-title">
        Dirección y reparto
      </h2>
      <ul className="people__list">
        {directors.map((name) => (
          <li key={`d-${name}`}>
            <Link to={searchUrl(name)} className="person person--director" title={`Buscar películas de ${name}`}>
              <Avatar name={name} size="lg" />
              <span className="person__name">{name}</span>
              <span className="person__role">Dirección</span>
            </Link>
          </li>
        ))}
        {cast.map((name) => (
          <li key={`c-${name}`}>
            <Link to={searchUrl(name)} className="person" title={`Buscar películas con ${name}`}>
              <Avatar name={name} size="lg" />
              <span className="person__name">{name}</span>
              <span className="person__role">Reparto</span>
            </Link>
          </li>
        ))}
      </ul>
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

  const disabledReason = !isReady ? NOT_READY_HINT : !user ? 'Elegí un usuario (arriba a la derecha) para calificar esta película.' : null;
  const canSend = !disabledReason && rating > 0 && comment.trim().length > 0 && state.kind !== 'sending';
  const shown = hover || rating;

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
    <form id="calificar" className={disabledReason ? 'panel rate rate--disabled' : 'panel rate'} onSubmit={submit}>
      <div className="rate__head">
        <h2 className="section-title">Tu calificación</h2>
        {user && <span className="hint">como {user.user_name ?? user.user_id}</span>}
      </div>
      {disabledReason && (
        <p className="rate__locked">
          <span aria-hidden="true">🔒</span> {disabledReason}
        </p>
      )}
      <fieldset disabled={Boolean(disabledReason)}>
        <div className="rate__stars-row">
          <div className="rate__stars" role="radiogroup" aria-label="Calificación" onMouseLeave={() => setHover(0)}>
            {[1, 2, 3, 4, 5].map((value) => (
              <button
                key={value}
                type="button"
                role="radio"
                aria-checked={rating === value}
                aria-label={`${value} de 5`}
                className={value <= shown ? 'rate__star rate__star--on' : 'rate__star'}
                onMouseEnter={() => setHover(value)}
                onClick={() => setRating(value)}
              >
                ★
              </button>
            ))}
          </div>
          <span className="rate__label" aria-hidden="true">
            {RATING_LABELS[shown]}
          </span>
        </div>
        <textarea
          placeholder="¿Qué te pareció?"
          aria-label="Comentario"
          maxLength={MAX_COMMENT}
          rows={4}
          value={comment}
          onChange={(event) => setComment(event.target.value)}
        />
        <div className="rate__footer">
          <span className="hint">
            {comment.length} / {MAX_COMMENT}
          </span>
          <button type="submit" className="button" disabled={!canSend}>
            {state.kind === 'sending' ? 'Enviando…' : 'Enviar reseña'}
          </button>
        </div>
      </fieldset>
      {state.kind === 'sent' && (
        <p className="success" role="status">
          ¡Gracias! Tu reseña se está procesando.
        </p>
      )}
      {state.kind === 'error' && (
        <p className="error" role="alert">
          {state.message}
        </p>
      )}
    </form>
  );
}

function ReviewItem({ review, translated }: { review: Review; translated?: Translation }) {
  const when = review.date ?? review.createdAt;
  const author = review.anonymous || !review.user_id ? 'Anónimo' : (review.user_name ?? review.user_id);
  return (
    <li className="review">
      <Avatar name={author === 'Anónimo' ? '?' : author} size="md" />
      <div className="review__body">
        <div className="review__head">
          <strong>{author}</strong>
          {when && <span className="hint">{dateFormat.format(new Date(when))}</span>}
        </div>
        <div className="review__tags">
          {review.rating !== null ? <Stars value={review.rating} /> : <span className="hint">Sin nota</span>}
          {review.rating_imputed && (
            <span className="tag-ai" title="La nota la infirió un modelo de lenguaje a partir del comentario">
              ✦ Nota inferida por IA
            </span>
          )}
        </div>
        {review.comment && <TranslatedText original={review.comment} translated={translated} />}
      </div>
    </li>
  );
}

interface ReviewsProps {
  page: number;
  onPageChange: (page: number) => void;
  data: Page<Review> | null;
  error: Error | null;
  translations: Translations;
}

function Reviews({ page, onPageChange, data, error, translations }: ReviewsProps) {
  return (
    <section className="reviews" aria-labelledby="reviews-title">
      <div className="reviews__head">
        <h2 id="reviews-title" className="section-title">
          Reseñas de la comunidad
        </h2>
        {data && <span className="hint">{new Intl.NumberFormat('es-AR').format(data.total)}</span>}
        {data && data.total > 0 && <TranslationNotice translations={translations} />}
      </div>
      {error && <p className="error">No se pudieron cargar las reseñas.</p>}
      {data?.total === 0 && <p className="row__hint">Todavía nadie reseñó esta película. ¡Sé la primera persona!</p>}
      {!data && !error && (
        <ul className="reviews__list" aria-hidden="true">
          {[0, 1, 2].map((index) => (
            <li key={index} className="review">
              <div className="skeleton review__skeleton" />
            </li>
          ))}
        </ul>
      )}
      {data && data.items.length > 0 && (
        <ul className="reviews__list">
          {data.items.map((review) => (
            <ReviewItem key={review._id} review={review} translated={translations.texts.get(`review:${review._id}:comment`)} />
          ))}
        </ul>
      )}
      {data && <Pagination page={page} total={data.total} pageSize={REVIEWS_PAGE_SIZE} onChange={onPageChange} />}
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
    <MovieRow title="Películas similares" hint={hint} disabled={!isReady} loading={isReady && !data && !error}>
      {data?.map((movie) => (
        <MovieCard
          key={movie.movieId}
          movie={{ id: movie.movieId, title: movie.title ?? 'Sin título', poster: movie.poster, year: movie.year, rating: movie.imdb.rating }}
        />
      ))}
    </MovieRow>
  );
}

function MovieSkeleton() {
  return (
    <main className="movie" aria-busy="true">
      <section className="movie-hero">
        <div className="movie-hero__inner">
          <div className="skeleton skeleton--poster movie-hero__poster" />
          <div className="movie-hero__info">
            <div className="skeleton movie-hero__title-skeleton" />
            <div className="skeleton skeleton--line skeleton--short" />
            <div className="skeleton skeleton--line" />
            <div className="skeleton skeleton--line" />
            <div className="skeleton skeleton--line skeleton--short" />
          </div>
        </div>
      </section>
    </main>
  );
}

/**
 * Remounted per movie (key), so the form and the review page start fresh. Owns the review page so
 * the synopsis and the visible reviews are translated together, in a single request.
 */
function MovieView({ id }: { id: string }) {
  const { hash } = useLocation();
  const { data: movie, error } = useApi<MovieDetail>(`/api/movies/${encodeURIComponent(id)}`);
  const [reviewsPage, setReviewsPage] = useState(1);
  const reviews = useApi<Page<Review>>(
    `/api/movies/${encodeURIComponent(id)}/reviews?page=${reviewsPage}&pageSize=${REVIEWS_PAGE_SIZE}`,
  );
  // Waits for the reviews (or their failure) so the first request already carries them.
  const reviewsSettled = Boolean(reviews.data || reviews.error);
  const translationKeys =
    movie && reviewsSettled
      ? [
          plotKey(movie),
          ...(reviews.data?.items ?? []).filter((review) => review.comment).map((review) => `review:${review._id}:comment`),
        ].filter((key): key is string => key !== null)
      : null;
  const translations = useTranslations(translationKeys);

  // "Calificar" from the hero of Explorar links here with #calificar: scroll once the form exists.
  const loaded = Boolean(movie);
  useEffect(() => {
    if (loaded && hash === '#calificar') document.getElementById('calificar')?.scrollIntoView({ behavior: 'smooth' });
  }, [loaded, hash]);

  if (error) {
    return (
      <main className="page">
        <h1 className="brand-heading">No encontramos esta película</h1>
        <p className="error">{error.message}</p>
        <Link to="/explorar" className="button">
          Volver al catálogo
        </Link>
      </main>
    );
  }
  if (!movie) return <MovieSkeleton />;

  return (
    <main className="movie">
      <Hero movie={movie} translations={translations} />
      <div className="page page--flush movie__body">
        <People movie={movie} />
        <div className="movie__columns">
          <RatingForm movieId={movie._id} onSent={reviews.reload} />
          <Reviews
            page={reviewsPage}
            onPageChange={setReviewsPage}
            data={reviews.data}
            error={reviews.error}
            translations={translations}
          />
        </div>
        <Similar movieId={movie._id} />
      </div>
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
