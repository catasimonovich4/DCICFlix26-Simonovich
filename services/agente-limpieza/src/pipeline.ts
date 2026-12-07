import type { Db } from 'mongodb';
import { AuditLog } from './audit.js';
import { config } from './config.js';
import { GeminiClient } from './llm/gemini.js';
import { imputeRatings, type LlmStepStatus } from './llm/impute-ratings.js';
import { logger } from './logger.js';
import { applyFieldRules } from './rules/apply.js';
import { deduplicateMovies } from './rules/movies/deduplicate.js';
import { genresNormalized } from './rules/movies/genres-normalized.js';
import { imdbNormalized } from './rules/movies/imdb-normalized.js';
import { runtimeNormalized } from './rules/movies/runtime-normalized.js';
import { titleTrimmed } from './rules/movies/title-trimmed.js';
import { yearNormalized } from './rules/movies/year-normalized.js';
import { reviewAnonymized } from './rules/reviews/anonymized.js';
import { dateNormalized } from './rules/reviews/date-normalized.js';
import { ensureUniqueVoteIndex, resolveDuplicateVotes } from './rules/reviews/duplicate-votes.js';
import { cleanJunkComments } from './rules/reviews/junk-comment.js';
import { removeOrphanReviews } from './rules/reviews/orphans.js';
import { ratingNormalized } from './rules/reviews/rating-normalized.js';
import { ratingOutOfRange } from './rules/reviews/rating-out-of-range.js';
import type { FieldRule, MovieDoc, ReviewDoc } from './rules/types.js';
import { clearProgress, markProgress, markStep } from './system-state.js';

/** completa: first cleaning; solo_llm: only the pending LLM step; forzada: CLEANING_FORCE re-run. */
export type RunMode = 'completa' | 'solo_llm' | 'forzada';

interface StepReport {
  step: string;
  durationMs: number;
  changes: number;
}

const MOVIE_RULES: FieldRule<MovieDoc>[] = [titleTrimmed, yearNormalized, runtimeNormalized, genresNormalized, imdbNormalized];
const REVIEW_RULES: FieldRule<ReviewDoc>[] = [reviewAnonymized, ratingNormalized, ratingOutOfRange, dateNormalized];

class Run {
  readonly audit: AuditLog;
  readonly steps: StepReport[] = [];
  readonly startedAt = new Date();

  constructor(readonly db: Db) {
    this.audit = new AuditLog(db);
  }

  /** Times a step, writes its audit records and logs the outcome. */
  async step<T extends { changes: number }>(name: string, fn: () => Promise<T>): Promise<T> {
    await markProgress(this.db, { step: name, current: null, total: null });
    const start = performance.now();
    const result = await fn();
    await this.audit.flush();
    const durationMs = Math.round(performance.now() - start);
    this.steps.push({ step: name, durationMs, changes: result.changes });
    logger.info({ step: name, durationMs, changes: result.changes }, 'Cleaning step finished');
    return result;
  }

  get changes(): number {
    return this.steps.reduce((total, { changes }) => total + changes, 0);
  }
}

async function runRules(run: Run): Promise<void> {
  const { db, audit } = run;
  const moviesCollection = db.collection<MovieDoc>('movies');
  const reviewsCollection = db.collection<ReviewDoc>('reviews');

  let movies = await moviesCollection.find().toArray();
  await run.step('normalizar_peliculas', async () => ({
    changes: await applyFieldRules(moviesCollection, movies, MOVIE_RULES, 'movie', audit),
  }));
  ({ movies } = await run.step('deduplicar_peliculas', () => deduplicateMovies(db, movies, audit)));

  // Loaded after the merge so every movie_id already points at a surviving movie.
  let reviews = await reviewsCollection.find().toArray();
  await run.step('normalizar_resenas', async () => ({
    changes: await applyFieldRules(reviewsCollection, reviews, REVIEW_RULES, 'review', audit),
  }));
  ({ reviews } = await run.step('comentarios_basura', () => cleanJunkComments(db, reviews, audit)));
  const movieIds = new Set(movies.map(({ _id }) => _id.toHexString()));
  ({ reviews } = await run.step('resenas_huerfanas', () => removeOrphanReviews(db, reviews, movieIds, audit)));
  await run.step('votos_duplicados', async () => {
    const result = await resolveDuplicateVotes(db, reviews, audit);
    await ensureUniqueVoteIndex(db);
    return result;
  });
}

