import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { fetchStatus, type SystemStatus } from './api';

const POLL_INTERVAL_MS = 3_000;

export const NOT_READY_HINT = 'Disponible cuando el catálogo y las recomendaciones estén listos.';

interface SystemStatusValue {
  status: SystemStatus | null;
  /** The last request to the gateway failed; polling keeps going. */
  error: boolean;
  isReady: boolean;
  /** The first request settled (answer or failure): the splash screen can go. */
  settled: boolean;
}

const SystemStatusContext = createContext<SystemStatusValue | null>(null);

/** Single poller for /api/status shared by every screen; it stops once the phase is "listo". */
export function SystemStatusProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<SystemStatus | null>(null);
  const [error, setError] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    let timer: number | undefined;

    const poll = async () => {
      try {
        const next = await fetchStatus(controller.signal);
        setStatus(next);
        setError(false);
        if (next.phase === 'listo') return;
      } catch {
        if (controller.signal.aborted) return;
        setError(true);
      }
      timer = window.setTimeout(() => void poll(), POLL_INTERVAL_MS);
    };

    void poll();
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, []);

  const value = useMemo(
    () => ({ status, error, isReady: status?.phase === 'listo', settled: status !== null || error }),
    [status, error],
  );
  return <SystemStatusContext.Provider value={value}>{children}</SystemStatusContext.Provider>;
}

export function useSystemStatus(): SystemStatusValue {
  const value = useContext(SystemStatusContext);
  if (!value) {
    throw new Error('useSystemStatus must be used inside <SystemStatusProvider>');
  }
  return value;
}
