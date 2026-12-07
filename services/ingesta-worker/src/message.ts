import { NEW_REVIEW } from './topology.js';

// Envelope and payload of `review.nueva` (docs/contratos.md).
export interface NewReview {
  id: string;
  occurredAt: Date;
  movieId: string;
  userId: string;
  rating: number;
  comment: string;
}

const MAX_COMMENT = 2000;
const USER_ID = /^usr_(\d{4})$/;
const OBJECT_ID = /^[0-9a-f]{24}$/i;

export class InvalidMessageError extends Error {}

function fail(reason: string): never {
  throw new InvalidMessageError(reason);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Parses and validates a message body; throws InvalidMessageError with the reason. */
export function parseNewReview(body: Buffer): NewReview {
  let envelope: unknown;
  try {
    envelope = JSON.parse(body.toString('utf8'));
  } catch {
    fail('body is not valid JSON');
  }
  if (!isRecord(envelope)) fail('envelope is not an object');
  const { id, type, version, occurredAt, payload } = envelope;
  if (typeof id !== 'string' || id === '') fail('missing id');
  if (type !== NEW_REVIEW) fail(`unexpected type ${String(type)}`);
  if (version !== 1) fail(`unsupported version ${String(version)}`);
  const occurred = typeof occurredAt === 'string' ? new Date(occurredAt) : null;
  if (!occurred || Number.isNaN(occurred.getTime())) fail('invalid occurredAt');
  if (!isRecord(payload)) fail('payload is not an object');

  const { movie_id, user_id, rating, comment } = payload;
  if (typeof movie_id !== 'string' || !OBJECT_ID.test(movie_id)) fail('invalid movie_id');
  const userMatch = typeof user_id === 'string' ? USER_ID.exec(user_id) : null;
  const userNumber = userMatch ? Number(userMatch[1]) : 0;
  if (userNumber < 1 || userNumber > 2000) fail('user_id outside usr_0001–usr_2000');
  if (typeof rating !== 'number' || !Number.isInteger(rating) || rating < 1 || rating > 5) fail('invalid rating');
  const text = typeof comment === 'string' ? comment.trim() : '';
  if (text.length === 0 || text.length > MAX_COMMENT) fail(`comment must have 1–${MAX_COMMENT} characters`);

  return { id, occurredAt: occurred, movieId: movie_id, userId: user_id as string, rating, comment: text };
}
