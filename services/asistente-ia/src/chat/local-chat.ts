import { readFile } from 'node:fs/promises';
import { ObjectId } from 'mongodb';
import { logger } from '../logger.js';
import type { LocalModel, LocalMessage } from '../ollama.js';
import { UnavailableError } from '../unavailable.js';
import { resolveLinks, type ChatReply, type ChatRequest } from './chat.js';
import { runTool, type ChatContext, type ToolDeps } from './tools.js';

// The local model is too small to choose tools over several rounds (see chat.ts). Instead, simple
// RAG: asistente-ia gathers the context with the same tools (catalog search for the message, the
// user's history, the open movie) and the model answers in one call.

const MAX_MOVIES = 12;
const PER_SEARCH = 4;
const MAX_WORD_SEARCHES = 6;
const HISTORY_SHOWN = 10;
const SIMILAR_SHOWN = 6;
const LOOSE_LINK = /\[{1,2}movie:([0-9a-fA-F]{24})\|([^\]\n]+)\]{1,2}/g;
const PLOT_CHARS = 220;
// Earlier turns sent along with the question; the context already takes most of the window.
const TURNS_SHOWN = 6;
const MAX_OUTPUT_TOKENS = 450;
const TEMPERATURE = 0.4;
const prompt = await readFile(new URL('../../prompts/chat-local.md', import.meta.url), 'utf8');

// Spanish (and a few English) words for the catalog's genres, without accents.
const GENRE_WORDS: [RegExp, string][] = [
  [/\baccion\b/, 'Action'],
  [/\baventura/, 'Adventure'],
  [/\banimad[ao]s?\b|\banimacion\b|\banime\b/, 'Animation'],
  [/\bbiografi/, 'Biography'],
  [/\bcomedi|\bgracios[ao]|\bdivertid[ao]/, 'Comedy'],
  [/\bcrimen|\bpolicial|\bmafia|\bgangster/, 'Crime'],
  [/\bdocumental/, 'Documentary'],
  [/\bdrama/, 'Drama'],
  [/\bfamili|\bpara chicos|\bpara ninos/, 'Family'],
  [/\bfantasi|\bfantastic/, 'Fantasy'],
  [/\bhistoric/, 'History'],
  [/\bterror\b|\bmiedo\b|\bhorror\b/, 'Horror'],
  [/\bmusical/, 'Musical'],
  [/\bmisterio/, 'Mystery'],
  [/\bromantic|\bromance/, 'Romance'],
  [/\bciencia ficcion|\bsci-?fi\b|\bfuturist/, 'Sci-Fi'],
  [/\bdeport/, 'Sport'],
  [/\bsuspenso|\bthriller/, 'Thriller'],
  [/\bguerra\b|\bbelic[ao]/, 'War'],
  [/\bwestern|\bvaquer|\blejano oeste/, 'Western'],
];

// Common words that are not worth a title search on their own.
const STOPWORDS = new Set(
  ('algo alguna alguno algunas algunos ahora antes buena bueno buenas buenos como cual cuales cuando decime desde donde '
    + 'esta este esto estas estos hola mejor mejores mucho otra otro otras otros para parecida parecido parecidas parecidos '
    + 'pelicula peliculas peli pelis porque puede quiero queres recomenda recomendame recomendas sobre tenes tiene tienen '
    + 'todas todos tambien vista visto ver verla verlo gracias genial similar similares favorita favoritas favorito '
    + 'que quien me hay dame mostrame contame busca buscame conoces sabes cuantas').split(' '),
);
const CONNECTORS = new Set(['de', 'del', 'la', 'of', 'the', 'and', 'y']);

const normalize = (text: string) => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

