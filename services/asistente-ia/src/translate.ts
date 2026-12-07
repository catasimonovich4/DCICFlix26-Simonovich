import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { ObjectId, type Db } from 'mongodb';
import { chooseFallback, type Provider } from './fallback.js';
import { DEADLINE_MS, type JsonResponse } from './gemini.js';
import { logger } from './logger.js';
import type { LocalModel } from './ollama.js';
import { detectLanguage, rejectionReason } from './quality.js';
import { fromLlmError, UnavailableError } from './unavailable.js';

export const LANGUAGES = {
  es: 'Spanish (español)',
  pt: 'Portuguese (português)',
  fr: 'French (français)',
  it: 'Italian (italiano)',
} as const;
export type Lang = keyof typeof LANGUAGES;

export interface SourceItem {
  key: string;
  text: string;
}

export interface TranslatedItem {
  key: string;
  text: string;
  cached: boolean;
  provider: Provider;
  /** Set when another text was translated in place of `key`'s: the local model gets the `plot` instead of a long `fullplot`. */
  sourceKey?: string;
}

interface TranslationDoc {
  key: string;
  lang: Lang;
  sourceHash: string;
  text: string;
  /** Missing in entries written before the local fallback existed: those are Gemini's. */
  provider?: Provider;
  model: string;
  translatedAt: Date;
}

/** The part of GeminiClient translation uses; tests replace it. */
export interface TranslationModel {
  generateJson(systemInstruction: string, input: string, schema: unknown, temperature?: number): Promise<JsonResponse>;
}

export interface TranslateDeps {
  db: Db | null;
  /** Gemini; null without LLM_API_KEY. */
  client: TranslationModel | null;
  /** Gemini's model name, stored with its translations. */
  model: string;
  /** Ollama; null with LLM_FALLBACK=none. */
  local: LocalModel | null;
}

const COLLECTION = 'translations';
// Longer texts (usually a fullplot) go in a request of their own: in a batch with short reviews
// the model sometimes returned them untranslated. The local model does not get them at all.
const LONG_TEXT_CHARS = 800;
// At temperature 0 the same input gets the same wrong answer again; the retry varies a little.
const RETRY_TEMPERATURE = 0.4;
// A short text translated by the local model fits well below this; it only stops a runaway answer.
const LOCAL_MAX_OUTPUT_TOKENS = 600;
const LOCAL_TEMPERATURE = 0.2;
const prompt = await readFile(new URL('../prompts/translate.md', import.meta.url), 'utf8');
const localPrompt = await readFile(new URL('../prompts/translate-local.md', import.meta.url), 'utf8');

const RESPONSE_SCHEMA = {
  type: 'array',
  items: {
    type: 'object',
    properties: { id: { type: 'string' }, text: { type: 'string' } },
    required: ['id', 'text'],
  },
};

const hash = (text: string) => createHash('sha256').update(text).digest('hex');

export async function ensureIndexes(db: Db): Promise<void> {
  await db.collection(COLLECTION).createIndex({ key: 1, lang: 1 }, { unique: true, name: 'key_1_lang_1_unique' });
}

/** Keeps only well-formed items whose id was sent; ids are the positions in `batch`. */
function parseResponse(text: string, batch: SourceItem[]): Map<string, string> {
  const valid = new Map<string, string>();
  let items: unknown;
  try {
    items = JSON.parse(text);
  } catch {
    return valid;
  }
  if (!Array.isArray(items)) return valid;
  for (const item of items) {
    if (typeof item !== 'object' || item === null) continue;
    const { id, text: translated } = item as Record<string, unknown>;
    const source = typeof id === 'string' && /^\d+$/.test(id) ? batch[Number(id)] : undefined;
    if (source && typeof translated === 'string' && translated.trim()) {
      valid.set(source.key, translated.trim());
    }
  }
  return valid;
}

/**
 * One Gemini request for `batch`; an API failure comes back as the error to answer with. A retry
 * tells the model what went wrong, since it is only sent after a rejected translation.
 */
