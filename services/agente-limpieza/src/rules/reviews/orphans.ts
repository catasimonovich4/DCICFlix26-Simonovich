import type { Db } from 'mongodb';
import type { AuditLog } from '../../audit.js';
import { bulkWriteInChunks } from '../../bulk.js';
import type { ReviewDoc } from '../types.js';

/** Deletes reviews whose movie_id is not in `movieIds`. Runs after the duplicate movies were merged. */
export async function removeOrphanReviews(
  db: Db,
  reviews: ReviewDoc[],
  movieIds: Set<string>,
  audit: AuditLog,
): Promise<{ reviews: ReviewDoc[]; changes: number }> {
  const orphans = reviews.filter((review) => !movieIds.has(review.movie_id.toHexString()));
  for (const review of orphans) {
    audit.record('review', review._id, 'orphan_review_removed', { movie_id: review.movie_id.toHexString() }, 'eliminada');
  }
  await bulkWriteInChunks(
    db.collection<ReviewDoc>('reviews'),
    orphans.map(({ _id }) => ({ deleteOne: { filter: { _id } } })),
  );
  const orphanSet = new Set(orphans);
  return { reviews: reviews.filter((review) => !orphanSet.has(review)), changes: orphans.length };
}
