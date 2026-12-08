// In-memory search over the catalog, shared by the gateway (GET /api/movies?search=) and
// asistente-ia (the chat's search_movies and get_person tools), so both rank the same way.
// Rationale and numbers in docs/contratos.md: an unanchored, case-insensitive substring match over
// title, directors, cast, genres (and year) cannot use a B-tree index, and a text index does not do
// substrings or require every word. ~19k movies with only the searchable fields fit in a few MB
// and are scanned in milliseconds.

/** The fields the search reads; each service adds the ones it returns. */
export interface CatalogMovie {
  id: string;
  title: string;
  year: number | null;
  genres: string[];
  directors: string[];
  cast: string[];
  /** IMDb votes: the order within a relevance rank. */
  votes: number;
}

/** Why a movie matched the text when it was not by title. */
export type MatchReason = { field: 'director' | 'cast' | 'genre' | 'year'; value: string };

/** Every filter must hold; text comparisons ignore case. */
export interface SearchFilters {
  /** Exact genre. */
  genre?: string;
  yearFrom?: number;
  yearTo?: number;
  /** Substring of a director's name. */
  director?: string;
  /** Substring of a cast member's name. */
  actor?: string;
}

export interface Hit<T> {
  movie: T;
  match?: MatchReason;
}

/** Where the movies come from; `version` is null while the catalog is still being cleaned. */
export interface CatalogSource<T> {
  version: () => Promise<string | null>;
  load: () => Promise<T[]>;
}

interface Entry<T> {
  movie: T;
  title: string;
  directors: string[];
  cast: string[];
  genres: string[];
}

// While the catalog is still being cleaned the index is rebuilt at most this often.
const NOT_READY_TTL_MS = 30_000;
const YEAR = /^\d{4}$/;

const lower = (values: string[]) => values.map((value) => value.toLowerCase());

function toEntry<T extends CatalogMovie>(movie: T): Entry<T> {
  return {
    movie,
    title: movie.title.toLowerCase(),
    directors: lower(movie.directors),
    cast: lower(movie.cast),
    genres: lower(movie.genres),
  };
}

/** 0: title, 1: director or cast, 2: genre or year; null when the movie does not match. */
function rank<T extends CatalogMovie>(entry: Entry<T>, text: string, year: number | null): { rank: number; match?: MatchReason } | null {
  const { movie } = entry;
  if (entry.title.includes(text)) return { rank: 0 };
  const director = entry.directors.findIndex((name) => name.includes(text));
  if (director >= 0) return { rank: 1, match: { field: 'director', value: movie.directors[director]! } };
  const actor = entry.cast.findIndex((name) => name.includes(text));
  if (actor >= 0) return { rank: 1, match: { field: 'cast', value: movie.cast[actor]! } };
  const genre = entry.genres.findIndex((name) => name.includes(text));
  if (genre >= 0) return { rank: 2, match: { field: 'genre', value: movie.genres[genre]! } };
  if (year !== null && movie.year === year) return { rank: 2, match: { field: 'year', value: String(year) } };
  return null;
}

function passes<T extends CatalogMovie>(entry: Entry<T>, filters: SearchFilters): boolean {
  const { genre, yearFrom, yearTo, director, actor } = filters;
  const { year } = entry.movie;
  if (genre && !entry.genres.includes(genre.toLowerCase())) return false;
  if (yearFrom !== undefined && (year === null || year < yearFrom)) return false;
  if (yearTo !== undefined && (year === null || year > yearTo)) return false;
  if (director && !entry.directors.some((name) => name.includes(director.toLowerCase()))) return false;
  if (actor && !entry.cast.some((name) => name.includes(actor.toLowerCase()))) return false;
  return true;
}

export class CatalogIndex<T extends CatalogMovie> {
  private entries: Entry<T>[] = [];
  private builtFor: string | null = null;
  private builtAt = 0;
  private building: Promise<void> | null = null;

  constructor(private readonly source: CatalogSource<T>) {}

  /**
   * Rebuilds when the source version changes (the cleaning that produced the data), or every
   * NOT_READY_TTL_MS while there is no version yet.
   */
  async refresh(): Promise<void> {
    const version = await this.source.version();
    const fresh =
      this.builtAt > 0 &&
      this.builtFor === version &&
      (version !== null || Date.now() - this.builtAt < NOT_READY_TTL_MS);
    if (fresh) return;
    this.building ??= (async () => {
      this.entries = (await this.source.load()).map(toEntry);
      this.builtFor = version;
      this.builtAt = Date.now();
    })().finally(() => {
      this.building = null;
    });
    await this.building;
  }

  /** Distinct genres, sorted. */
  async genres(): Promise<string[]> {
    await this.refresh();
    const all = new Set(this.entries.flatMap(({ movie }) => movie.genres));
    return [...all].sort((a, b) => a.localeCompare(b));
  }

  /**
   * Every movie that passes the filters and, if `text` is given, contains it (as a literal,
   * case-insensitive substring) in its title, a director, a cast member or a genre, or has it as
   * its year. Ordered by where the text matched (title, people, genre or year), then by votes.
   */
  async search(text: string | undefined, filters: SearchFilters = {}): Promise<Hit<T>[]> {
    await this.refresh();
    const query = text?.trim().toLowerCase() || null;
    const year = query && YEAR.test(query) ? Number(query) : null;

    const hits: (Hit<T> & { rank: number })[] = [];
    for (const entry of this.entries) {
      if (!passes(entry, filters)) continue;
      const result = query === null ? { rank: 0 } : rank(entry, query, year);
      if (result) hits.push({ movie: entry.movie, ...result });
    }
    hits.sort(
      (a, b) => a.rank - b.rank || b.movie.votes - a.movie.votes || (a.movie.id < b.movie.id ? -1 : 1),
    );
    return hits.map(({ movie, match }) => (match ? { movie, match } : { movie }));
  }
}
