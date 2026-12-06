import type { Db } from 'mongodb';
import type { LlmStepStatus } from './llm/impute-ratings.js';

// Shape and write ownership are defined in docs/contratos.md.
export type RulesStepStatus = 'pendiente' | 'en_progreso' | 'terminado';
export type LlmStepState = 'pendiente' | 'en_progreso' | LlmStepStatus;

export interface CleaningState {
  status: 'en_progreso' | 'terminado';
  startedAt?: Date;
  finishedAt?: Date;
  steps?: { rules?: RulesStepStatus; llm?: LlmStepState };
}

interface SystemStateDoc {
  _id: 'global';
  phase?: 'curando' | 'indexando' | 'listo';
  cleaning?: CleaningState;
  updatedAt?: Date;
}

const STATE_ID = 'global';

function collection(db: Db) {
  return db.collection<SystemStateDoc>('system_state');
}

async function update(db: Db, set: Record<string, unknown>, unset?: Record<string, ''>): Promise<void> {
  await collection(db).updateOne(
    { _id: STATE_ID },
    { $set: { ...set, updatedAt: new Date() }, ...(unset && { $unset: unset }) },
    { upsert: true },
  );
}

export async function readCleaning(db: Db): Promise<CleaningState | null> {
  const state = await collection(db).findOne({ _id: STATE_ID });
  return state?.cleaning ?? null;
}

export async function markCleaningStarted(db: Db): Promise<void> {
  await update(
    db,
    {
      phase: 'curando',
      'cleaning.status': 'en_progreso',
      'cleaning.startedAt': new Date(),
      'cleaning.steps': { rules: 'pendiente', llm: 'pendiente' },
    },
    { 'cleaning.finishedAt': '' },
  );
}

export async function markStep(db: Db, step: 'rules', status: RulesStepStatus): Promise<void>;
export async function markStep(db: Db, step: 'llm', status: LlmStepState): Promise<void>;
export async function markStep(db: Db, step: 'rules' | 'llm', status: string): Promise<void> {
  await update(db, { [`cleaning.steps.${step}`]: status });
}

export async function markCleaningFinished(db: Db): Promise<void> {
  await update(db, { phase: 'indexando', 'cleaning.status': 'terminado', 'cleaning.finishedAt': new Date() });
}

/**
 * After a later run changed data (pending LLM step, forced run) the phase stays as it is so the
 * system remains usable; a new finishedAt makes the recommender retrain on its next start.
 */
export async function markCleaningDataChanged(db: Db): Promise<void> {
  await update(db, { 'cleaning.finishedAt': new Date() });
}
