import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { Db } from 'mongodb';
import { LlmUnavailableError, QuotaExhaustedError, type GeminiClient } from './gemini.js';
import { logger } from './logger.js';

export const LANGUAGES = { es: 'Spanish', pt: 'Portuguese', fr: 'French', it: 'Italian' } as const;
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

export type UnavailableReason = 'no_api_key' | 'quota_exhausted' | 'llm_unavailable' | 'mongo_unavailable';

export class TranslationUnavailableError extends Error {
  constructor(
    readonly reason: UnavailableReason,
    message: string,
  ) {
    super(message);
  }
}

const COLLECTION = 'translations';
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
 * Serves each item from the cache when its source text is unchanged and sends every other item
 * to the LLM in a single request. Items the model did not return correctly are left out of the
 * answer (the UI keeps showing their original text) and are retried on the next call.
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
  const missing = unique.filter(({ key }) => !cached.has(key));

  const fresh = new Map<string, string>();
  if (missing.length > 0) {
    if (!client) {
      throw new TranslationUnavailableError('no_api_key', 'La traducción automática no está configurada (falta LLM_API_KEY).');
    }
    const input = JSON.stringify({
      targetLanguage: LANGUAGES[lang],
      texts: missing.map(({ text }, index) => ({ id: String(index), text })),
    });
    let response: string;
    try {
      response = await client.generateJson(prompt, input, RESPONSE_SCHEMA);
    } catch (err) {
      if (err instanceof QuotaExhaustedError) {
        logger.warn({ err }, 'LLM daily quota exhausted');
        throw new TranslationUnavailableError('quota_exhausted', 'Se agotó el cupo diario del modelo de lenguaje.');
      }
      if (err instanceof LlmUnavailableError) {
        logger.warn({ err }, 'LLM unavailable');
        throw new TranslationUnavailableError('llm_unavailable', 'El modelo de lenguaje no está disponible en este momento.');
      }
      throw err;
    }
    for (const [key, text] of parseResponse(response, missing)) fresh.set(key, text);
    if (fresh.size === 0) {
      throw new TranslationUnavailableError('llm_unavailable', 'El modelo de lenguaje no devolvió traducciones válidas.');
    }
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

  logger.info({ lang, items: unique.length, cached: cached.size, translated: fresh.size, failed: missing.length - fresh.size }, 'Translation served');
  return unique.flatMap(({ key }): TranslatedItem[] => {
    const hit = cached.get(key);
    if (hit !== undefined) return [{ key, text: hit, cached: true }];
    const text = fresh.get(key);
    return text === undefined ? [] : [{ key, text, cached: false }];
  });
}