/** search_movies calls for what the message mentions: names and titles, genres and years or decades. */
export function searchesFor(message: string): Record<string, unknown>[] {
  const plain = normalize(message);
  const searches: Record<string, unknown>[] = [];

  const genres = GENRE_WORDS.filter(([pattern]) => pattern.test(plain)).map(([, genre]) => genre);
  let years: { year_from: number; year_to: number } | null = null;
  const decade = /\b(?:anos|decada del?|los)\s*(?:19)?([2-9]0)\b|\b(?:19)?([2-9]0)s\b/.exec(plain);
  const year = /\b(19[0-9]{2}|20[0-2][0-9])(s?)\b/.exec(plain);
  if (year) {
    const value = Number(year[1]);
    years = year[2] ? { year_from: value, year_to: value + 9 } : { year_from: value, year_to: value };
  } else if (decade) {
    const start = 1900 + Number(decade[1] ?? decade[2]);
    years = { year_from: start, year_to: start + 9 };
  }
  for (const genre of genres.length ? genres : years ? [undefined] : []) {
    searches.push({ ...(genre && { genre }), ...years, limit: PER_SEARCH + 2 });
  }

  // Quoted text and capitalized runs ("Christopher Nolan", "The Matrix") are titles or names.
  // A capitalized sentence start ("Algo de Christopher Nolan") is dropped up to the first name.
  const trimStart = (phrase: string) => {
    const words = phrase.split(/\s+/);
    while (words.length && (STOPWORDS.has(normalize(words[0]!)) || CONNECTORS.has(normalize(words[0]!)))) words.shift();
    return words.join(' ');
  };
  const phrases = [
    ...[...message.matchAll(/["“«]([^"”»]{3,60})["”»]/g)].map((match) => match[1]!),
    ...[...message.matchAll(/\p{Lu}[\p{L}'’.-]+(?:\s+(?:(?:de|del|la|of|the|and|y)\s+)?\p{Lu}[\p{L}'’.-]+)*/gu)].map((match) => trimStart(match[0])),
  ].filter((phrase) => phrase.length >= 3);
  const words = (plain.match(/\p{L}{5,}/gu) ?? []).filter((word) => !STOPWORDS.has(word));
  const seen = new Set<string>();
  for (const query of [...phrases, ...words.slice(0, MAX_WORD_SEARCHES)]) {
    const key = normalize(query);
    if ([...seen].some((done) => done.includes(key))) continue;
    seen.add(key);
    searches.push({ query, limit: PER_SEARCH });
  }
  return searches;
}

interface MovieSummary {
  id: string;
  title: string;
  year: number | null;
  genres: string[];
  directors: string[];
  cast: string[];
  imdbRating: number | null;
  plot: string | null;
}

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text);
const link = (id: string, title: string) => `[[movie:${id}|${title}]]`;

function describe(movie: MovieSummary): string {
  const details = [
    movie.year ?? 'año desconocido',
    movie.genres.join(', '),
    movie.directors.length ? `dir. ${movie.directors.join(', ')}` : null,
    movie.cast.length ? `con ${movie.cast.slice(0, 3).join(', ')}` : null,
    movie.imdbRating ? `IMDb ${movie.imdbRating}` : null,
  ].filter(Boolean);
  return `- ${link(movie.id, movie.title)} (${details.join(' · ')})${movie.plot ? `: ${clip(movie.plot, PLOT_CHARS)}` : ''}`;
}

