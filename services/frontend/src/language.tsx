import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { ApiError, postTranslate, type TargetLang, type TranslatedText } from './api';

const STORAGE_KEY = 'dcic-flix.lang';

export const LANGUAGE_OPTIONS: { value: TargetLang | null; label: string }[] = [
  { value: null, label: 'Original' },
  { value: 'es', label: 'Español' },
  { value: 'pt', label: 'Português' },
  { value: 'fr', label: 'Français' },
  { value: 'it', label: 'Italiano' },
];

const isTargetLang = (value: unknown): value is TargetLang =>
  LANGUAGE_OPTIONS.some((option) => option.value !== null && option.value === value);

interface LanguageValue {
  /** null = original texts (English), nothing is translated. */
  lang: TargetLang | null;
  setLang: (lang: TargetLang | null) => void;
}

const LanguageContext = createContext<LanguageValue | null>(null);

// localStorage can throw (private mode, disabled storage): the choice then lasts only for the session.
function readStored(): TargetLang | null {
  try {
    const stored = window.localStorage.getItem(STORAGE_KEY);
    return isTargetLang(stored) ? stored : null;
  } catch {
    return null;
  }
}

function store(lang: TargetLang | null): void {
  try {
    if (lang) window.localStorage.setItem(STORAGE_KEY, lang);
    else window.localStorage.removeItem(STORAGE_KEY);
  } catch {
    // Not persisted; the in-memory choice still works.
  }
}

export function LanguageProvider({ children }: { children: ReactNode }) {
  const [lang, setLangState] = useState<TargetLang | null>(readStored);
  const setLang = useCallback((next: TargetLang | null) => {
    store(next);
    setLangState(next);
  }, []);
  const value = useMemo(() => ({ lang, setLang }), [lang, setLang]);
  return <LanguageContext.Provider value={value}>{children}</LanguageContext.Provider>;
}

export function useLanguage(): LanguageValue {
  const value = useContext(LanguageContext);
  if (!value) throw new Error('useLanguage must be used inside <LanguageProvider>');
  return value;
}

export type TranslationStatus = 'off' | 'loading' | 'ready' | 'error';

export interface Translations {
  status: TranslationStatus;
  texts: ReadonlyMap<string, TranslatedText>;
  /** Why the translation failed, as the gateway reports it (`no_api_key`, `quota_exhausted`…). */
  reason?: string | null;
}

const FAILURE_MESSAGES: Record<string, string> = {
  no_api_key: 'Traducción no disponible: falta configurar la clave del LLM',
  quota_exhausted: 'Se alcanzó el límite diario de traducciones, probá más tarde',
  rate_limited: 'Demasiadas traducciones seguidas, probá de nuevo en un minuto',
  local_model_loading: 'El modelo local se está descargando, probá en unos minutos',
};

export function translationFailureMessage(reason: string | null | undefined): string {
  return (reason && FAILURE_MESSAGES[reason]) ?? 'Traducción no disponible en este momento';
}

const NO_TEXTS: ReadonlyMap<string, TranslatedText> = new Map();

/**
 * Translates `keys` (null = not ready to ask yet) into the chosen language with one request per
 * set of keys. The gateway resolves each key to its text; caching happens in asistente-ia.
 */
export function useTranslations(keys: string[] | null): Translations {
  const { lang } = useLanguage();
  const [state, setState] = useState<Translations>({ status: 'off', texts: NO_TEXTS });
  // A string dependency: a new array with the same keys must not trigger another request.
  const signature = lang && keys?.length ? `${lang}|${keys.join(',')}` : null;

  useEffect(() => {
    if (!signature) {
      setState({ status: 'off', texts: NO_TEXTS });
      return;
    }
    const [target, list] = signature.split('|') as [TargetLang, string];
    const controller = new AbortController();
    setState({ status: 'loading', texts: NO_TEXTS });
    postTranslate(target, list.split(','), controller.signal)
      .then((items) => setState({ status: 'ready', texts: new Map(items.map((item) => [item.key, item])) }))
      .catch((err: unknown) => {
        if (!controller.signal.aborted)
          setState({ status: 'error', texts: NO_TEXTS, reason: err instanceof ApiError ? err.reason : null });
      });
    return () => controller.abort();
  }, [signature]);

  return state;
}
