import { useState, type ReactNode } from 'react';
import { Link } from 'react-router';

/** Lazy poster; many dataset URLs no longer exist, so a failed load falls back to the title. */
export function Poster({ src, title, className = '' }: { src?: string | null; title: string; className?: string }) {
  // Remembers which URL failed, so a reused component with a new src tries to load it.
  const [brokenSrc, setBrokenSrc] = useState<string | null>(null);
  if (!src || brokenSrc === src) {
    return (
      <div className={`poster poster--placeholder ${className}`} role="img" aria-label={title}>
        <span>{title}</span>
      </div>
    );
  }
  return (
    <img className={`poster ${className}`} src={src} alt={title} loading="lazy" onError={() => setBrokenSrc(src)} />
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

export interface CardMovie {
  id: string;
  title: string;
  poster?: string | null;
  year?: number | null;
  rating?: number | null;
}

export function MovieCard({ movie, footer }: { movie: CardMovie; footer?: ReactNode }) {
  return (
    <Link to={`/movies/${movie.id}`} className="card">
      <Poster src={movie.poster} title={movie.title} />
      <span className="card__title">{movie.title}</span>
      <span className="card__meta">
        {movie.year ?? '—'}
        {typeof movie.rating === 'number' && <> · IMDb {movie.rating.toFixed(1)}</>}
      </span>
      {footer}
    </Link>
  );
}

/** Horizontal, scrollable row of cards with the loading/empty/disabled states shared by both rows. */
export function MovieRow({
  title,
  hint,
  disabled = false,
  children,
}: {
  title: string;
  hint?: string | null;
  disabled?: boolean;
  children?: ReactNode;
}) {
  return (
    <section className={disabled ? 'row row--disabled' : 'row'} aria-disabled={disabled}>
      <h2>{title}</h2>
      {hint && <p className="hint">{hint}</p>}
      {children && <div className="row__track">{children}</div>}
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
        Anterior
      </button>
      <span>
        Página {page} de {pages}
      </span>
      <button type="button" className="button button--ghost" disabled={page >= pages} onClick={() => onChange(page + 1)}>
        Siguiente
      </button>
    </nav>
  );
}
