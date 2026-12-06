import type { AnyBulkWriteOperation, Db, ObjectId } from 'mongodb';
import type { AuditLog } from '../../audit.js';
import { bulkWriteInChunks } from '../../bulk.js';
import type { MovieDoc, ReviewDoc } from '../types.js';

function duplicateKey(movie: MovieDoc): string {
  const title = typeof movie.title === 'string' ? movie.title.toLowerCase() : '';
  const directors: unknown = movie.directors;
  const firstDirector = Array.isArray(directors) && typeof directors[0] === 'string' ? directors[0].trim().toLowerCase() : '';
  return JSON.stringify([title, movie.year ?? null, firstDirector]);
}

function isFilled(value: unknown): boolean {
  if (value === null || value === undefined || value === '') return false;
  return !Array.isArray(value) || value.length > 0;
}

function filledFields(movie: MovieDoc): number {
  return Object.values(movie).filter(isFilled).length;
}

/** Most filled fields wins; ties go to the oldest _id so the choice is deterministic. */
function pickWinner(copies: MovieDoc[]): MovieDoc {
  return copies.reduce((best, movie) => {
    const diff = filledFields(movie) - filledFields(best);
    if (diff !== 0) return diff > 0 ? movie : best;
    return movie._id.toHexString() < best._id.toHexString() ? movie : best;
  });
}

/**
 * Merges copies of the same movie (normalized title + year + first director). Reviews of the
 * losing copies are moved to the winner before the losers are deleted.
 * Expects the movies already normalized by the step 1 rules; returns the surviving movies.
 */
export async function deduplicateMovies(db: Db, movies: MovieDoc[], audit: AuditLog): Promise<{ movies: MovieDoc[]; changes: number }> {
  const groups = new Map<string, MovieDoc[]>();
  for (const movie of movies) {
    const key = duplicateKey(movie);
    const group = groups.get(key);
    if (group) group.push(movie);
    else groups.set(key, [movie]);
  }

  const losers = new Map<string, ObjectId>();
  const winnerOf = new Map<string, ObjectId>();
  for (const copies of groups.values()) {
    if (copies.length < 2) continue;
    const winner = pickWinner(copies);
    for (const copy of copies) {
      if (copy === winner) continue;
      losers.set(copy._id.toHexString(), copy._id);
      winnerOf.set(copy._id.toHexString(), winner._id);
    }
  }
  if (losers.size === 0) return { movies, changes: 0 };

  const loserIds = [...losers.values()];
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
  for (const [hex, loserId] of losers) {
    const winnerId = winnerOf.get(hex)!;
    const reviewsReassigned = reviewCounts.get(hex) ?? 0;
    if (reviewsReassigned > 0) {
      reassignments.push({ updateMany: { filter: { movie_id: loserId }, update: { $set: { movie_id: winnerId } } } });
    }
    audit.record('movie', loserId, 'movie_deduplicated', { movieId: hex }, { winnerId: winnerId.toHexString(), reviewsReassigned });
  }
  await bulkWriteInChunks(db.collection<ReviewDoc>('reviews'), reassignments);
  await bulkWriteInChunks(
    db.collection<MovieDoc>('movies'),
    loserIds.map((_id) => ({ deleteOne: { filter: { _id } } })),
  );

  return { movies: movies.filter((movie) => !losers.has(movie._id.toHexString())), changes: losers.size };
}
