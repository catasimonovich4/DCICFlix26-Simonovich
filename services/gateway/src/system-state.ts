import type { Db } from 'mongodb';

// Shape and write ownership are defined in docs/contratos.md; the gateway only reads.
export type Phase = 'iniciando' | 'curando' | 'indexando' | 'listo';

export interface CleaningState {
  status: 'en_progreso' | 'terminado';
  startedAt?: Date;
  finishedAt?: Date;
  steps?: {
    rules?: 'pendiente' | 'en_progreso' | 'terminado';
    llm?: 'pendiente' | 'en_progreso' | 'terminado' | 'omitido' | 'fallido';
  };
  progress?: { step: string; current: number | null; total: number | null };
}

export interface RecommenderState {
  status: 'esperando' | 'entrenando' | 'listo';
  trainedAt?: Date;
  modelVersion?: string;
  dataWatermark?: Date | null;
}

export interface SystemState {
  phase: Phase;
  cleaning: CleaningState | null;
  recommender: RecommenderState | null;
}

interface SystemStateDoc {
  _id: 'global';
  phase?: Exclude<Phase, 'iniciando'>;
  cleaning?: CleaningState;
  recommender?: RecommenderState;
}

export const UNKNOWN_STATE: SystemState = { phase: 'iniciando', cleaning: null, recommender: null };

export async function readSystemState(db: Db): Promise<SystemState> {
  const doc = await db.collection<SystemStateDoc>('system_state').findOne({ _id: 'global' });
  return {
    phase: doc?.phase ?? 'iniciando',
    cleaning: doc?.cleaning ?? null,
    recommender: doc?.recommender ?? null,
  };
}
