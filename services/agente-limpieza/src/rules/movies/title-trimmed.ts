import type { FieldRule, MovieDoc } from '../types.js';

export const titleTrimmed: FieldRule<MovieDoc> = {
  name: 'title_trimmed',
  apply(movie) {
    if (typeof movie.title !== 'string') return null;
    const title = movie.title.trim().replace(/\s+/g, ' ');
    return title === movie.title ? null : { set: { title }, before: movie.title, after: title };
  },
};
