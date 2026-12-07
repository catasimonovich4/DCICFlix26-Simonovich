import { ObjectId, type Db } from 'mongodb';
import { InvalidMessageError, type NewReview } from './message.js';

interface ReviewDoc {
  movie_id: ObjectId;
  user_id: string | null;
  user_name?: string | null;
}

/**
 * Upserts the vote of a user on a movie: the partial unique index { movie_id, user_id }
 * allows one review per identified user, so a new vote replaces the previous one.
 * `createdAt` (now) is what the recommender uses to detect new reviews.
 */
export async function persistReview(db: Db, review: NewReview): Promise<'inserted' | 'replaced'> {
  const movieId = new ObjectId(review.movieId);
  const reviews = db.collection<ReviewDoc>('reviews');
  const [movie, previous] = await Promise.all([
    db.collection('movies').findOne({ _id: movieId }, { projection: { _id: 1 } }),
    reviews.findOne({ user_id: review.userId, user_name: { $type: 'string' } }, { projection: { user_name: 1 } }),
  ]);
  if (!movie) throw new InvalidMessageError('movie does not exist');

  const result = await reviews.updateOne(
    { movie_id: movieId, user_id: review.userId },
    {
      $set: {
        user_name: previous?.user_name ?? null,
        rating: review.rating,
        comment: review.comment,
        date: review.occurredAt,
        createdAt: new Date(),
        rating_imputed: false,
      },
    },
    { upsert: true },
  );
  return result.upsertedCount === 1 ? 'inserted' : 'replaced';
}
