import type { FastifyPluginAsync } from 'fastify';
import type { Db } from 'mongodb';

// Collections written by agente-limpieza; shapes in docs/contratos.md. The gateway only reads.
const RULES = [
  'title_trimmed',
  'year_normalized',
  'runtime_normalized',
  'genres_normalized',
  'imdb_normalized',
  'movie_deduplicated',
  'title_from_duplicate',
  'review_anonymized',
  'rating_normalized',
  'rating_out_of_range',
  'date_normalized',
  'junk_comment',
  'orphan_review_removed',
  'duplicate_vote_resolved',
  'rating_imputed_llm',
  'rating_imputation_failed',
] as const;

const MAX_PAGE_SIZE = 50;

interface RecordsQuery {
  rule?: (typeof RULES)[number];
  entity?: 'movie' | 'review';
  page: number;
  pageSize: number;
}

const recordsQuerySchema = {
  type: 'object',
  properties: {
    rule: { type: 'string', enum: RULES },
    entity: { type: 'string', enum: ['movie', 'review'] },
    page: { type: 'integer', minimum: 1, default: 1 },
    pageSize: { type: 'integer', minimum: 1, maximum: MAX_PAGE_SIZE, default: MAX_PAGE_SIZE },
  },
  additionalProperties: false,
} as const;

const MONGO_DOWN = { error: 'mongo_unavailable', message: 'La base de datos no está disponible en este momento.' };

export const auditRoutes: FastifyPluginAsync<{ getDb: () => Db | null }> = async (app, { getDb }) => {
  app.get('/api/audit/summary', async (_request, reply) => {
    const db = getDb();
    if (!db) return reply.code(503).send(MONGO_DOWN);
    const summary = await db.collection<{ _id: string }>('audit_summary').findOne({ _id: 'global' }, { projection: { _id: 0 } });
    if (!summary) {
      return reply.code(404).send({ error: 'no_summary', message: 'Todavía no hay una auditoría de limpieza.' });
    }
    return summary;
  });

  app.get<{ Querystring: RecordsQuery }>('/api/audit/records', { schema: { querystring: recordsQuerySchema } }, async (request, reply) => {
    const db = getDb();
    if (!db) return reply.code(503).send(MONGO_DOWN);
    const { rule, entity, page, pageSize } = request.query;
    const filter = { ...(rule && { rule }), ...(entity && { entity }) };
    const collection = db.collection('audit_log');
    const [items, total] = await Promise.all([
      collection
        .find(filter)
        .sort({ _id: 1 })
        .skip((page - 1) * pageSize)
        .limit(pageSize)
        .toArray(),
      collection.countDocuments(filter),
    ]);
    return { items, page, pageSize, total };
  });
};
