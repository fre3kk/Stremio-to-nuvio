// Pieces shared by everything that compares accounts.
//
// A plan holds one entry per title or addon in each category: `{ id, name, type, count, detail, … }`.
// `detail` is what the person reviews (see changes.js); the remaining fields are what gets written.

export function newPlan() {
  return {
    library: [],
    watched: [],
    progress: [],
    addons: [],
    present: { library: 0, watched: 0, progress: 0, addons: 0 },
    skipped: [],
  };
}

export const ms = (date) => Date.parse(date ?? '') || 0;
export const iso = (time) => new Date(time).toISOString();
export const plural = (count, noun) => `${count.toLocaleString()} ${noun}${count === 1 ? '' : 's'}`;

/** Identifies a title across services. TMDB numbers movies and shows separately, so the type is part of it. */
export const titleKey = (type, id) => `${/^(movie|film)$/i.test(type) ? 'movie' : 'series'}|${id}`;
