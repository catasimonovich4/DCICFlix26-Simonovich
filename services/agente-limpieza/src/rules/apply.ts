import type { AnyBulkWriteOperation, Collection, Document } from 'mongodb';
import type { AuditLog, AuditRecord } from '../audit.js';
import { bulkWriteInChunks } from '../bulk.js';
import type { FieldRule, MovieDoc, ReviewDoc } from './types.js';

function setPath(doc: Document, path: string, value: unknown): void {
  const keys = path.split('.');
  const last = keys.pop()!;
  let target: Document = doc;
  for (const key of keys) {
    target = target[key] as Document;
  }
  target[last] = value;
}

/**
 * Runs the rules in order on each document (each rule sees the previous ones' output),
 * updates the in-memory copies and writes one $set per changed document.
 * Returns how many documents changed.
 */
export async function applyFieldRules<T extends MovieDoc | ReviewDoc>(
  collection: Collection<T>,
  docs: T[],
  rules: FieldRule<T>[],
  entity: AuditRecord['entity'],
  audit: AuditLog,
): Promise<number> {
  const operations: AnyBulkWriteOperation<T>[] = [];
  for (const doc of docs) {
    const set: Record<string, unknown> = {};
    for (const rule of rules) {
      const fix = rule.apply(doc);
      if (!fix) continue;
      for (const [path, value] of Object.entries(fix.set)) {
        setPath(doc, path, value);
        set[path] = value;
      }
      audit.record(entity, doc._id, rule.name, fix.before, fix.after);
    }
    if (Object.keys(set).length > 0) {
      operations.push({ updateOne: { filter: { _id: doc._id }, update: { $set: set } } } as AnyBulkWriteOperation<T>);
    }
  }
  await bulkWriteInChunks(collection, operations);
  return operations.length;
}
