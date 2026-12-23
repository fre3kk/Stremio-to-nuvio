// Reads a Trakt account as rows to copy from, and works out what it is missing.

import { iso, ms, newPlan, plural, titleKey } from './plan.js';

/** The ids Trakt has for a title, written the way Stremio and Nuvio do, best known first. */
const idNames = ({ imdb, tmdb, tvdb, trakt } = {}) =>
  [imdb, tmdb && `tmdb:${tmdb}`, tvdb && `tvdb:${tvdb}`, trakt && `trakt:${trakt}`].filter(Boolean);

const episodesOf = (seasons = []) =>
  seasons.flatMap((season) => season.episodes.map((episode) => ({ ...episode, season: season.number })));

/** Trakt shortens some lists without saying so, for example for visitors who are not signed in. */
function historyGaps({ movies, shows, stats }) {
  const gap = (counted, read, noun) =>
    counted > read ? [`Trakt counts ${plural(counted, `watched ${noun}`)} but only sent ${read.toLocaleString()}`] : [];
  return [
    ...gap(stats?.movies?.watched, movies.length, 'movie'),
    ...gap(stats?.episodes?.watched, shows.reduce((sum, { seasons }) => sum + episodesOf(seasons).length, 0), 'episode'),
  ];
}

// ---------------------------------------------------------------------------------------------------
// From Trakt

/**
 * Turns a Trakt account into the rows Nuvio uses, so both can be copied the same way.
 *
 * `known` holds the `titleKey` of every title on the account to copy to. Trakt knows several ids per title:
 * one that is already in use there wins, so that a title is not added twice under different ids.
 */
export function traktRows({ watchlist, movies, shows, playback, stats }, known = new Set(), { imdbOnly = false } = {}) {
  const library = [];
  const skipped = [];
  const skip = (category, name, reason) => skipped.push({ category, name, reason });
  // Two Trakt entries can share an id. Keyed by title and episode, the most recent one stays.
  const watched = new Map();
  const resumePoints = new Map();
  const keepLatest = (map, row, time) => {
    const key = `${row.content_id}|${row.season}|${row.episode}`;
    if (!(map.get(key)?.time > time)) map.set(key, { time, row });
  };

  /** The id to file a title under, or null after reporting that there is none. */
  const idFor = (category, type, { title, ids }) => {
    const names = idNames(ids);
    const usable = names.find((id) => id.startsWith('tt') || (!imdbOnly && id.startsWith('tmdb:')));
    const id = names.find((name) => known.has(titleKey(type, name))) ?? usable;
    if (!id) skip(category, title, `Trakt has no ${imdbOnly ? 'IMDb' : 'IMDb or TMDB'} ID for it`);
    return id;
  };

  for (const { type: listed, listed_at: listedAt, movie, show } of watchlist) {
    if (listed !== 'movie' && listed !== 'show') continue; // Single seasons and episodes can be listed too.
    const media = movie ?? show;
    const type = movie ? 'movie' : 'series';
    const id = idFor('library', type, media);
    if (!id) continue;
    library.push({ content_id: id, content_type: type, name: media.title, release_info: media.year ? String(media.year) : null, added_at: ms(listedAt) });
  }

  for (const { movie, last_watched_at: time } of movies) {
    const id = idFor('watched', 'movie', movie);
    if (id) keepLatest(watched, { content_id: id, content_type: 'movie', title: movie.title, season: null, episode: null, watched_at: ms(time) }, ms(time));
  }

  for (const { show, seasons, last_watched_at: latest } of shows) {
    const episodes = episodesOf(seasons);
    const id = episodes.length ? idFor('watched', 'series', show) : null;
    if (!id) continue;
    for (const { season, number, last_watched_at: date } of episodes) {
      const time = ms(date) || ms(latest);
      keepLatest(watched, { content_id: id, content_type: 'series', title: show.title, season, episode: number, watched_at: time }, time);
    }
  }

  for (const gap of historyGaps({ movies, shows, stats })) skip('watched', 'Trakt history', gap);

  for (const { movie, show, episode, progress, paused_at: pausedAt } of playback) {
    const media = movie ?? show;
    const type = movie ? 'movie' : 'series';
    const id = media && idFor('progress', type, media);
    if (!id) continue;
    // Trakt stores a percentage. Both other services need a position, which takes the length.
    const minutes = (movie ?? episode)?.runtime;
    if (!minutes) {
      skip('progress', media.title, 'Trakt does not know how long it is');
      continue;
    }
    // Only IMDb ids have a standard way to name an episode's video.
    if (!movie && !id.startsWith('tt')) {
      skip('progress', media.title, 'the episode being watched could not be identified');
      continue;
    }
    const duration = minutes * 60000;
    const row = {
      content_id: id,
      content_type: type,
      title: media.title,
      video_id: movie ? id : `${id}:${episode.season}:${episode.number}`,
      season: movie ? null : episode.season,
      episode: movie ? null : episode.number,
      position: Math.round((duration * progress) / 100),
      duration,
      last_watched: ms(pausedAt),
    };
    keepLatest(resumePoints, row, row.last_watched);
  }

  const rowsOf = (map) => [...map.values()].map(({ row }) => row);
  return { library, watched: rowsOf(watched), progress: rowsOf(resumePoints), addons: [], skipped };
}

