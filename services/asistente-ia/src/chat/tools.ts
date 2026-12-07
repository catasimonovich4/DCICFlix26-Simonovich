import { readFile } from 'node:fs/promises';
import type { FunctionDeclaration } from '@google/genai';
import type { CatalogIndex } from 'catalog-search';
import { ObjectId, type Db } from 'mongodb';
import type { ChatMovie } from '../catalog.js';
import { logger } from '../logger.js';
import type { Recommender } from '../recommender.js';

// Tools the chat model can call (declarations in prompts/chat-tools.json). They only read: the
// catalog index, Mongo and the recommender. What they return is data for the model; an `error`
// field tells it why a call could not be answered.

export interface ToolDeps {
  db: Db;
  catalog: CatalogIndex<ChatMovie>;
  recommender: Recommender;
}

/** Who and what the conversation is about, as sent by the UI. */
export interface ChatContext {
  userId: string | null;
  movieId: string | null;
}

type ToolResult = Record<string, unknown>;
type Args = Record<string, unknown>;

const SEARCH_DEFAULT = 8;
const SEARCH_MAX = 15;
const CAST_SHOWN = 4;
const PERSON_MAX = 25;
const HISTORY_MAX = 30;
const RECOMMENDATIONS = 10;
const SIMILAR = 10;
const FULLPLOT_CHARS = 1_500;
const COMMENT_CHARS = 300;
const HISTORY_COMMENT_CHARS = 200;

const DECLARATIONS_PATH = new URL('../../prompts/chat-tools.json', import.meta.url);
const declarationsTemplate = JSON.parse(await readFile(DECLARATIONS_PATH, 'utf8')) as FunctionDeclaration[];

/** The declarations with the catalog's genres as the enum of search_movies.genre. */
export async function toolDeclarations(catalog: CatalogIndex<ChatMovie>): Promise<FunctionDeclaration[]> {
  const genres = await catalog.genres();
  return declarationsTemplate.map((declaration) => {
    if (declaration.name !== 'search_movies') return declaration;
    const schema = structuredClone(declaration.parametersJsonSchema) as { properties: { genre: { enum?: string[] } } };
    if (genres.length > 0) schema.properties.genre.enum = genres;
    else delete schema.properties.genre.enum;
    return { ...declaration, parametersJsonSchema: schema };
  });
}

const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() ? value.trim() : undefined;

function integer(value: unknown): number | undefined {
  const number = typeof value === 'string' && value.trim() ? Number(value) : value;
  return typeof number === 'number' && Number.isFinite(number) ? Math.round(number) : undefined;
}

function objectId(value: unknown): ObjectId | null {
  return typeof value === 'string' && /^[0-9a-f]{24}$/i.test(value.trim()) ? new ObjectId(value.trim().toLowerCase()) : null;
}

const clip = (value: string, max: number) => (value.length > max ? `${value.slice(0, max - 1).trimEnd()}…` : value);

interface MovieCard {
  title?: string;
  year?: number | null;
  genres?: string[];
  poster?: string;
  imdb?: { rating?: number | null };
}

/** Title, year, genres, poster and rating of each id that exists, in one `$in` query. */
export async function findMovies(db: Db, ids: string[]): Promise<Map<string, MovieCard & { _id: ObjectId }>> {
  const valid = [...new Set(ids)].filter((id) => /^[0-9a-f]{24}$/.test(id)).map((id) => new ObjectId(id));
  if (valid.length === 0) return new Map();
  const docs = await db
    .collection<MovieCard & { _id: ObjectId }>('movies')
    .find({ _id: { $in: valid } }, { projection: { title: 1, year: 1, genres: 1, poster: 1, 'imdb.rating': 1 } })
    .toArray();
  return new Map(docs.map((doc) => [doc._id.toHexString(), doc]));
}

function summary(movie: ChatMovie) {
  return {
    id: movie.id,
    title: movie.title,
    year: movie.year,
    genres: movie.genres,
    directors: movie.directors,
    cast: movie.cast.slice(0, CAST_SHOWN),
    imdbRating: movie.rating,
    plot: movie.plot,
  };
}

async function searchMovies({ catalog }: ToolDeps, args: Args): Promise<ToolResult> {
  const filters = {
    genre: text(args.genre),
    yearFrom: integer(args.year_from),
    yearTo: integer(args.year_to),
    director: text(args.director),
    actor: text(args.actor),
  };
  const query = text(args.query);
  if (!query && Object.values(filters).every((value) => value === undefined)) {
    return { error: 'Indicá al menos un criterio: query, genre, años, director o actor.' };
  }
  const limit = Math.min(Math.max(integer(args.limit) ?? SEARCH_DEFAULT, 1), SEARCH_MAX);
  const hits = await catalog.search(query, filters);
  return { total: hits.length, movies: hits.slice(0, limit).map(({ movie }) => summary(movie)) };
}

