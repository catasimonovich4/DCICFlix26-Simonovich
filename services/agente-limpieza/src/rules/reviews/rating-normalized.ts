import type { FieldRule, ReviewDoc } from '../types.js';

export const ratingNormalized: FieldRule<ReviewDoc> = {
  name: 'rating_normalized',
  apply(review) {
    if (typeof review.rating !== 'string') return null;
    const trimmed = review.rating.trim();
    // Non-numeric text becomes null here; rating_out_of_range then has nothing left to fix.
    const rating = /^-?\d+$/.test(trimmed) ? Number(trimmed) : null;
    return { set: { rating }, before: review.rating, after: rating };
  },
};
