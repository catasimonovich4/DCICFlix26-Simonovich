// Mirrors GET /api/status (docs/contratos.md). Dates arrive as ISO strings.
export type Phase = 'iniciando' | 'curando' | 'indexando' | 'listo';

export interface CleaningState {
  status: 'en_progreso' | 'terminado';
  startedAt?: string;
  finishedAt?: string;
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