interface MovieDoc {
  _id: ObjectId;
  title?: string;
  year?: number | null;
  runtime?: number | null;
  rated?: string;
  genres?: string[];
  directors?: string[];
  writers?: string[];
  cast?: string[];
  countries?: string[];
  languages?: string[];
  released?: Date;
  awards?: { text?: string };
  imdb?: { rating?: number | null; votes?: number | null };
  metacritic?: number;
  plot?: string;
  fullplot?: string;
}

interface ReviewDoc {
  _id: ObjectId;
  movie_id: ObjectId;
  user_id: string | null;
  user_name?: string | null;
  rating: number | null;
  comment: string | null;
  date?: Date | null;
  createdAt?: Date;
}

/** The best, the middle and the worst rated of the reviews with a comment. */
function representative(reviews: ReviewDoc[]) {
  const rated = reviews
    .filter((review): review is ReviewDoc & { rating: number; comment: string } => typeof review.rating === 'number' && Boolean(review.comment?.trim()))
    .sort((a, b) => b.rating - a.rating);
  const picks = [...new Set([0, Math.floor((rated.length - 1) / 2), rated.length - 1])].filter((index) => index >= 0);
  return picks.map((index) => ({ rating: rated[index]!.rating, comment: clip(rated[index]!.comment.trim(), COMMENT_CHARS) }));
}

async function getMovie({ db }: ToolDeps, args: Args): Promise<ToolResult> {
  const id = objectId(args.id);
  if (!id) return { error: 'El id de la película no es válido.' };
  const movie = await db.collection<MovieDoc>('movies').findOne(
    { _id: id },
    {
      projection: {
        title: 1, year: 1, runtime: 1, rated: 1, genres: 1, directors: 1, writers: 1, cast: 1, countries: 1, languages: 1,
        released: 1, 'awards.text': 1, 'imdb.rating': 1, 'imdb.votes': 1, metacritic: 1, plot: 1, fullplot: 1,
      },
    },
  );
  if (!movie) return { error: 'La película no existe en el catálogo.' };
  const reviews = await db
    .collection<ReviewDoc>('reviews')
    .find({ movie_id: id }, { projection: { rating: 1, comment: 1 } })
    .toArray();
  const ratings = reviews.flatMap(({ rating }) => (typeof rating === 'number' ? [rating] : []));
  return {
    id: movie._id.toHexString(),
    title: movie.title,
    year: movie.year ?? null,
    runtime: movie.runtime ?? null,
    rated: movie.rated ?? null,
    genres: movie.genres ?? [],
    directors: movie.directors ?? [],
    writers: movie.writers ?? [],
    cast: movie.cast ?? [],
    countries: movie.countries ?? [],
    languages: movie.languages ?? [],
    released: movie.released instanceof Date ? movie.released.toISOString().slice(0, 10) : null,
    awards: movie.awards?.text ?? null,
    imdbRating: movie.imdb?.rating ?? null,
    imdbVotes: movie.imdb?.votes ?? null,
    metacritic: movie.metacritic ?? null,
    plot: movie.plot ?? null,
    fullplot: movie.fullplot ? clip(movie.fullplot, FULLPLOT_CHARS) : null,
    reviews: {
      count: reviews.length,
      averageRating: ratings.length ? Math.round((ratings.reduce((sum, value) => sum + value, 0) / ratings.length) * 100) / 100 : null,
      representative: representative(reviews),
    },
  };
}

async function getPerson({ catalog }: ToolDeps, args: Args): Promise<ToolResult> {
  const name = text(args.name);
  if (!name || name.length < 3) return { error: 'Indicá un nombre de al menos 3 letras.' };
  const needle = name.toLowerCase();
  const [directed, acted] = await Promise.all([catalog.search(undefined, { director: name }), catalog.search(undefined, { actor: name })]);
  const roles = new Map<string, { movie: ChatMovie; roles: Set<'director' | 'cast'> }>();
  const names = new Set<string>();
  for (const [hits, role] of [[directed, 'director'], [acted, 'cast']] as const) {
    for (const { movie } of hits) {
      const entry = roles.get(movie.id) ?? { movie, roles: new Set() };
      entry.roles.add(role);
      roles.set(movie.id, entry);
      for (const person of role === 'director' ? movie.directors : movie.cast) {
        if (person.toLowerCase().includes(needle)) names.add(person);
      }
    }
  }
  const movies = [...roles.values()]
    .sort((a, b) => b.movie.votes - a.movie.votes)
    .slice(0, PERSON_MAX)
    .sort((a, b) => (a.movie.year ?? 0) - (b.movie.year ?? 0))
    .map(({ movie, roles: set }) => ({ id: movie.id, title: movie.title, year: movie.year, roles: [...set], imdbRating: movie.rating }));
  return { matchedNames: [...names].slice(0, 10), total: roles.size, movies };
}

