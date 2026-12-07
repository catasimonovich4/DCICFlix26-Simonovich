import { CatalogIndex, type CatalogMovie } from 'catalog-search';
import type { Db, ObjectId } from 'mongodb';
import { readSystemState } from './system-state.js';

// The ranking lives in packages/catalog-search, shared with asistente-ia's chat tools.

interface SearchMovie extends CatalogMovie {
  poster: string | null;
  rating: number | null;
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

function toMovie(doc: MovieDoc): SearchMovie {
  return {
    id: doc._id.toHexString(),
    title: doc.title ?? '',
    year: doc.year ?? null,
    genres: doc.genres ?? [],
    directors: doc.directors ?? [],
    cast: doc.cast ?? [],
    votes: doc.imdb?.votes ?? 0,
    poster: doc.poster ?? null,
    rating: doc.imdb?.rating ?? null,
  };
}

export class MovieSearch {
  private readonly index: CatalogIndex<SearchMovie>;

  constructor(private readonly getDb: () => Db | null) {
    this.index = new CatalogIndex({
      // The index follows the cleaning that produced the data (cleaning.finishedAt).
      version: async () => {
        const state = await readSystemState(this.db());
        return state.phase === 'listo' ? String(state.cleaning?.finishedAt?.getTime()) : null;
      },
      load: async () =>
        (
          await this.db()
            .collection<MovieDoc>('movies')
            .find({}, { projection: { title: 1, year: 1, poster: 1, genres: 1, directors: 1, cast: 1, 'imdb.rating': 1, 'imdb.votes': 1 } })
            .toArray()
        ).map(toMovie),
    });
  }

  private db(): Db {
    const db = this.getDb();
    if (!db) throw new Error('Mongo is not connected');
    return db;
  }

  async warm(): Promise<void> {
    if (this.getDb()) await this.index.refresh();
  }

  async search(query: string, genre: string | undefined, page: number, pageSize: number) {
    const hits = await this.index.search(query, { genre });
    const items = hits.slice((page - 1) * pageSize, page * pageSize).map(({ movie, match }) => ({
      _id: movie.id,
      title: movie.title,
      year: movie.year,
      poster: movie.poster,
      genres: movie.genres,
      imdb: { rating: movie.rating },
      ...(match && { match }),
    }));
    return { items, total: hits.length, page, pageSize };
  }
}
