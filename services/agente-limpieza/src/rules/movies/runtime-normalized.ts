import type { FieldRule, MovieDoc } from '../types.js';

/** Minutes from "100", "100 min" or "1h 35m"; null when the text is not one of those forms. */
function parseRuntimeText(text: string): number | null {
  const value = text.trim().toLowerCase();
  const minutes = /^(-?\d+)\s*(?:min)?$/.exec(value);
  if (minutes) return Math.abs(Number(minutes[1]));
  const hours = /^(\d+)\s*h(?:\s*(\d+)\s*m)?$/.exec(value);
  if (hours) return Number(hours[1]) * 60 + Number(hours[2] ?? 0);
  return null;
}

export const runtimeNormalized: FieldRule<MovieDoc> = {
  name: 'runtime_normalized',
  apply(movie) {
    const { runtime: before } = movie;
    if (before === null || before === undefined) return null;
    let runtime: number | null = null;
    if (typeof before === 'number') {
      runtime = Number.isInteger(before) ? Math.abs(before) : null;
    } else if (typeof before === 'string') {
      runtime = parseRuntimeText(before);
    }
    return runtime === before ? null : { set: { runtime }, before, after: runtime };
  },
};
