import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Link, NavLink, useLocation, useNavigate, useSearchParams } from 'react-router';
import type { UserSummary } from './api';
import { Avatar } from './components';
import { formatUser, useCurrentUser } from './current-user';
import { Logo } from './Logo';
import { useApi } from './use-api';
import './styles/header.css';

const SEARCH_DEBOUNCE_MS = 250;
const SOLID_AFTER_PX = 24;

function useDebounced(value: string): string {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = window.setTimeout(() => setDebounced(value), SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [value]);
  return debounced;
}

function MovieSearch({ onSearch }: { onSearch?: () => void }) {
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
    navigate(query ? `/explorar?search=${encodeURIComponent(query)}` : '/explorar');
    onSearch?.();
  };

  return (
    <form className="search" role="search" onSubmit={submit}>
      <span className="search__icon" aria-hidden="true">
        ⌕
      </span>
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

/** Pill with the chosen user's initials; the panel searches the users by id or name. */
export function UserPicker({ align = 'right' }: { align?: 'right' | 'center' }) {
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
    <div className={`user-picker user-picker--${align}`} ref={container}>
      <button
        type="button"
        className={user ? 'user-pill user-pill--set' : 'user-pill'}
        aria-expanded={open}
        aria-haspopup="listbox"
        aria-label={user ? `Usuario: ${formatUser(user)}. Cambiar usuario` : 'Elegí un usuario'}
        onClick={() => setOpen((value) => !value)}
      >
        {user ? <Avatar name={user.user_name ?? user.user_id} size="sm" /> : <span className="user-pill__empty" aria-hidden="true">👤</span>}
        <span className="user-pill__label">{user ? user.user_name ?? user.user_id : 'Elegí un usuario'}</span>
        <span className="user-pill__caret" aria-hidden="true">
          ▾
        </span>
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
                  <Avatar name={candidate.user_name ?? candidate.user_id} size="sm" />
                  <span className="user-picker__who">
                    <span>{candidate.user_name ?? candidate.user_id}</span>
                    <span className="hint">
                      {candidate.user_id} · {candidate.reviews} reseñas
                    </span>
                  </span>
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

function NavLinks({ onNavigate }: { onNavigate?: () => void }) {
  return (
    <nav className="nav" aria-label="Principal">
      <NavLink to="/" end onClick={onNavigate}>
        Inicio
      </NavLink>
      <NavLink to="/explorar" onClick={onNavigate}>
        Explorar
      </NavLink>
    </nav>
  );
}

export function Header() {
  const [solid, setSolid] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const location = useLocation();

  useEffect(() => {
    const update = () => setSolid(window.scrollY > SOLID_AFTER_PX);
    update();
    window.addEventListener('scroll', update, { passive: true });
    return () => window.removeEventListener('scroll', update);
  }, []);

  useEffect(() => setMenuOpen(false), [location.pathname, location.search]);

  return (
    <header className={`header${solid || menuOpen ? ' header--solid' : ''}`}>
      <div className="header__inner">
        <Link to="/explorar" className="header__logo" aria-label="DCIC-Flix26, ir a Explorar">
          <Logo variant="full" alt="" className="header__logo-full" />
          <Logo variant="icon" alt="" className="header__logo-icon" />
        </Link>
        <div className="header__desktop">
          <NavLinks />
          <MovieSearch />
        </div>
        <UserPicker />
        <button
          type="button"
          className="header__menu-button icon-button"
          aria-expanded={menuOpen}
          aria-controls="mobile-menu"
          aria-label={menuOpen ? 'Cerrar menú' : 'Abrir menú'}
          onClick={() => setMenuOpen((value) => !value)}
        >
          {menuOpen ? '✕' : '☰'}
        </button>
      </div>
      {menuOpen && (
        <div className="header__mobile" id="mobile-menu">
          <MovieSearch onSearch={() => setMenuOpen(false)} />
          <NavLinks onNavigate={() => setMenuOpen(false)} />
        </div>
      )}
    </header>
  );
}
