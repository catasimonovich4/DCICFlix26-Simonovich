import type { Document, ObjectId } from 'mongodb';

// Rule names are part of the audit_log contract (docs/contratos.md).
export type MovieRuleName =
  | 'title_trimmed'
  | 'year_normalized'
  | 'runtime_normalized'
  | 'genres_normalized'
  | 'imdb_normalized'
  | 'movie_deduplicated'
  | 'title_from_duplicate';

export type ReviewRuleName =
  | 'review_anonymized'
  | 'rating_normalized'
  | 'rating_out_of_range'
  | 'date_normalized'
  | 'junk_comment'
  | 'orphan_review_removed'
  | 'duplicate_vote_resolved'
  | 'rating_imputed_llm'
  | 'rating_imputation_failed';

export type RuleName = MovieRuleName | ReviewRuleName;

export interface MovieDoc extends Document {
  _id: ObjectId;
}

export interface ReviewDoc extends Document {
  _id: ObjectId;
  movie_id: ObjectId;
}

/** Correction proposed by a per-document rule: `set` holds the $set fields (dotted paths allowed). */
export interface Fix {
  set: Record<string, unknown>;
  before: unknown;
  after: unknown;
}

export interface FieldRule<T> {
  name: RuleName;
  apply(doc: T): Fix | null;
}