async function requestTranslations(
  client: TranslationModel,
  lang: Lang,
  batch: SourceItem[],
  isRetry: boolean,
): Promise<Map<string, string> | UnavailableError> {
  const task = `Translate every text into ${LANGUAGES[lang]}.`;
  const input = JSON.stringify({
    task: isRetry
      ? `${task} A previous attempt returned this text untranslated (still in English) or in another language, which is wrong: write the whole text in ${LANGUAGES[lang]}.`
      : task,
    targetLanguage: LANGUAGES[lang],
    texts: batch.map(({ text }, index) => ({ id: String(index), text })),
  });
  try {
    const response = await client.generateJson(prompt, input, RESPONSE_SCHEMA, isRetry ? RETRY_TEMPERATURE : 0);
    if (response.truncated) logger.warn({ lang, items: batch.length }, 'LLM output cut by the token limit');
    return parseResponse(response.text, batch);
  } catch (err) {
    const failure = fromLlmError(err);
    if (!failure) throw err;
    return failure;
  }
}

/**
 * Sends each batch in turn and adds the accepted translations to `accepted`. Stops at the first
 * API failure, since the next requests would fail the same way.
 */
async function runPass(
  client: TranslationModel,
  lang: Lang,
  batches: SourceItem[][],
  accepted: Map<string, string>,
  isRetry: boolean,
): Promise<{ rejected: SourceItem[]; failure: UnavailableError | null }> {
  const rejected: SourceItem[] = [];
  for (const batch of batches) {
    const results = await requestTranslations(client, lang, batch, isRetry);
    if (results instanceof UnavailableError) return { rejected, failure: results };
    for (const item of batch) {
      const translated = results.get(item.key);
      const reason = translated === undefined ? 'missing' : rejectionReason(item.text, translated, lang);
      if (translated !== undefined && reason === null) {
        accepted.set(item.key, translated);
      } else {
        logger.warn({ key: item.key, lang, reason, retry: isRetry }, 'Translation rejected');
        rejected.push(item);
      }
    }
  }
  return { rejected, failure: null };
}

interface GeminiPass {
  fresh: Map<string, string>;
  rejected: number;
  failure: UnavailableError | null;
}

/** Long texts one per request, the short ones together; each rejection is retried once on its own. */
async function translateWithGemini(client: TranslationModel, lang: Lang, pending: SourceItem[]): Promise<GeminiPass> {
  const fresh = new Map<string, string>();
  const short = pending.filter(({ text }) => text.length <= LONG_TEXT_CHARS);
  const batches = [
    ...pending.filter(({ text }) => text.length > LONG_TEXT_CHARS).map((item) => [item]),
    ...(short.length ? [short] : []),
  ];
  const first = await runPass(client, lang, batches, fresh, false);
  const retry = first.failure ? first : await runPass(client, lang, first.rejected.map((item) => [item]), fresh, true);
  return { fresh, rejected: retry.rejected.length, failure: retry.failure };
}

interface Translated {
  item: SourceItem;
  text: string;
}

/**
 * The local model's pass: one text per request, in order, while `deadline` allows. Only short
 * texts: a long `fullplot` is replaced by the movie's `plot` (answered under the fullplot's key,
 * with `sourceKey`) and any other long text is left out. Same validation as Gemini's, no retry.
 */
