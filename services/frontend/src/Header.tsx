import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import type { UserSummary } from './api';
import { formatUser, useCurrentUser } from './current-user';
import { LANGUAGE_OPTIONS, useLanguage } from './language';
import { useApi } from './use-api';

const SEARCH_DEBOUNCE_MS = 250;

function useDebounced(value: string): string {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = window.setTimeout(() => setDebounced(value), SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [value]);
  return debounced;
}

function MovieSearch() {
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const [text, setText] = useState(params.get('search') ?? '');

  // Keeps the box in sync when the search changes from elsewhere (e.g. the back button).
  useEffect(() => {
    setText(params.get('search') ?? '');
  }, [params]);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const query = text.trim();
    navigate(query ? `/?search=${encodeURIComponent(query)}` : '/');
  };

  return (
    <form className="header__search" role="search" onSubmit={submit}>
      <input
        type="search"
        placeholder="Título, director, actor, género o año…"
        aria-label="Buscar películas por título, director, actor, género o año"
        value={text}
        onChange={(event) => setText(event.target.value)}
      />
    </form>
  );
}

function UserPicker() {
  const { user, setUser } = useCurrentUser();
  const [open, setOpen] = useState(false);
  const [text, setText] = useState('');
  const query = useDebounced(text.trim());
  const { data: users, loading } = useApi<UserSummary[]>(
    open ? `/api/users${query ? `?search=${encodeURIComponent(query)}` : ''}` : null,
  );
  const container = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const close = (event: MouseEvent) => {
      if (!container.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', close);
    return () => document.removeEventListener('mousedown', close);
  }, [open]);

  const choose = (next: UserSummary | null) => {
    setUser(next && { user_id: next.user_id, user_name: next.user_name });
    setOpen(false);
    setText('');
  };

  return (
    <div className="user-picker" ref={container}>
      <button
        type="button"
        className="user-picker__toggle"
        aria-expanded={open}
        aria-haspopup="listbox"
        onClick={() => setOpen((value) => !value)}
      >
        {user ? formatUser(user) : 'Elegí un usuario'}
      </button>
      {open && (
        <div className="user-picker__panel">
          <input
            type="search"
            autoFocus
            placeholder="Buscar por id o nombre…"
            aria-label="Buscar usuario por id o nombre"
            value={text}
            onChange={(event) => setText(event.target.value)}
            onKeyDown={(event) => event.key === 'Escape' && setOpen(false)}
          />
          <ul role="listbox" aria-label="Usuarios">
            {loading && !users && <li className="hint">Buscando…</li>}
            {users?.length === 0 && <li className="hint">No hay usuarios que coincidan.</li>}
            {users?.map((candidate) => (
              <li key={candidate.user_id} role="option" aria-selected={candidate.user_id === user?.user_id}>
                <button type="button" onClick={() => choose(candidate)}>
                  <span>{formatUser(candidate)}</span>
                  <span className="hint">{candidate.reviews} reseñas</span>
                </button>
              </li>
            ))}
          </ul>
          {user && (
            <button type="button" className="button button--ghost" onClick={() => choose(null)}>
              Quitar usuario
            </button>
          )}
        </div>
      )}
    </div>
  );
}

/** Language of the synopsis and reviews in the movie page; titles and the catalog stay as they are. */
function LanguagePicker() {
  const { lang, setLang } = useLanguage();
  return (
    <select
      className="language-picker"
      aria-label="Traducir el contenido del catálogo: sinopsis y reseñas"
      title="Traduce con IA la sinopsis y las reseñas de la ficha. Los menús no cambian de idioma"
      value={lang ?? ''}
      onChange={(event) => setLang(LANGUAGE_OPTIONS.find((option) => (option.value ?? '') === event.target.value)?.value ?? null)}
    >
      {LANGUAGE_OPTIONS.map((option) => (
        <option key={option.label} value={option.value ?? ''}>
          {option.label}
        </option>
      ))}
    </select>
  );
}

export function Header() {
  return (
    <header className="header">
      <Link to="/" className="header__logo">
        DCIC-Flix26
      </Link>
      <MovieSearch />
      <LanguagePicker />
      <UserPicker />
    </header>
  );
}