/** The catalog excerpts the model may talk about, as the context section of its instructions. */
async function gatherContext(deps: ToolDeps, request: ChatRequest, onTool: (name: string) => void) {
  const context: ChatContext = { userId: request.userId ?? null, movieId: request.movieId ?? null };
  const sections: string[] = [];
  const toolsUsed: string[] = [];
  const use = async (name: string, args: Record<string, unknown>) => {
    if (!toolsUsed.includes(name)) {
      toolsUsed.push(name);
      onTool(name);
    }
    return runTool(deps, name, args, context);
  };

  if (context.movieId) {
    const movie = (await use('get_movie', { id: context.movieId })) as unknown as MovieSummary & { reviews?: { count: number; averageRating: number | null } };
    if (!('error' in movie)) {
      const reviews = movie.reviews?.count ? ` Tiene ${movie.reviews.count} reseñas en la plataforma, con nota promedio ${movie.reviews.averageRating} de 5.` : '';
      sections.push(`## La película que el usuario está viendo ("esta película")\n\n${describe(movie)}${reviews}`);
    }
    // The recommender's neighbours answer "something like this one" better than a text search.
    const similar = (await use('get_similar', { movie_id: context.movieId })) as { similar?: Omit<MovieSummary, 'directors' | 'cast' | 'plot'>[] };
    if (similar.similar?.length) {
      // Without a synopsis the small model makes one up: each neighbour gets its plot and directors.
      const shown = similar.similar.slice(0, SIMILAR_SHOWN);
      const details = await deps.db
        .collection<{ _id: ObjectId; plot?: string; directors?: string[] }>('movies')
        .find({ _id: { $in: shown.map(({ id }) => new ObjectId(id)) } }, { projection: { plot: 1, directors: 1 } })
        .toArray();
      const byId = new Map(details.map((doc) => [doc._id.toHexString(), doc]));
      const lines = shown.map((movie) => describe({ ...movie, directors: byId.get(movie.id)?.directors ?? [], cast: [], plot: byId.get(movie.id)?.plot ?? null }));
      sections.push(`## Películas parecidas a "esta película", según el recomendador\n\n${lines.join('\n')}`);
    }
  }

  if (context.userId) {
    const history = (await use('get_user_history', { user_id: context.userId })) as {
      userName?: string | null;
      reviews?: { movieId: string; title: string | null; rating: number | null }[];
    };
    const reviews = (history.reviews ?? []).filter((review) => review.title).slice(0, HISTORY_SHOWN);
    const lines = reviews.map((review) => `- ${link(review.movieId, review.title!)}: ${review.rating ?? 'sin nota'} de 5`);
    sections.push(
      `## Usuario: ${context.userId}${history.userName ? ` (${history.userName})` : ''}\n\n`
        + (lines.length ? `Sus películas mejor calificadas (ya las vio):\n${lines.join('\n')}` : 'Todavía no calificó películas.'),
    );
  } else {
    sections.push('## Usuario\n\nNo hay un usuario elegido: si pide algo sobre su historial, pedile que elija uno en el selector de arriba a la derecha.');
  }

  const question = request.messages.at(-1)!.content;
  const searches = searchesFor(question);
  // Nothing recognizable in the message: the most voted movies, so there is always something to offer.
  if (searches.length === 0) searches.push({ year_from: 1900, limit: PER_SEARCH + 2 });
  const movies = new Map<string, MovieSummary>();
  for (const args of searches) {
    const result = (await use('search_movies', args)) as { movies?: MovieSummary[] };
    for (const movie of result.movies ?? []) if (movies.size < MAX_MOVIES && movie.id !== context.movieId) movies.set(movie.id, movie);
  }
  sections.push(
    movies.size
      ? `## Películas del catálogo relacionadas con la pregunta\n\n${[...movies.values()].map(describe).join('\n')}`
      : '## Películas del catálogo relacionadas con la pregunta\n\nNinguna.',
  );
  return { text: sections.join('\n\n'), toolsUsed, searches: searches.length, movies: movies.size };
}

/** Answers the last user message with the local model in one request (see the note at the top). */
export async function localChat(
  deps: ToolDeps & { model: LocalModel },
  request: ChatRequest,
  onTool: (name: string) => void,
  deadline: number,
): Promise<ChatReply> {
  const context = await gatherContext(deps, request, onTool);
  logger.debug({ context: context.text }, 'Local chat context');
  // A small model follows the context better right next to the question than in the system prompt.
  const earlier = request.messages.slice(-TURNS_SHOWN, -1).map(({ role, content }): LocalMessage => ({ role, content }));
  const question = request.messages.at(-1)!.content;
  const messages: LocalMessage[] = [
    { role: 'system', content: prompt },
    ...earlier,
    { role: 'user', content: `# Contexto\n\n${context.text}\n\n# Pregunta\n\n${question}` },
  ];
  const text = await deps.model.generate({ messages, temperature: TEMPERATURE, maxTokens: MAX_OUTPUT_TOKENS, deadline });
  if (!text) throw new UnavailableError('llm_unavailable', 'El modelo local no devolvió una respuesta. Probá reformular la pregunta.');
  // The small model sometimes drops a bracket ("[movie:<id>|Título]") or puts another title on an
  // id: links are repaired before validating and then carry the catalog's title.
  const resolved = await resolveLinks(deps.db, text.replace(LOOSE_LINK, '[[movie:$1|$2]]'));
  const movies = resolved.movies;
  const titles = new Map(movies.map((movie) => [movie.id, movie.title]));
  const reply = resolved.reply.replace(LOOSE_LINK, (link, id: string) => (titles.has(id) ? `[[movie:${id}|${titles.get(id)}]]` : link));
  logger.info(
    { provider: 'ollama', searches: context.searches, contextMovies: context.movies, movies: movies.length, userId: request.userId, movieId: request.movieId },
    'Chat answered',
  );
  return { reply, movies, toolsUsed: context.toolsUsed, provider: 'ollama' };
}
