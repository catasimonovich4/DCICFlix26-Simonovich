import type { Lang } from './translate.js';

type Detected = Lang | 'en';

// Frequent words that belong to a single language among these five; shared ones ("de", "la",
// "que", "con", "una", "il", "por"...) are left out so each hit points to one language.
const MARKERS: Record<Detected, ReadonlySet<string>> = {
  en: new Set(['the', 'and', 'is', 'of', 'to', 'with', 'that', 'this', 'was', 'are', 'his', 'her', 'they', 'for', 'but', 'from', 'it', 'have', 'were', 'be']),
  es: new Set(['el', 'los', 'las', 'y', 'es', 'pero', 'muy', 'sus', 'más', 'cuando', 'también', 'después', 'hay', 'fue', 'sin', 'ella', 'ellos']),
  pt: new Set(['os', 'é', 'não', 'uma', 'um', 'mas', 'muito', 'muita', 'seu', 'ele', 'são', 'dos', 'das', 'em', 'na', 'pelo', 'pela', 'também', 'você', 'isso']),
  fr: new Set(['le', 'les', 'et', 'est', 'des', 'une', 'du', 'avec', 'pour', 'mais', 'très', 'elle', 'sont', 'dans', 'qui', 'pas', 'ses', 'ce', 'cette', 'leur']),
  it: new Set(['gli', 'è', 'della', 'delle', 'degli', 'dei', 'per', 'ma', 'molto', 'che', 'sono', 'nel', 'nella', 'alla', 'anche', 'questo', 'questa', 'suoi']),
};

const MIN_MARKERS = 3;
// Below this many words the marker counts say too little to judge the language.
const MIN_WORDS_FOR_LANGUAGE = 8;
const MIN_WORDS_FOR_SIMILARITY = 20;
const MAX_SHARED_WORDS = 0.6;

function words(text: string): string[] {
  return text.toLowerCase().match(/\p{L}+/gu) ?? [];
}

/** The language with the most marker words, or null if no language clearly stands out. */
export function detectLanguage(text: string): Detected | null {
  const tokens = words(text);
  if (tokens.length < MIN_WORDS_FOR_LANGUAGE) return null;
  const hits = (Object.keys(MARKERS) as Detected[])
    .map((lang) => ({ lang, count: tokens.filter((token) => MARKERS[lang].has(token)).length }))
    .sort((a, b) => b.count - a.count);
  const [best, second] = hits as [{ lang: Detected; count: number }, { lang: Detected; count: number }];
  return best.count >= MIN_MARKERS && best.count > second.count ? best.lang : null;
}

/** Share of the original's words (with repetitions) that reappear in the translation. */
function sharedWords(original: string[], translated: string[]): number {
  const remaining = new Map<string, number>();
  for (const word of translated) remaining.set(word, (remaining.get(word) ?? 0) + 1);
  let shared = 0;
  for (const word of original) {
    const count = remaining.get(word) ?? 0;
    if (count > 0) {
      shared++;
      remaining.set(word, count - 1);
    }
  }
  return shared / original.length;
}

/**
 * Why a translation must not be shown or cached (the model returned the original, a lightly
 * edited copy of it, or text in another language), or null if it looks like a real translation.
 */
export function rejectionReason(original: string, translated: string, lang: Lang): string | null {
  const source = words(original);
  const target = words(translated);
  if (source.length >= 4 && source.join(' ') === target.join(' ')) return 'identical';
  if (source.length > MIN_WORDS_FOR_SIMILARITY && sharedWords(source, target) > MAX_SHARED_WORDS) return 'too_similar';
  const detected = detectLanguage(translated);
  if (detected && detected !== lang) return `wrong_language:${detected}`;
  return null;
}
