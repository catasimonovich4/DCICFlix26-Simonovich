// Mirrors GET /api/status (docs/contratos.md). Dates arrive as ISO strings.
export type Phase = 'iniciando' | 'curando' | 'indexando' | 'listo';

export interface CleaningState {
  status: 'en_progreso' | 'terminado';
  startedAt?: string;
  finishedAt?: string;
  steps?: {
    rules?: 'pendiente' | 'en_progreso' | 'terminado';
    llm?: 'pendiente' | 'en_progreso' | 'terminado' | 'omitido' | 'fallido';
  };
}

export interface RecommenderState {
  status: 'esperando' | 'entrenando' | 'listo';
  trainedAt?: string;
  modelVersion?: string;
  dataWatermark?: string | null;
}

export interface SystemStatus {
  mongo: boolean;
  rabbitmq: boolean;
  counts: { movies: number | null; reviews: number | null };
  phase: Phase;
  cleaning: CleaningState | null;
  recommender: RecommenderState | null;
}

export async function fetchStatus(signal?: AbortSignal): Promise<SystemStatus> {
  const response = await fetch('/api/status', { signal });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`);
  }
  return (await response.json()) as SystemStatus;
}

// Mirror GET /api/audit/summary and GET /api/audit/records (docs/contratos.md).
export interface AuditStep {
  step: string;
  durationMs: number;
  changes: number;
}

export interface AuditRun {
  mode: 'completa' | 'solo_llm' | 'forzada';
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  changes: number;
  llm: 'terminado' | 'omitido' | 'fallido' | null;
  steps: AuditStep[];
}

export interface AuditSummary {
  totals: Record<string, number>;
  movies: { before?: number; after: number };
  reviews: { before?: number; after: number };
  runs: AuditRun[];
  updatedAt: string;
}

export interface AuditRecord {
  _id: string;
  entity: 'movie' | 'review';
  entityId: string;
  rule: string;
  before: unknown;
  after: unknown;
  reason: string | null;
  at: string;
}

export interface AuditRecordsPage {
  items: AuditRecord[];
  page: number;
  pageSize: number;
  total: number;
}

export interface AuditRecordsQuery {
  rule?: string;
  entity?: string;
  page: number;
}

/** null while the cleaning has not written its summary yet (404). */
export async function fetchAuditSummary(signal?: AbortSignal): Promise<AuditSummary | null> {
  const response = await fetch('/api/audit/summary', { signal });
  if (response.status === 404) return null;
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`);
  }
  return (await response.json()) as AuditSummary;
}

export async function fetchAuditRecords(query: AuditRecordsQuery, signal?: AbortSignal): Promise<AuditRecordsPage> {
  const params = new URLSearchParams({ page: String(query.page) });
  if (query.rule) params.set('rule', query.rule);
  if (query.entity) params.set('entity', query.entity);
  const response = await fetch(`/api/audit/records?${params}`, { signal });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`);
  }
  return (await response.json()) as AuditRecordsPage;
}
