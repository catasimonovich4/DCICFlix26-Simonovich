import type { Db } from 'mongodb';

// Shape and write ownership are defined in docs/contratos.md.
interface SystemStateDoc {
  _id: 'global';
  phase?: 'curando' | 'indexando' | 'listo';
  cleaning?: { status: 'en_progreso' | 'terminado'; startedAt?: Date; finishedAt?: Date };
}

const STATE_ID = 'global';

function collection(db: Db) {
  return db.collection<SystemStateDoc>('system_state');
}

export async function isCleaningFinished(db: Db): Promise<boolean> {
  const state = await collection(db).findOne({ _id: STATE_ID });
  return state?.cleaning?.status === 'terminado';
}

export async function markCleaningStarted(db: Db): Promise<void> {
  const now = new Date();
  await collection(db).updateOne(
    { _id: STATE_ID },
    {
      $set: {
        phase: 'curando',
        'cleaning.status': 'en_progreso',
        'cleaning.startedAt': now,
        updatedAt: now,
      },
      $unset: { 'cleaning.finishedAt': '' },
    },
    { upsert: true },
  );
}

export async function markCleaningFinished(db: Db): Promise<void> {
  const now = new Date();
  await collection(db).updateOne(
    { _id: STATE_ID },
    {
      $set: {
        phase: 'indexando',
        'cleaning.status': 'terminado',
        'cleaning.finishedAt': now,
        updatedAt: now,
      },
    },
    { upsert: true },
  );
}