async function runLlm(run: Run, client: GeminiClient | null): Promise<LlmStepStatus> {
  const step = 'imputacion_llm';
  const { status } = await run.step(step, () =>
    imputeRatings(run.db, run.audit, client, config.llmBatchSize, (current, total) => markProgress(run.db, { step, current, total })),
  );
  return status;
}

async function createFinalIndexes(db: Db): Promise<void> {
  await Promise.all([
    // /api/audit/records filters by rule and/or entity and pages by _id.
    db.collection('audit_log').createIndex({ rule: 1, entity: 1, _id: 1 }),
    db.collection('audit_log').createIndex({ entity: 1, _id: 1 }),
    // Newest review lookup for the recommender's dataWatermark.
    db.collection('reviews').createIndex({ date: -1 }),
  ]);
}

/** audit_summary (docs/contratos.md): totals come from the whole audit_log, so later runs add up. */
async function saveSummary(run: Run, mode: RunMode, llm: LlmStepStatus | null, before: { movies: number; reviews: number }): Promise<void> {
  const { db } = run;
  const [totals, movies, reviews] = await Promise.all([
    db
      .collection('audit_log')
      .aggregate<{ _id: string; n: number }>([{ $group: { _id: '$rule', n: { $sum: 1 } } }])
      .toArray(),
    db.collection('movies').countDocuments(),
    db.collection('reviews').countDocuments(),
  ]);
  const finishedAt = new Date();
  await db.collection<{ _id: string }>('audit_summary').updateOne(
    { _id: 'global' },
    {
      $set: {
        totals: Object.fromEntries(totals.map(({ _id, n }) => [_id, n])),
        'movies.after': movies,
        'reviews.after': reviews,
        ...(mode === 'completa' && { 'movies.before': before.movies, 'reviews.before': before.reviews }),
        updatedAt: finishedAt,
      },
      $push: {
        runs: {
          $each: [
            {
              mode,
              startedAt: run.startedAt,
              finishedAt,
              durationMs: finishedAt.getTime() - run.startedAt.getTime(),
              changes: run.changes,
              llm,
              steps: run.steps,
            },
          ],
          $slice: -20,
        },
      },
    },
    { upsert: true },
  );
}

/**
 * Runs the cleaning for the given mode and returns how many documents it changed.
 * The rules always run before the LLM step; system_state.cleaning.steps tracks both.
 */
export async function runCleaning(db: Db, mode: RunMode): Promise<number> {
  const run = new Run(db);
  const before = {
    movies: await db.collection('movies').countDocuments(),
    reviews: await db.collection('reviews').countDocuments(),
  };
  const client = config.llmApiKey ? new GeminiClient(config.llmApiKey, config.llmModel, config.llmMinIntervalMs) : null;

  if (mode !== 'solo_llm') {
    await markStep(db, 'rules', 'en_progreso');
    await runRules(run);
    await markStep(db, 'rules', 'terminado');
  }

  // A forced re-run without a key leaves the LLM step's status as it was.
  let llm: LlmStepStatus | null = null;
  if (client || mode === 'completa') {
    await markStep(db, 'llm', 'en_progreso');
    llm = await runLlm(run, client);
    await markStep(db, 'llm', llm);
  }

  await createFinalIndexes(db);
  await saveSummary(run, mode, llm, before);
  await clearProgress(db);
  logger.info({ mode, llm, changes: run.changes, durationMs: Date.now() - run.startedAt.getTime() }, 'Cleaning run summary');
  return run.changes;
}
