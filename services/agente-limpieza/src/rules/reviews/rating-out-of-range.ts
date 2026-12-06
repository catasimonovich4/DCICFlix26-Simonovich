import type { FieldRule, ReviewDoc } from '../types.js';

export function isValidRating(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 5;
}

/** Ratings outside 1–5 become null so the LLM step can infer them from the comment. */
export const ratingOutOfRange: FieldRule<ReviewDoc> = {
  name: 'rating_out_of_range',
  apply(review) {
    if (review.rating === null || isValidRating(review.rating)) return null;
    return { set: { rating: null }, before: review.rating ?? null, after: null };
  },
};