async function translateLocally(
  db: Db,
  local: LocalModel,
  lang: Lang,
  pending: SourceItem[],
  cache: Map<string, TranslationDoc>,
  deadline: number,
): Promise<{ answered: TranslatedItem[]; fresh: Translated[] }> {
  const plotKeys = pending.flatMap(({ key, text }) =>
    key.endsWith(':fullplot') && text.length > LONG_TEXT_CHARS ? [key.replace(/:fullplot$/, ':plot')] : [],
  );
  const plots = plotKeys.length ? await loadOriginals(db, plotKeys) : new Map<string, string>();
  const plotCache = plotKeys.length ? await lookup(db, lang, plotKeys) : new Map<string, TranslationDoc>();

  const answered: TranslatedItem[] = [];
  const fresh: Translated[] = [];
  for (const requested of pending) {
    let item = requested;
    if (requested.text.length > LONG_TEXT_CHARS) {
      const plotKey = requested.key.replace(/:fullplot$/, ':plot');
      const plot = plots.get(plotKey);
      if (plotKey === requested.key || !plot || plot.length > LONG_TEXT_CHARS) continue;
      item = { key: plotKey, text: plot };
    }
    const substitute = item.key === requested.key ? {} : { sourceKey: item.key };
    const hit = cache.get(item.key) ?? plotCache.get(item.key);
    if (hit && hit.sourceHash === hash(item.text)) {
      answered.push({ key: requested.key, text: hit.text, cached: true, provider: hit.provider ?? 'gemini', ...substitute });
      continue;
    }
    if (detectLanguage(item.text) === lang || Date.now() >= deadline) continue;
    let translated: string;
    try {
      translated = await local.generate({
        messages: [
          { role: 'system', content: localPrompt.replaceAll('{{language}}', LANGUAGES[lang]) },
          { role: 'user', content: item.text },
        ],
        temperature: LOCAL_TEMPERATURE,
        maxTokens: LOCAL_MAX_OUTPUT_TOKENS,
        deadline,
      });
    } catch (err) {
      // Out of time or Ollama failing: the next texts would fail the same way.
      logger.warn({ err, key: item.key }, 'Local translation failed');
      break;
    }
    const reason = translated ? rejectionReason(item.text, translated, lang) : 'missing';
    if (reason !== null) {
      logger.warn({ key: item.key, lang, reason, provider: 'ollama' }, 'Translation rejected');
      continue;
    }
    answered.push({ key: requested.key, text: translated, cached: false, provider: 'ollama', ...substitute });
    fresh.push({ item, text: translated });
  }
  return { answered, fresh };
}

/** Cached entries of `keys` in `lang`, whatever their source hash. */
async function lookup(db: Db, lang: Lang, keys: string[]): Promise<Map<string, TranslationDoc>> {
  try {
    const docs = await db.collection<TranslationDoc>(COLLECTION).find({ lang, key: { $in: keys } }).toArray();
    return new Map(docs.map((doc) => [doc.key, doc]));
  } catch (err) {
    logger.warn({ err }, 'Translation cache lookup failed');
    throw new UnavailableError('mongo_unavailable', 'La caché de traducciones no está disponible.');
  }
}

/** Upserts by `{ key, lang }`: a newer translation (e.g. Gemini's after the local model's) replaces the old one. */
async function store(db: Db, lang: Lang, provider: Provider, model: string, entries: Translated[]): Promise<void> {
  if (entries.length === 0) return;
  const translatedAt = new Date();
  await db
    .collection<TranslationDoc>(COLLECTION)
    .bulkWrite(
      entries.map(({ item, text }) => ({
        updateOne: {
          filter: { key: item.key, lang },
          update: { $set: { sourceHash: hash(item.text), text, provider, model, translatedAt } },
          upsert: true,
        },
      })),
      { ordered: false },
    )
    .catch((err: unknown) => logger.warn({ err }, 'Translation cache write failed'));
}

/**
 * Serves each item from the cache when its source text is unchanged and sends the rest to Gemini
 * (translateWithGemini). A translation that is the original (or nearly) or in another language is
 * never shown nor cached; an item that fails is left out of the answer, so the UI shows the
 * original without the AI label.
 *
 * When Gemini cannot translate anything (no key, quota, rate limit, outage), the local model takes
 * over (fallback.ts, translateLocally). Its cached translations count as missing while Gemini
 * answers, so Gemini's replace them; they are served when Gemini cannot answer.
 */
