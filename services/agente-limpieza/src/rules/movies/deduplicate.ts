import type { AnyBulkWriteOperation, Db, ObjectId } from 'mongodb';
import type { AuditLog } from '../../audit.js';
import { bulkWriteInChunks } from '../../bulk.js';
import { discardVotes, findDuplicateVotes, hasUniqueVoteIndex } from '../reviews/duplicate-votes.js';
import type { MovieDoc, ReviewDoc } from '../types.js';

// "Cross of Iron, The" is read as "The Cross of Iron".
const TRAILING_ARTICLE = /^(.+),\s*(the|a|an)$/;
const LEADING_ARTICLE = /^(?:the|a|an) (?=\S)/;
const LEADING_ARTICLE_ANY_CASE = /^(?:the|a|an)\s/i;

/**
 * Title as the deduplication compares it: lowercase, no accents, no punctuation, single spaces
 * and no leading English article. Exact match only: a fuzzy comparison would merge sequels and
 * companion films such as "Nymphomaniac: Vol. I" / "Vol. II" (README, section 4).
 */
export function normalizeTitle(title: unknown): string {
  if (typeof title !== 'string') return '';
  const text = title
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .trim()
    .replace(TRAILING_ARTICLE, '$2 $1')
    .replace(/[\p{P}\p{S}]/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
  return text.replace(LEADING_ARTICLE, '');
}

/** Normalized title + year + first director. */
export function duplicateKey(movie: MovieDoc): string {
  const directors: unknown = movie.directors;
  const firstDirector = Array.isArray(directors) && typeof directors[0] === 'string' ? directors[0].trim().toLowerCase() : '';
  return JSON.stringify([normalizeTitle(movie.title), movie.year ?? null, firstDirector]);
}

function isFilled(value: unknown): boolean {
  if (value === null || value === undefined || value === '') return false;
  return !Array.isArray(value) || value.length > 0;
}

function filledFields(movie: MovieDoc): number {
  return Object.values(movie).filter(isFilled).length;
}

/** Most filled fields wins; ties go to the oldest _id so the choice is deterministic. */
export function pickWinner(copies: MovieDoc[]): MovieDoc {
  return copies.reduce((best, movie) => {
    const diff = filledFields(movie) - filledFields(best);
    if (diff !== 0) return diff > 0 ? movie : best;
    return movie._id.toHexString() < best._id.toHexString() ? movie : best;
  });
}

/** Mixed case (neither all lower nor all upper) weighs more than a leading article. */
function titleQuality(title: string): number {
  const mixedCase = title !== title.toLowerCase() && title !== title.toUpperCase() ? 2 : 0;
  const article = LEADING_ARTICLE_ANY_CASE.test(title) ? 1 : 0;
  return mixedCase + article;
}

/**
 * The best-written title among the copies: "The Cross of Iron" over "Cross of Iron" over
 * "cross of iron". On a tie the winner keeps its own title.
 */
export function pickTitle(winner: MovieDoc, copies: MovieDoc[]): unknown {
  let best = winner.title;
  for (const { title } of copies) {
    if (typeof title !== 'string') continue;
    if (typeof best !== 'string' || titleQuality(title) > titleQuality(best)) best = title;
  }
  return best;
}

export interface MergePlan {
  winner: MovieDoc;
  losers: MovieDoc[];
  /** Title the winner ends up with (its own unless another copy has a better-written one). */
  title: unknown;
}

/** Groups the movies by duplicateKey and decides, for each group with copies, what survives. */
export function planMerges(movies: MovieDoc[]): MergePlan[] {
  const groups = new Map<string, MovieDoc[]>();
  for (const movie of movies) {
    const key = duplicateKey(movie);
    const group = groups.get(key);
    if (group) group.push(movie);
    else groups.set(key, [movie]);
  }
  const plans: MergePlan[] = [];
  for (const copies of groups.values()) {
    if (copies.length < 2) continue;
    const winner = pickWinner(copies);
    plans.push({ winner, losers: copies.filter((copy) => copy !== winner), title: pickTitle(winner, copies) });
  }
  return plans;
}

/**
 * On a forced run the unique vote index already exists, and moving the reviews of a losing copy
 * onto the winner would break it where one user voted for two copies of the group. Those votes are
 * resolved first with the duplicate-vote rule (newest wins, audited). On the first run there is no
 * index yet: the duplicate-vote step resolves them later, once the dates are normalized.
 */
async function resolveMergeCollisions(db: Db, plans: MergePlan[], audit: AuditLog): Promise<number> {
  if (!(await hasUniqueVoteIndex(db))) return 0;
  const target = new Map<string, ObjectId>();
  const copies: ObjectId[] = [];
  for (const { winner, losers } of plans) {
    for (const { _id } of [winner, ...losers]) {
      target.set(_id.toHexString(), winner._id);
      copies.push(_id);
    }
  }
  const reviews = await db
    .collection<ReviewDoc>('reviews')
    .find({ movie_id: { $in: copies }, user_id: { $type: 'string' } })
    .toArray();
  const discarded = findDuplicateVotes(reviews, (review) => target.get(review.movie_id.toHexString()) ?? review.movie_id);
  await discardVotes(db, audit, discarded);
  return discarded.length;
}

/**
 * Merges copies of the same movie. Reviews of the losing copies are moved to the winner before
 * the losers are deleted, and the winner takes the best-written title of the group.
 * Expects the movies already normalized by the step 1 rules; returns the surviving movies.
 */
export async function deduplicateMovies(db: Db, movies: MovieDoc[], audit: AuditLog): Promise<{ movies: MovieDoc[]; changes: number }> {
  const plans = planMerges(movies);
  if (plans.length === 0) return { movies, changes: 0 };

  const votesResolved = await resolveMergeCollisions(db, plans, audit);
  const loserIds = plans.flatMap(({ losers }) => losers.map(({ _id }) => _id));
  const reviewCounts = new Map<string, number>(
    (
      await db
        .collection<ReviewDoc>('reviews')
        .aggregate<{ _id: ObjectId; n: number }>([
          { $match: { movie_id: { $in: loserIds } } },
          { $group: { _id: '$movie_id', n: { $sum: 1 } } },
        ])
        .toArray()
    ).map(({ _id, n }) => [_id.toHexString(), n]),
  );

  const reassignments: AnyBulkWriteOperation<ReviewDoc>[] = [];
  const retitles: AnyBulkWriteOperation<MovieDoc>[] = [];
  for (const { winner, losers, title } of plans) {
    for (const { _id: loserId } of losers) {
      const hex = loserId.toHexString();
      const reviewsReassigned = reviewCounts.get(hex) ?? 0;
      if (reviewsReassigned > 0) {
        reassignments.push({ updateMany: { filter: { movie_id: loserId }, update: { $set: { movie_id: winner._id } } } });
      }
      audit.record('movie', loserId, 'movie_deduplicated', { movieId: hex }, { winnerId: winner._id.toHexString(), reviewsReassigned });
    }
    if (title !== winner.title) {
      audit.record('movie', winner._id, 'title_from_duplicate', winner.title ?? null, title);
      retitles.push({ updateOne: { filter: { _id: winner._id }, update: { $set: { title } } } });
      winner.title = title;
    }
  }
  await bulkWriteInChunks(db.collection<ReviewDoc>('reviews'), reassignments);
  await bulkWriteInChunks(db.collection<MovieDoc>('movies'), [
    ...retitles,
    ...loserIds.map((_id): AnyBulkWriteOperation<MovieDoc> => ({ deleteOne: { filter: { _id } } })),
  ]);

  const removed = new Set(loserIds.map((id) => id.toHexString()));
  return {
    movies: movies.filter((movie) => !removed.has(movie._id.toHexString())),
    changes: votesResolved + loserIds.length + retitles.length,
  };
}