// ---------------------------------------------------------------------------------------------------
// To Trakt

/** Turns an id from Stremio or Nuvio into the form Trakt looks titles up by, or null. */
function parseId(type, id) {
  if (/^tt\d+$/.test(id)) return { imdb: id };
  const [, source, number] = String(id).match(/^(tmdb|tvdb|trakt):(\d+)$/) ?? [];
  return source && !(source === 'tvdb' && type === 'movie') ? { [source]: Number(number) } : null;
}

/**
 * Collects what a Trakt account is missing, with the same methods as the planner for Nuvio in migrate.js.
 *
 * Trakt files a repeated view as another play, so a view only counts as missing if neither Trakt nor the
 * receipts of this session have it. Resume points are left out: Trakt would date them all today.
 */
export function traktPlanner(account) {
  const plan = newPlan();
  const { sent, unknown, unclear, unconfirmed } = account.receipts;
  const skip = (category, name, reason) => plan.skipped.push({ category, name, reason });

  // Every title by each of its ids, so that it is recognised under whichever one the other account uses.
  const titles = new Map();
  const newTitle = (ids) => ({ ids, watched: new Set(), listed: false });
  const register = (type, { ids }) => {
    const keys = idNames(ids).map((id) => titleKey(type, id));
    const title = titles.get(keys.find((key) => titles.has(key))) ?? newTitle({ trakt: ids.trakt });
    for (const key of keys) titles.set(key, title);
    return title;
  };
  for (const { type, movie, show } of account.watchlist) {
    if (type === 'movie' || type === 'show') register(movie ? 'movie' : 'series', movie ?? show).listed = true;
  }
  for (const { movie } of account.movies) register('movie', movie).watched.add('null|null');
  for (const { show, seasons } of account.shows) {
    const { watched } = register('series', show);
    for (const { season, number } of episodesOf(seasons)) watched.add(`${season}|${number}`);
  }

  /** The title on Trakt, or null after reporting why it cannot be there. */
  const find = (category, { id, type, name }) => {
    if (type !== 'movie' && type !== 'series') return void skip(category, name || id, 'Trakt only has movies and shows');
    const key = titleKey(type, id);
    if (!titles.has(key)) {
      const ids = parseId(type, id);
      if (!ids) return void skip(category, name || id, `Trakt cannot look up its ID, ${id}`);
      titles.set(key, newTitle(ids));
    }
    return titles.get(key);
  };
  const add = (category, { id, type, name }, detail, rows) => plan[category].push({ id, name: name || id, type, count: rows.length, detail, rows });
  const candidates = [];
  /** Titles that were watched, although it could not be worked out what of them. */
  const alsoStarted = new Set();
  const markStarted = ({ type, id }) => alsoStarted.add(titleKey(type, id));

  return {
    plan,
    markStarted,

    addLibrary(title, addedAt) {
      candidates.push({ title, addedAt });
    },

    addWatched(title, seen) {
      const known = find('watched', title);
      if (!known) return;
      const isSeries = title.type === 'series';
      const views = seen.filter(({ season, episode }) => (season !== null && episode !== null) === isSeries);
      if (!views.length) {
        markStarted(title);
        return skip('watched', title.name || title.id, 'it is marked as a whole, without individual episodes');
      }
      const rows = [];
      let refused = 0;
      for (const { season, episode, time, approximate } of views) {
        const key = `watched|${titleKey(title.type, title.id)}|${season}|${episode}`;
        if (known.watched.has(`${season}|${episode}`) || sent.has(key)) plan.present.watched++;
        else if (unknown.has(key)) refused++;
        else rows.push({ key, type: title.type, ids: known.ids, season, episode, watched_at: approximate || !time ? 'unknown' : iso(time) });
        known.watched.add(`${season}|${episode}`);
      }
      if (refused) skip('watched', title.name || title.id, isSeries ? `Trakt does not have ${plural(refused, 'episode')} of it` : 'Trakt does not have it');
      if (!rows.length) return;
      const dated = rows.filter((row) => row.watched_at !== 'unknown');
      add('watched', title, {
        episodes: isSeries ? rows.map(({ season, episode }) => [season, episode]) : null,
        time: Math.max(0, ...dated.map((row) => ms(row.watched_at))),
        undated: rows.length - dated.length,
        unlists: known.listed,
      }, rows);
    },

    addProgress() {},

    finish() {
      plan.skipped = plan.skipped.filter(({ category }) => category !== 'progress');
      // Trakt takes a title off the watchlist as soon as any of it is watched, so adding those is pointless.
      plan.started = 0;
      // Titles sent in this session take up room even while Trakt's list does not show them yet.
      const unseen = candidates.filter(({ title: { type, id } }) => sent.has(`library|${titleKey(type, id)}`) && !titles.get(titleKey(type, id))?.listed);
      const room = account.watchlistLimit ? Math.max(0, account.watchlistLimit - account.watchlist.length - unseen.length) : Infinity;
      let left = 0;
      for (const { title } of candidates.sort((a, b) => b.addedAt - a.addedAt)) {
        const known = find('library', title);
        if (!known) continue;
        const key = `library|${titleKey(title.type, title.id)}`;
        if (known.listed || sent.has(key)) plan.present.library++;
        else if (known.watched.size || alsoStarted.has(titleKey(title.type, title.id))) plan.started++;
        else if (unknown.has(key)) skip('library', title.name || title.id, 'Trakt does not have it');
        else if (plan.library.length >= room) left++;
        else {
          known.listed = true;
          add('library', title, { watchlist: true }, [{ key, type: title.type, ids: known.ids }]);
        }
      }
      if (left) skip('library', 'Trakt watchlist', `it holds ${plural(account.watchlistLimit, 'title')} at most, so the ${plural(left, 'title')} you added first do not fit`);
      if (unconfirmed) skip('watched', 'Trakt', `it confirmed ${plural(unconfirmed, 'item')} fewer than were sent. Check there before you copy them again`);

      const gaps = historyGaps(account);
      if (plan.watched.some(({ rows }) => rows.some(({ key }) => unclear.has(key)))) plan.caution = 'The last copy to Trakt was interrupted, so it may already have some of these views.';
      else if (account.copiedEarlier) plan.caution = 'WatchFerry copied to Trakt less than two hours ago, before this page was loaded or in another tab, and Trakt can take a while to show new views. It may already have some of these.';
      else if (gaps.length) plan.caution = `${gaps.join('. ')}. Some of these views may already be there.`;
      return plan;
    },
  };
}
