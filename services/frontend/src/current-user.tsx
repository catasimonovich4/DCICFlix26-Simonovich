import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from 'react';
import type { UserSummary } from './api';

const STORAGE_KEY = 'dcic-flix.user';

export type SelectedUser = Pick<UserSummary, 'user_id' | 'user_name'>;

interface CurrentUserValue {
  user: SelectedUser | null;
  setUser: (user: SelectedUser | null) => void;
}

const CurrentUserContext = createContext<CurrentUserValue | null>(null);

// localStorage can throw (private mode, disabled storage): the choice then lasts only for the session.
function readStored(): SelectedUser | null {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    const parsed = raw ? (JSON.parse(raw) as SelectedUser) : null;
    return parsed && typeof parsed.user_id === 'string' ? parsed : null;
  } catch {
    return null;
  }
}

function store(user: SelectedUser | null): void {
  try {
    if (user) window.localStorage.setItem(STORAGE_KEY, JSON.stringify(user));
    else window.localStorage.removeItem(STORAGE_KEY);
  } catch {
    // Not persisted; the in-memory selection still works.
  }
}

export function formatUser(user: SelectedUser): string {
  return user.user_name ? `${user.user_id} — ${user.user_name}` : user.user_id;
}

export function CurrentUserProvider({ children }: { children: ReactNode }) {
  const [user, setUserState] = useState<SelectedUser | null>(readStored);
  const setUser = useCallback((next: SelectedUser | null) => {
    store(next);
    setUserState(next);
  }, []);
  const value = useMemo(() => ({ user, setUser }), [user, setUser]);
  return <CurrentUserContext.Provider value={value}>{children}</CurrentUserContext.Provider>;
}

export function useCurrentUser(): CurrentUserValue {
  const value = useContext(CurrentUserContext);
  if (!value) throw new Error('useCurrentUser must be used inside <CurrentUserProvider>');
  return value;
}
