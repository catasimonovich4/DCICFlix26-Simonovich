import type { Db, ObjectId } from 'mongodb';
import type { RuleName } from './rules/types.js';

// Shapes defined in docs/contratos.md (audit_log, audit_summary).
export interface AuditRecord {
  entity: 'movie' | 'review';
  entityId: string;
  rule: RuleName;
  before: unknown;
  after: unknown;
  reason: string | null;
  at: Date;
}

const INSERT_BATCH_SIZE = 1_000;

/** Buffers audit records and inserts them in batches; also counts this run's records per rule. */
export class AuditLog {
  private buffer: AuditRecord[] = [];
  readonly counts = new Map<RuleName, number>();

  constructor(private readonly db: Db) {}

  record(entity: AuditRecord['entity'], id: ObjectId, rule: RuleName, before: unknown, after: unknown, reason: string | null = null): void {
    this.buffer.push({ entity, entityId: id.toHexString(), rule, before, after, reason, at: new Date() });
    this.counts.set(rule, (this.counts.get(rule) ?? 0) + 1);
  }

  async flush(): Promise<void> {
    while (this.buffer.length > 0) {
      const batch = this.buffer.splice(0, INSERT_BATCH_SIZE);
      await this.db.collection<AuditRecord>('audit_log').insertMany(batch, { ordered: false });
    }
  }
}
