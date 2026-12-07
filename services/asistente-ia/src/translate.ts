import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { ObjectId, type Db } from 'mongodb';
import { LlmUnavailableError, QuotaExhaustedError, RateLimitedError, type GeminiClient } from './gemini.js';
import { logger } from './logger.js';
import { detectLanguage, rejectionReason } from './quality.js';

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
}

interface TranslationDoc {
  key: string;
  lang: Lang;
  sourceHash: string;
  text: string;
  model: string;
  translatedAt: Date;
}

export type UnavailableReason = 'no_api_key' | 'quota_exhausted' | 'rate_limited' | 'llm_unavailable' | 'mongo_unavailable';

export class TranslationUnavailableError extends Error {
  constructor(
    readonly reason: UnavailableReason,
    message: string,
  ) {
    super(message);
  }
}

const COLLECTION = 'translations';
// Longer texts (usually a fullplot) go in a request of their own: in a batch with short reviews
// the model sometimes returned them untranslated.
const LONG_TEXT_CHARS = 800;
// At temperature 0 the same input gets the same wrong answer again; the retry varies a little.
const RETRY_TEMPERATURE = 0.4;
const PROMPT_PATH = new URL('../prompts/translate.md', import.meta.url);
const prompt = await readFile(PROMPT_PATH, 'utf8');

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
 * One LLM request for `batch`; an API failure comes back as the error to answer with. A retry
 * tells the model what went wrong, since it is only sent after a rejected translation.
 */
async function requestTranslations(
  client: GeminiClient,
  lang: Lang,
  batch: SourceItem[],
  isRetry: boolean,
): Promise<Map<string, string> | TranslationUnavailableError> {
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
    if (err instanceof QuotaExhaustedError) {
      logger.warn({ err }, 'LLM daily quota exhausted');
      return new TranslationUnavailableError('quota_exhausted', 'Se agotó el cupo diario del modelo de lenguaje.');
    }
    if (err instanceof RateLimitedError) {
      logger.warn({ err }, 'LLM per-minute limit reached');
      return new TranslationUnavailableError('rate_limited', 'Se alcanzó el límite por minuto del modelo de lenguaje.');
    }
    if (err instanceof LlmUnavailableError) {
      logger.warn({ err }, 'LLM unavailable');
      return new TranslationUnavailableError('llm_unavailable', 'El modelo de lenguaje no está disponible en este momento.');
    }
    throw err;
  }
}

/**
 * Sends each batch in turn and adds the accepted translations to `accepted`. Stops at the first
 * API failure, since the next requests would fail the same way.
 */
async function runPass(
  client: GeminiClient,
  lang: Lang,
  batches: SourceItem[][],
  accepted: Map<string, string>,
  isRetry: boolean,
): Promise<{ rejected: SourceItem[]; failure: TranslationUnavailableError | null }> {
  const rejected: SourceItem[] = [];
  for (const batch of batches) {
    const results = await requestTranslations(client, lang, batch, isRetry);
    if (results instanceof TranslationUnavailableError) return { rejected, failure: results };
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

/**
 * Serves each item from the cache when its source text is unchanged and sends the rest to the LLM:
 * texts over LONG_TEXT_CHARS one per request, the others together in one request. A translation
 * that is the original (or nearly) or in another language is rejected and retried once on its
 * own; if it fails again the item is left out of the answer, so the UI shows the original without
 * the AI label. Only accepted translations are cached.
 */
export async function translate(
  db: Db | null,
  client: GeminiClient | null,
  model: string,
  lang: Lang,
  items: SourceItem[],
): Promise<TranslatedItem[]> {
  if (!db) {
    throw new TranslationUnavailableError('mongo_unavailable', 'La caché de traducciones todavía no está disponible.');
  }
  const unique = [...new Map(items.map((item) => [item.key, item])).values()];
  const hashes = new Map(unique.map((item) => [item.key, hash(item.text)]));

  const collection = db.collection<TranslationDoc>(COLLECTION);
  let cachedDocs: TranslationDoc[];
  try {
    cachedDocs = await collection.find({ lang, key: { $in: unique.map(({ key }) => key) } }).toArray();
  } catch (err) {
    logger.warn({ err }, 'Translation cache lookup failed');
    throw new TranslationUnavailableError('mongo_unavailable', 'La caché de traducciones no está disponible.');
  }
  const cached = new Map(
    cachedDocs.filter((doc) => doc.sourceHash === hashes.get(doc.key)).map((doc) => [doc.key, doc.text]),
  );
  // A text already written in the target language (e.g. a new review in Spanish) is shown as is.
  const pending = unique.filter(({ key, text }) => !cached.has(key) && detectLanguage(text) !== lang);

  const fresh = new Map<string, string>();
  const rejected: SourceItem[] = [];
  if (pending.length > 0) {
    if (!client) {
      throw new TranslationUnavailableError('no_api_key', 'La traducción automática no está configurada (falta LLM_API_KEY).');
    }
    const short = pending.filter(({ text }) => text.length <= LONG_TEXT_CHARS);
    const batches = [
      ...pending.filter(({ text }) => text.length > LONG_TEXT_CHARS).map((item) => [item]),
      ...(short.length ? [short] : []),
    ];
    const first = await runPass(client, lang, batches, fresh, false);
    const retry = first.failure ? first : await runPass(client, lang, first.rejected.map((item) => [item]), fresh, true);
    rejected.push(...retry.rejected);
    const failure = retry.failure;
    if (failure && fresh.size === 0) throw failure;

    if (fresh.size > 0) {
      const translatedAt = new Date();
      await collection
        .bulkWrite(
          [...fresh].map(([key, text]) => ({
            updateOne: {
              filter: { key, lang },
              update: { $set: { sourceHash: hashes.get(key)!, text, model, translatedAt } },
              upsert: true,
            },
          })),
          { ordered: false },
        )
        .catch((err: unknown) => logger.warn({ err }, 'Translation cache write failed'));
    }
  }

  logger.info(
    { lang, items: unique.length, cached: cached.size, translated: fresh.size, rejected: rejected.length, alreadyInLanguage: unique.length - cached.size - pending.length },
    'Translation served',
  );
  return unique.flatMap(({ key }): TranslatedItem[] => {
    const hit = cached.get(key);
    if (hit !== undefined) return [{ key, text: hit, cached: true }];
    const text = fresh.get(key);
    return text === undefined ? [] : [{ key, text, cached: false }];
  });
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
