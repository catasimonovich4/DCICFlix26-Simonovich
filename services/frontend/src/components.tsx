import { useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { Logo } from './Logo';

// Optional: the team may add the official DCIC logo; without the file the credits are text only.
const officialLogo = Object.values(
  import.meta.glob<string>('./assets/dcic-oficial.*', { eager: true, query: '?url', import: 'default' }),
)[0];

/**
 * Almost every dataset poster is an Amazon image whose size is set by the suffix after "._V1_":
 * asking for the width the card needs downloads about a quarter of the original. In a sample of
 * 300 posters the resized URL failed exactly when the original did, so there is no fallback to it.
 */
function sizedPoster(src: string, width: number): string {
  return src.replace(/\._V1_.*\.(jpg|png)$/i, `._V1_SX${width}.$1`);
}

interface PosterProps {
  src?: string | null;
  title: string;
  /** Width in pixels to request from the image server. */
  width?: number;
  className?: string;
  /** Empty alt for decorative copies (blurred backdrops, the mosaic). */
  alt?: string;
}

/** Lazy poster; many dataset URLs no longer exist, so a failed load falls back to the title. */
export function Poster({ src, title, width = 342, className = '', alt = title }: PosterProps) {
  // Remembers which URL failed, so a reused component with a new src tries to load it.
  const [brokenSrc, setBrokenSrc] = useState<string | null>(null);
  if (!src || brokenSrc === src) {
    return (
      <div className={`poster poster--placeholder ${className}`} role={alt ? 'img' : undefined} aria-label={alt || undefined}>
        <span aria-hidden="true">{title}</span>
      </div>
    );
  }
  return (
    <img
      className={`poster ${className}`}
      src={sizedPoster(src, width)}
      alt={alt}
      loading="lazy"
      decoding="async"
      onError={() => setBrokenSrc(src)}
    />
  );
}

export function Stars({ value, label }: { value: number; label?: string }) {
  return (
    <span className="stars" role="img" aria-label={label ?? `${value} de 5 estrellas`}>
      {'★'.repeat(value)}
      <span className="stars__off">{'★'.repeat(5 - value)}</span>
    </span>
  );
}

/** An IMDb 0–10 rating as five amber stars plus "x / 10". */
export function ImdbRating({ rating, votes }: { rating: number; votes?: number | null }) {
  const stars = Math.round(rating / 2);
  return (
    <span className="imdb-rating">
      <Stars value={stars} label={`IMDb ${rating.toFixed(1)} de 10`} />
      <span aria-hidden="true">
        <strong>{rating.toFixed(1)}</strong> / 10
      </span>
      {typeof votes === 'number' && <span className="hint">· {new Intl.NumberFormat('es-AR').format(votes)} votos</span>}
    </span>
  );
}

export interface CardMovie {
  id: string;
  title: string;
  poster?: string | null;
  year?: number | null;
  rating?: number | null;
}

/** Poster card; `badge` is the overlay with the reason of a recommendation or of a search match. */
export function MovieCard({ movie, badge }: { movie: CardMovie; badge?: ReactNode }) {
  return (
    <Link to={`/movies/${movie.id}`} className="card">
      <div className="card__media">
        <Poster src={movie.poster} title={movie.title} />
        {typeof movie.rating === 'number' && (
          <span className="card__rating" aria-label={`IMDb ${movie.rating.toFixed(1)}`}>
            ★ {movie.rating.toFixed(1)}
          </span>
        )}
        {badge && <span className="card__badge">{badge}</span>}
      </div>
      <span className="card__title">{movie.title}</span>
      <span className="card__meta">{movie.year ?? '—'}</span>
    </Link>
  );
}

export function CardSkeletons({ count }: { count: number }) {
  return (
    <>
      {Array.from({ length: count }, (_, index) => (
        <div key={index} aria-hidden="true">
          <div className="skeleton skeleton--poster" />
          <div className="skeleton skeleton--line" />
          <div className="skeleton skeleton--line skeleton--short" />
        </div>
      ))}
    </>
  );
}

interface MovieRowProps {
  title: string;
  /** Replaces the cards: why the row is empty or disabled. */
  hint?: string | null;
  disabled?: boolean;
  loading?: boolean;
  children?: ReactNode;
}

/** Horizontal row with scroll-snap: swipe on touch screens, arrows on desktop. */
export function MovieRow({ title, hint, disabled = false, loading = false, children }: MovieRowProps) {
  const track = useRef<HTMLDivElement>(null);
  const scroll = (direction: 1 | -1) => {
    const element = track.current;
    if (element) element.scrollBy({ left: direction * element.clientWidth * 0.85, behavior: 'smooth' });
  };
  const showTrack = !hint && (loading || children);

  return (
    <section className={disabled ? 'row row--disabled' : 'row'} aria-disabled={disabled || undefined}>
      <div className="row__head">
        <h2 className="section-title">{title}</h2>
        {showTrack && !loading && (
          <div className="row__arrows">
            <button type="button" className="icon-button" aria-label={`Desplazar "${title}" a la izquierda`} onClick={() => scroll(-1)}>
              ‹
            </button>
            <button type="button" className="icon-button" aria-label={`Desplazar "${title}" a la derecha`} onClick={() => scroll(1)}>
              ›
            </button>
          </div>
        )}
      </div>
      {hint && (
        <p className="row__hint">
          {disabled && <span aria-hidden="true">🔒</span>}
          {hint}
        </p>
      )}
      {showTrack && (
        <div className="row__viewport">
          <div className="row__track" ref={track}>
            {loading ? <CardSkeletons count={8} /> : children}
          </div>
        </div>
      )}
    </section>
  );
}

export function Pagination({ page, total, pageSize, onChange }: {
  page: number;
  total: number;
  pageSize: number;
  onChange: (page: number) => void;
}) {
  const pages = Math.max(1, Math.ceil(total / pageSize));
  if (pages === 1) return null;
  return (
    <nav className="pagination" aria-label="Paginado">
      <button type="button" className="button button--ghost" disabled={page <= 1} onClick={() => onChange(page - 1)}>
        ‹ Anterior
      </button>
      <span>
        Página <strong>{page}</strong> de {new Intl.NumberFormat('es-AR').format(pages)}
      </span>
      <button type="button" className="button button--ghost" disabled={page >= pages} onClick={() => onChange(page + 1)}>
        Siguiente ›
      </button>
    </nav>
  );
}

/** Up to two initials of a name ("Nathan Perez" → "NP"); "?" when there is nothing usable. */
export function initials(name: string): string {
  const letters = name
    .split(/[\s._-]+/)
    .filter((part) => /^\p{L}/u.test(part))
    .map((part) => part[0]!.toUpperCase());
  if (letters.length === 0) return '?';
  return letters.length === 1 ? letters[0]! : `${letters[0]}${letters[letters.length - 1]}`;
}

export function Avatar({ name, size = 'md' }: { name: string; size?: 'sm' | 'md' | 'lg' }) {
  return (
    <span className={`avatar avatar--${size}`} aria-hidden="true">
      {initials(name)}
    </span>
  );
}

export function Footer() {
  return (
    <footer className="footer">
      <div className="footer__inner">
        <div className="footer__brand">
          <Logo variant="full" alt="DCIC-Flix26" />
        </div>
        <div className="footer__credits">
          {officialLogo && <img src={officialLogo} alt="Departamento de Ciencias e Ingeniería de la Computación" />}
          <span>Proyecto final · Tópicos Avanzados de Desarrollo Web · DCIC · UNS</span>
        </div>
      </div>
    </footer>
  );
}
