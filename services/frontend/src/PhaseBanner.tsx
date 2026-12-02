import type { Phase } from './api';
import { useSystemStatus } from './system-status';

const MESSAGES: Record<Phase, string | null> = {
  iniciando: 'Estamos curando el catálogo…',
  curando: 'Estamos curando el catálogo…',
  indexando: 'Preparando recomendaciones…',
  listo: null,
};

export function PhaseBanner() {
  const { status } = useSystemStatus();
  const message = MESSAGES[status?.phase ?? 'iniciando'];
  if (!message) return null;
  return (
    <div className="banner" role="status">
      <span className="banner__spinner" aria-hidden="true" />
      {message}
    </div>
  );
}
