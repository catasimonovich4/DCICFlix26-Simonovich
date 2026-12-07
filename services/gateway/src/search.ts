import type { Db, ObjectId } from 'mongodb';
import { readSystemState } from './system-state.js';

// In-memory search over the catalog (rationale and numbers in docs/contratos.md): an unanchored,
// case-insensitive substring match over title, directors, cast, genres (and year) cannot use a
// B-tree index, and a text index does not do substrings or require every word. ~19k movies with
// only the searchable fields fit in a few MB and are scanned in milliseconds.

/** Why a result matched when it was not by title (shown in the UI). */
export type MatchReason = { field: 'director' | 'cast' | 'genre' | 'year'; value: string };

export interface SearchItem {
  _id: string;
  title: string;
  year: number | null;
  poster: string | null;
  genres: string[];
  imdb: { rating: number | null };
  match?: MatchReason;
}

interface Entry {
  item: SearchItem;
  title: string;
  directors: string[];
  directorsLower: string[];
  cast: string[];
  castLower: string[];
  genresLower: string[];
  votes: number;
}

interface MovieDoc {
  _id: ObjectId;
  title?: string;
  year?: number | null;
  poster?: string;
  genres?: string[];
  directors?: string[];
  cast?: string[];
  imdb?: { rating?: number | null; votes?: number | null };
}

// While the catalog is still being cleaned the index is rebuilt at most this often.
const NOT_READY_TTL_MS = 30_000;
const YEAR = /^\d{4}$/;

function lower(values: string[]): string[] {
  return values.map((value) => value.toLowerCase());
}

function toEntry(doc: MovieDoc): Entry {
  const title = doc.title ?? '';
  const genres = doc.genres ?? [];
  const directors = doc.directors ?? [];
  const cast = doc.cast ?? [];
  return {
    item: {
      _id: doc._id.toHexString(),
      title,
      year: doc.year ?? null,
      poster: doc.poster ?? null,
      genres,
      imdb: { rating: doc.imdb?.rating ?? null },
    },
    title: title.toLowerCase(),
    directors,
    directorsLower: lower(directors),
    cast,
    castLower: lower(cast),
    genresLower: lower(genres),
    votes: doc.imdb?.votes ?? 0,
  };
}

/** 0: title, 1: director or cast, 2: genre or year; null when the movie does not match. */
function rank(entry: Entry, text: string, year: number | null): { rank: number; match?: MatchReason } | null {
  if (entry.title.includes(text)) return { rank: 0 };
  const director = entry.directorsLower.findIndex((name) => name.includes(text));
  if (director >= 0) return { rank: 1, match: { field: 'director', value: entry.directors[director] } };
  const actor = entry.castLower.findIndex((name) => name.includes(text));
  if (actor >= 0) return { rank: 1, match: { field: 'cast', value: entry.cast[actor] } };
  const genre = entry.genresLower.findIndex((name) => name.includes(text));
  if (genre >= 0) return { rank: 2, match: { field: 'genre', value: entry.item.genres[genre] } };
  if (year !== null && entry.item.year === year) return { rank: 2, match: { field: 'year', value: String(year) } };
  return null;
}

export class MovieSearch {
  private entries: Entry[] = [];
  private builtFor: string | null = null;
  private builtAt = 0;
  private building: Promise<void> | null = null;

  constructor(private readonly getDb: () => Db | null) {}

  /**
   * Rebuilds when the cleaning that produced the data changed (cleaning.finishedAt), or every
   * NOT_READY_TTL_MS while the system is not "listo" yet.
   */
  private async ensureFresh(db: Db): Promise<void> {
    const state = await readSystemState(db);
    // null while not ready: then only the age of the build matters.
    const version = state.phase === 'listo' ? String(state.cleaning?.finishedAt?.getTime()) : null;
    const fresh =
      this.builtAt > 0 &&
      this.builtFor === version &&
      (version !== null || Date.now() - this.builtAt < NOT_READY_TTL_MS);
    if (fresh) return;
    this.building ??= (async () => {
      const docs = await db
        .collection<MovieDoc>('movies')
        .find({}, { projection: { title: 1, year: 1, poster: 1, genres: 1, directors: 1, cast: 1, 'imdb.rating': 1, 'imdb.votes': 1 } })
        .toArray();
      this.entries = docs.map(toEntry);
      this.builtFor = version;
      this.builtAt = Date.now();
    })().finally(() => {
      this.building = null;
    });
    await this.building;
  }

  /** Builds the index ahead of the first search (called once Mongo is connected). */
  async warm(): Promise<void> {
    const db = this.getDb();
    if (db) await this.ensureFresh(db);
  }

  async search(query: string, genre: string | undefined, page: number, pageSize: number) {
    const db = this.getDb();
    if (!db) throw new Error('Mongo is not connected');
    await this.ensureFresh(db);
    const text = query.toLowerCase();
    const year = YEAR.test(text) ? Number(text) : null;

    const hits: { entry: Entry; rank: number; match?: MatchReason }[] = [];
    for (const entry of this.entries) {
      if (genre && !entry.item.genres.includes(genre)) continue;
      const result = rank(entry, text, year);
      if (result) hits.push({ entry, ...result });
    }
    // Relevance group first, then the catalog order: most voted, then by id.
    hits.sort(
      (a, b) =>
        a.rank - b.rank || b.entry.votes - a.entry.votes || (a.entry.item._id < b.entry.item._id ? -1 : 1),
    );
    const items = hits
      .slice((page - 1) * pageSize, page * pageSize)
      .map(({ entry, match }) => (match ? { ...entry.item, match } : entry.item));
    return { items, total: hits.length, page, pageSize };
  }
}
