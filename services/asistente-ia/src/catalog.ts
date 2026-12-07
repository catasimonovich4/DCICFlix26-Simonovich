import { CatalogIndex, type CatalogMovie } from 'catalog-search';
import type { Db, ObjectId } from 'mongodb';

/** What the chat tools return of each movie besides the searched fields. */
export interface ChatMovie extends CatalogMovie {
  rating: number | null;
  plot: string | null;
}

interface MovieDoc {
  _id: ObjectId;
  title?: string;
  year?: number | null;
  genres?: string[];
  directors?: string[];
  cast?: string[];
  plot?: string;
  imdb?: { rating?: number | null; votes?: number | null };
}

function toMovie(doc: MovieDoc): ChatMovie {
  return {
    id: doc._id.toHexString(),
    title: doc.title ?? '',
    year: doc.year ?? null,
    genres: doc.genres ?? [],
    directors: doc.directors ?? [],
    cast: doc.cast ?? [],
    votes: doc.imdb?.votes ?? 0,
    rating: doc.imdb?.rating ?? null,
    plot: doc.plot ?? null,
  };
}

/**
 * The same in-memory index as the gateway's search (packages/catalog-search), rebuilt when the
 * cleaning that produced the data changes. The chat only runs with the phase "listo".
 */
export function createCatalog(getDb: () => Db): CatalogIndex<ChatMovie> {
  return new CatalogIndex({
    version: async () => {
      const state = await getDb()
        .collection<{ _id: string; phase?: string; cleaning?: { finishedAt?: Date } }>('system_state')
        .findOne({ _id: 'global' });
      return state?.phase === 'listo' ? String(state.cleaning?.finishedAt?.getTime()) : null;
    },
    load: async () =>
      (
        await getDb()
          .collection<MovieDoc>('movies')
          .find({}, { projection: { title: 1, year: 1, genres: 1, directors: 1, cast: 1, plot: 1, 'imdb.rating': 1, 'imdb.votes': 1 } })
          .toArray()
      ).map(toMovie),
  });
}
