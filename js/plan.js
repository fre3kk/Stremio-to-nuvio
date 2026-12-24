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

/** The ids a service has for a title, written the way Stremio and Nuvio do, best known first. */
export const idNames = ({ imdb, tmdb, tvdb, trakt } = {}) =>
  [imdb, tmdb && `tmdb:${tmdb}`, tvdb && `tvdb:${tvdb}`, trakt && `trakt:${trakt}`].filter(Boolean);

/**
 * Collects the titles of another service as the rows Nuvio uses, so all can be copied the same way.
 *
 * `known` holds the `titleKey` of every title on the account to copy to. A service can know several ids per title:
 * one that is already in use there wins, so that a title is not added twice under different ids.
 */
export function rowCollector(service, known, { imdbOnly = false } = {}) {
  const library = [];
  const skipped = [];
  const skip = (category, name, reason) => skipped.push({ category, name, reason });
  // Two entries can share an id. Keyed by title and episode, the most recent one stays.
  const watched = new Map();
  const resumePoints = new Map();
  const keepLatest = (map, row, time) => {
    const key = `${titleKey(row.content_type, row.content_id)}|${row.season}|${row.episode}`;
    if (!(map.get(key)?.time > time)) map.set(key, { time, row });
  };
  const rowsOf = (map) => [...map.values()].map(({ row }) => row);

  return {
    skip,

    /** The id to file a title under, or null after reporting that there is none. */
    idFor(category, type, { title, ids }) {
      const names = idNames(ids);
      const usable = names.find((id) => id.startsWith('tt') || (!imdbOnly && id.startsWith('tmdb:')));
      const id = names.find((name) => known.has(titleKey(type, name))) ?? usable;
      if (!id) skip(category, title, `${service} has no ${imdbOnly ? 'IMDb' : 'IMDb or TMDB'} ID for it`);
      return id ?? null;
    },

    addLibrary(id, type, { title, year }, time) {
      library.push({ content_id: id, content_type: type, name: title, release_info: year ? String(year) : null, added_at: time });
    },

    addWatched(id, type, title, { season = null, episode = null, time }) {
      keepLatest(watched, { content_id: id, content_type: type, title, season, episode, watched_at: time }, time);
    },

    addProgress(id, type, title, { season = null, episode = null, position, duration, time }) {
      // Only IMDb ids have a standard way to name an episode's video.
      if (type !== 'movie' && !id.startsWith('tt')) return skip('progress', title, 'the episode being watched could not be identified');
      const videoId = type === 'movie' ? id : `${id}:${season}:${episode}`;
      const row = { content_id: id, content_type: type, title, video_id: videoId, season, episode, position, duration, last_watched: time };
      keepLatest(resumePoints, row, time);
    },

    rows: () => ({ library, watched: rowsOf(watched), progress: rowsOf(resumePoints), addons: [], skipped }),
  };
}