/** The tools about a user only answer for the one the conversation is about. */
function checkUser(context: ChatContext, args: Args): string | { error: string } {
  if (!context.userId) {
    return { error: 'No hay un usuario elegido en la conversación: puede elegirlo en el selector de usuario, arriba a la derecha.' };
  }
  const userId = text(args.user_id);
  if (userId !== context.userId) {
    return { error: `Solo se puede consultar al usuario de la conversación (${context.userId}).` };
  }
  return userId;
}

const byRatingThenDate = (a: ReviewDoc, b: ReviewDoc) =>
  (b.rating ?? 0) - (a.rating ?? 0) || (b.createdAt ?? b.date ?? new Date(0)).getTime() - (a.createdAt ?? a.date ?? new Date(0)).getTime();

async function getUserHistory({ db }: ToolDeps, args: Args, context: ChatContext): Promise<ToolResult> {
  const userId = checkUser(context, args);
  if (typeof userId !== 'string') return userId;
  const reviews = await db
    .collection<ReviewDoc>('reviews')
    .find({ user_id: userId }, { projection: { movie_id: 1, user_name: 1, rating: 1, comment: 1, date: 1, createdAt: 1 } })
    .toArray();
  const movies = await findMovies(db, reviews.map((review) => review.movie_id.toHexString()));
  return {
    userId,
    userName: reviews.find((review) => review.user_name)?.user_name ?? null,
    total: reviews.length,
    reviews: reviews
      .sort(byRatingThenDate)
      .slice(0, HISTORY_MAX)
      .map((review) => {
        const movie = movies.get(review.movie_id.toHexString());
        return {
          movieId: review.movie_id.toHexString(),
          title: movie?.title ?? null,
          year: movie?.year ?? null,
          genres: movie?.genres ?? [],
          rating: review.rating,
          comment: review.comment ? clip(review.comment, HISTORY_COMMENT_CHARS) : null,
        };
      }),
  };
}

interface RecommenderItem {
  movieId: string;
  reason?: { type: string; movieId?: string; director?: string; actor?: string };
}

/** Adds title, year, genres and rating to the recommender's items; unknown movies are left out. */
async function describe(db: Db, items: RecommenderItem[]) {
  const movies = await findMovies(db, items.flatMap((item) => [item.movieId, ...(item.reason?.movieId ? [item.reason.movieId] : [])]));
  return items.flatMap(({ movieId, reason }) => {
    const movie = movies.get(movieId);
    if (!movie) return [];
    return [
      {
        id: movieId,
        title: movie.title,
        year: movie.year ?? null,
        genres: movie.genres ?? [],
        imdbRating: movie.imdb?.rating ?? null,
        ...(reason && {
          reason: {
            type: reason.type,
            ...(reason.movieId && { becauseOf: movies.get(reason.movieId)?.title ?? null }),
            ...(reason.director && { director: reason.director }),
            ...(reason.actor && { actor: reason.actor }),
          },
        }),
      },
    ];
  });
}

const RECOMMENDER_DOWN = { error: 'El motor de recomendaciones no está disponible en este momento.' };

async function getRecommendations({ db, recommender }: ToolDeps, args: Args, context: ChatContext): Promise<ToolResult> {
  const userId = checkUser(context, args);
  if (typeof userId !== 'string') return userId;
  const result = await recommender(`/recommendations/user/${encodeURIComponent(userId)}?limit=${RECOMMENDATIONS}`);
  if (!result) return RECOMMENDER_DOWN;
  if (result.status !== 200 || !Array.isArray(result.body)) return { error: 'El recomendador no conoce a este usuario.' };
  return { recommendations: await describe(db, result.body as RecommenderItem[]) };
}

async function getSimilar({ db, recommender }: ToolDeps, args: Args): Promise<ToolResult> {
  const id = objectId(args.movie_id);
  if (!id) return { error: 'El id de la película no es válido.' };
  const result = await recommender(`/similar/${id.toHexString()}?limit=${SIMILAR}`);
  if (!result) return RECOMMENDER_DOWN;
  if (result.status !== 200 || !Array.isArray(result.body)) return { error: 'La película no existe en el catálogo.' };
  return { similar: await describe(db, result.body as RecommenderItem[]) };
}

const TOOLS: Record<string, (deps: ToolDeps, args: Args, context: ChatContext) => Promise<ToolResult>> = {
  search_movies: searchMovies,
  get_movie: getMovie,
  get_person: getPerson,
  get_user_history: getUserHistory,
  get_recommendations: getRecommendations,
  get_similar: getSimilar,
};

/** Runs one call of the model; a failure is reported to the model instead of ending the chat. */
export async function runTool(deps: ToolDeps, name: string, args: Args, context: ChatContext): Promise<ToolResult> {
  const tool = TOOLS[name];
  if (!tool) return { error: `La herramienta ${name} no existe.` };
  try {
    return await tool(deps, args, context);
  } catch (err) {
    logger.warn({ err, tool: name }, 'Chat tool failed');
    return { error: 'No se pudo consultar el catálogo en este momento.' };
  }
}
