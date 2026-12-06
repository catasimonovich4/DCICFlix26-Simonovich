import type { FieldRule, ReviewDoc } from '../types.js';

// Identified users are usr_0001 … usr_2000; anything else ("", usr_0000, …) is an anonymous review.
const IDENTIFIED_USER = /^usr_(\d{4})$/;
const MAX_USER = 2000;

export function isIdentifiedUser(userId: unknown): userId is string {
  if (typeof userId !== 'string') return false;
  const match = IDENTIFIED_USER.exec(userId);
  return match !== null && Number(match[1]) >= 1 && Number(match[1]) <= MAX_USER;
}

export const reviewAnonymized: FieldRule<ReviewDoc> = {
  name: 'review_anonymized',
  apply(review) {
    if (isIdentifiedUser(review.user_id)) return null;
    if (review.user_id === null && review.anonymous === true) return null;
    return {
      set: { user_id: null, anonymous: true },
      before: { user_id: review.user_id ?? null },
      after: { user_id: null, anonymous: true },
    };
  },
};
