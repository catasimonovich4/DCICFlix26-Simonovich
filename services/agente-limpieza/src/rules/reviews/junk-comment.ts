import type { AnyBulkWriteOperation, Db } from 'mongodb';
import type { AuditLog } from '../../audit.js';
import { bulkWriteInChunks } from '../../bulk.js';
import type { ReviewDoc } from '../types.js';
import { isValidRating } from './rating-out-of-range.js';

// The prompt's list plus two placeholders seen in the dataset: "no comment" (94) and the
// keyboard mash "asdfghjkl" (85). Short real opinions such as "ok", "good" or "nice" stay.
const JUNK_WORDS = new Set(['none', 'test', 'asdf', 'idk', 'n/a', 'null', 'no comment', 'asdfghjkl']);
const ONLY_PUNCTUATION = /^[\p{P}\p{S}\s]+$/u;
const ONLY_DIGITS = /^\d+$/;

export function isJunkComment(comment: unknown): boolean {
  if (typeof comment !== 'string') return false;
  const text = comment.trim();
  return text === '' || ONLY_PUNCTUATION.test(text) || ONLY_DIGITS.test(text) || JUNK_WORDS.has(text.toLowerCase());
}

/**
 * With a valid rating the review stays and only the comment is dropped; without a rating there
 * is nothing left to keep, so the review is deleted. Unrated reviews with a real comment are
 * left for the LLM step. Returns the reviews that remain.
 */
export async function cleanJunkComments(db: Db, reviews: ReviewDoc[], audit: AuditLog): Promise<{ reviews: ReviewDoc[]; changes: number }> {
  const operations: AnyBulkWriteOperation<ReviewDoc>[] = [];
  const kept: ReviewDoc[] = [];
  for (const review of reviews) {
    if (!isJunkComment(review.comment)) {
      kept.push(review);
    } else if (isValidRating(review.rating)) {
      audit.record('review', review._id, 'junk_comment', { comment: review.comment }, { comment: null });
      operations.push({ updateOne: { filter: { _id: review._id }, update: { $set: { comment: null } } } });
      review.comment = null;
      kept.push(review);
    } else {
      audit.record('review', review._id, 'junk_comment', { comment: review.comment, rating: review.rating ?? null }, 'eliminada');
      operations.push({ deleteOne: { filter: { _id: review._id } } });
    }
  }
  await bulkWriteInChunks(db.collection<ReviewDoc>('reviews'), operations);
  return { reviews: kept, changes: operations.length };
}
