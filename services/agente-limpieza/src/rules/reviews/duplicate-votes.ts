import type { Db, ObjectId } from 'mongodb';
import type { AuditLog } from '../../audit.js';
import { bulkWriteInChunks } from '../../bulk.js';
import type { ReviewDoc } from '../types.js';

// Contract (docs/contratos.md): one review per identified user and movie; anonymous reviews
// (user_id null) are outside the index. The ingestion worker relies on it.
const UNIQUE_VOTE_INDEX = 'movie_id_1_user_id_1_unique';
// Non-unique index with the same keys created by dataset/mongo-init.sh.
const DATASET_VOTE_INDEX = 'movie_id_1_user_id_1';

function time(review: ReviewDoc): number {
  return review.date instanceof Date ? review.date.getTime() : -Infinity;
}

/** Newest date wins (null dates lose); ties go to the newest _id. */
function isNewer(a: ReviewDoc, b: ReviewDoc): boolean {
  if (time(a) !== time(b)) return time(a) > time(b);
  return a._id.toHexString() > b._id.toHexString();
}

export interface DiscardedVote {
  review: ReviewDoc;
  kept: ReviewDoc;
}

/**
 * Every vote of an identified user that loses to a newer one for the same movie. `movieOf` says
 * which movie a review counts for: its own, or the copy it is about to be merged into.
 */
export function findDuplicateVotes(reviews: ReviewDoc[], movieOf: (review: ReviewDoc) => ObjectId = (review) => review.movie_id): DiscardedVote[] {
  const latest = new Map<string, ReviewDoc>();
  const losers: { review: ReviewDoc; key: string }[] = [];
  for (const review of reviews) {
    if (typeof review.user_id !== 'string') continue;
    const key = `${movieOf(review).toHexString()}|${review.user_id}`;
    const current = latest.get(key);
    if (!current) {
      latest.set(key, review);
      continue;
    }
    const [winner, loser] = isNewer(review, current) ? [review, current] : [current, review];
    latest.set(key, winner);
    losers.push({ review: loser, key });
  }
  return losers.map(({ review, key }) => ({ review, kept: latest.get(key)! }));
}

/** Deletes the losing votes, each one audited with the review that was kept. */
export async function discardVotes(db: Db, audit: AuditLog, discarded: DiscardedVote[]): Promise<void> {
  for (const { review, kept } of discarded) {
    audit.record(
      'review',
      review._id,
      'duplicate_vote_resolved',
      { user_id: review.user_id, movie_id: review.movie_id.toHexString(), rating: review.rating ?? null, date: review.date ?? null },
      { keptReviewId: kept._id.toHexString() },
    );
  }
  await bulkWriteInChunks(
    db.collection<ReviewDoc>('reviews'),
    discarded.map(({ review }) => ({ deleteOne: { filter: { _id: review._id } } })),
  );
}

export async function resolveDuplicateVotes(db: Db, reviews: ReviewDoc[], audit: AuditLog): Promise<{ reviews: ReviewDoc[]; changes: number }> {
  const discarded = findDuplicateVotes(reviews);
  await discardVotes(db, audit, discarded);
  const removed = new Set(discarded.map(({ review }) => review));
  return { reviews: reviews.filter((review) => !removed.has(review)), changes: discarded.length };
}

/** Whether the unique vote index exists, that is, whether an earlier run already finished this step. */
export function hasUniqueVoteIndex(db: Db): Promise<boolean> {
  return db.collection('reviews').indexExists(UNIQUE_VOTE_INDEX);
}

/**
 * Creates the unique partial index before dropping the dataset's plain one, so an index on
 * {movie_id, user_id} always exists (the mongo healthcheck looks for it).
 */
export async function ensureUniqueVoteIndex(db: Db): Promise<void> {
  const reviews = db.collection('reviews');
  await reviews.createIndex(
    { movie_id: 1, user_id: 1 },
    { name: UNIQUE_VOTE_INDEX, unique: true, partialFilterExpression: { user_id: { $type: 'string' } } },
  );
  if (await reviews.indexExists(DATASET_VOTE_INDEX)) {
    await reviews.dropIndex(DATASET_VOTE_INDEX);
  }
}
