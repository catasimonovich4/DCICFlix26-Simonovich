import { ObjectId, type Db } from 'mongodb';
import { vi } from 'vitest';
import { AuditLog } from '../src/audit.js';
import type { MovieDoc, ReviewDoc } from '../src/rules/types.js';

export function movie(fields: Record<string, unknown> = {}): MovieDoc {
  return { _id: new ObjectId(), ...fields } as MovieDoc;
}

export function review(fields: Record<string, unknown> = {}): ReviewDoc {
  return { _id: new ObjectId(), movie_id: new ObjectId(), ...fields } as ReviewDoc;
}

/**
 * In-memory stand-in for the few Db methods the rules use. `bulkWrite` records the operations
 * per collection; `aggregate`, `find`, `deleteMany` and `indexExists` answer with the canned results.
 */
export function fakeDb(results: { aggregate?: unknown[]; find?: unknown[]; indexes?: string[] } = {}) {
  const writes = new Map<string, unknown[]>();
  const collection = vi.fn((name: string) => ({
    bulkWrite: vi.fn(async (operations: unknown[]) => {
      writes.set(name, [...(writes.get(name) ?? []), ...operations]);
    }),
    aggregate: () => ({ toArray: async () => results.aggregate ?? [] }),
    find: () => ({ toArray: async () => results.find ?? [] }),
    deleteMany: vi.fn(async () => ({ deletedCount: 0 })),
    insertMany: vi.fn(async () => ({})),
    indexExists: async (name: string) => (results.indexes ?? []).includes(name),
  }));
  return { db: { collection } as unknown as Db, writes };
}

export function auditLog(db: Db = fakeDb().db): AuditLog {
  return new AuditLog(db);
}