export async function translate({ db, client, model, local }: TranslateDeps, lang: Lang, items: SourceItem[]): Promise<TranslatedItem[]> {
  if (!db) {
    throw new UnavailableError('mongo_unavailable', 'La caché de traducciones todavía no está disponible.');
  }
  const deadline = Date.now() + DEADLINE_MS;
  const unique = [...new Map(items.map((item) => [item.key, item])).values()];
  const sources = new Map(unique.map((item) => [item.key, item]));
  const found = await lookup(db, lang, [...sources.keys()]);
  const cache = new Map([...found].filter(([key, doc]) => doc.sourceHash === hash(sources.get(key)!.text)));
  const fromGemini = (key: string) => cache.has(key) && (cache.get(key)!.provider ?? 'gemini') === 'gemini';
  // A text already written in the target language (e.g. a new review in Spanish) is shown as is.
  const pending = unique.filter(({ key, text }) => !fromGemini(key) && detectLanguage(text) !== lang);

  let gemini: GeminiPass = { fresh: new Map(), rejected: 0, failure: null };
  if (pending.length > 0) {
    gemini = client
      ? await translateWithGemini(client, lang, pending)
      : { ...gemini, failure: new UnavailableError('no_api_key', 'La traducción automática no está configurada (falta LLM_API_KEY).') };
  }
  await store(db, lang, 'gemini', model, [...gemini.fresh].map(([key, text]) => ({ item: sources.get(key)!, text })));

  // Only when Gemini could not translate anything; what the local model cached may already cover it.
  let localAnswer: TranslatedItem[] = [];
  if (gemini.failure && gemini.fresh.size === 0 && pending.some(({ key }) => !cache.has(key))) {
    const fallback = await chooseFallback(gemini.failure, local);
    const result = await translateLocally(db, fallback, lang, pending, cache, deadline);
    await store(db, lang, 'ollama', fallback.model, result.fresh);
    localAnswer = result.answered;
  }

  const answer = unique.flatMap(({ key }): TranslatedItem[] => {
    const text = gemini.fresh.get(key);
    if (text !== undefined) return [{ key, text, cached: false, provider: 'gemini' }];
    const viaLocal = localAnswer.find((item) => item.key === key);
    if (viaLocal) return [viaLocal];
    const hit = cache.get(key);
    return hit ? [{ key, text: hit.text, cached: true, provider: hit.provider ?? 'gemini' }] : [];
  });
  logger.info(
    {
      lang,
      items: unique.length,
      pending: pending.length,
      gemini: gemini.fresh.size,
      geminiRejected: gemini.rejected,
      geminiFailure: gemini.failure?.reason ?? null,
      local: localAnswer.filter((item) => !item.cached).length,
      answered: answer.length,
    },
    'Translation served',
  );
  return answer;
}

/** Current text of each key (`movie:<id>:plot|fullplot`, `review:<id>:comment`) that still has one. */
async function loadOriginals(db: Db, keys: string[]): Promise<Map<string, string>> {
  const ids = { movie: new Set<string>(), review: new Set<string>() };
  for (const key of keys) {
    const [kind, id] = key.split(':');
    if ((kind === 'movie' || kind === 'review') && id && ObjectId.isValid(id)) ids[kind].add(id);
  }
  const query = (set: Set<string>) => ({ _id: { $in: [...set].map((id) => new ObjectId(id)) } });
  const [movies, reviews] = await Promise.all([
    db.collection('movies').find(query(ids.movie), { projection: { plot: 1, fullplot: 1 } }).toArray(),
    db.collection('reviews').find(query(ids.review), { projection: { comment: 1 } }).toArray(),
  ]);
  const originals = new Map<string, string>();
  const add = (key: string, text: unknown) => typeof text === 'string' && originals.set(key, text);
  for (const movie of movies) {
    add(`movie:${movie._id.toHexString()}:plot`, movie.plot);
    add(`movie:${movie._id.toHexString()}:fullplot`, movie.fullplot);
  }
  for (const review of reviews) add(`review:${review._id.toHexString()}:comment`, review.comment);
  return originals;
}

/**
 * Removes cached translations that are the original text (or nearly) or in another language,
 * left by versions that did not validate the model's output. Entries whose source text changed
 * are left alone: the hash check already ignores them.
 */
export async function purgeUntranslated(db: Db): Promise<void> {
  const collection = db.collection<TranslationDoc>(COLLECTION);
  const docs = await collection.find({}, { projection: { key: 1, lang: 1, text: 1, sourceHash: 1 } }).toArray();
  const originals = await loadOriginals(db, [...new Set(docs.map(({ key }) => key))]);
  const reasons: Record<string, number> = {};
  const removed = [];
  for (const doc of docs) {
    const original = originals.get(doc.key);
    if (original === undefined || hash(original) !== doc.sourceHash) continue;
    const reason = hash(doc.text) === doc.sourceHash ? 'identical' : rejectionReason(original, doc.text, doc.lang);
    if (reason === null) continue;
    reasons[reason] = (reasons[reason] ?? 0) + 1;
    removed.push(doc._id);
    logger.info({ key: doc.key, lang: doc.lang, reason }, 'Removing untranslated cache entry');
  }
  if (removed.length > 0) await collection.deleteMany({ _id: { $in: removed } });
  logger.info({ checked: docs.length, removed: removed.length, reasons }, 'Translation cache checked');
}
