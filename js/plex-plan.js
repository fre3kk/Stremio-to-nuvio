// Reads a Plex account as rows to copy from.
//
// A server forgets the ids of titles that were deleted from it, and keeps only their plays: a name, a release date and
// for episodes the season and number. Those titles are looked up by name, and every one found that way says so in the review.

import { mapLimit } from './http.js';
import { plural, rowCollector, titleKey } from './plan.js';

const LOOKUPS_AT_ONCE = 6;
const DAY = 24 * 60 * 60 * 1000;
/** Release dates differ a little between sources and time zones. */
const SAME_DATE = 3 * DAY;
/** A release in another country can come months later. Further apart, it may be another title of the same name. */
const SAME_RELEASE = 180 * DAY;
const CANDIDATES = 5;
const EPISODES_CHECKED = 12;

const time = (seconds) => (seconds > 0 ? seconds * 1000 : 0);
const has = (value) => value !== undefined && value !== null;

function idsOf({ Guid = [] }) {
  const ids = {};
  for (const { id } of Guid) {
    const [, source, value] = String(id).match(/^(imdb|tmdb|tvdb):\/\/(\w+)$/) ?? [];
    if (source) ids[source] ??= value;
  }
  return ids;
}

// ---------------------------------------------------------------------------------------------------
// Looking up deleted titles

/** Plex adds a year or country to some names, as in “The Office (US)”. */
const plainName = (name) => String(name).replace(/\s*\([^()]*\)\s*$/, '') || String(name);
const comparable = (name) =>
  plainName(name).normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replaceAll('&', ' and ').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const yearOf = ({ releaseInfo, year } = {}) => Number(String(releaseInfo ?? year ?? '').match(/^\d{4}/)?.[0]) || null;
const isNear = (a, b, margin = SAME_DATE) => Math.abs(Date.parse(a) - Date.parse(b)) <= margin;

const found = (meta, sure) => ({ id: meta.id, name: meta.name, year: yearOf(meta), sure });
const NOT_FOUND = { reason: 'it was deleted from Plex, and its name does not point to one title' };
const NO_ANSWER = { reason: 'it was deleted from Plex, and the title search did not answer' };

/** Finds a movie by name and release date. `sure` is false when only one of the two fits well. */
export async function findMovie({ title, date }, resolver) {
  const year = Number(String(date ?? '').slice(0, 4));
  if (!year) return { reason: 'it was deleted from Plex, which did not keep its release date' };
  const metas = await resolver.search('movie', plainName(title));
  if (!metas) return NO_ANSWER;

  const thatYear = metas.filter((meta) => Math.abs(yearOf(meta) - year) <= 1);
  const named = thatYear.filter((meta) => comparable(meta.name) === comparable(title));
  // Without the name, Plex may have it in another language. The search knows those, so its first result is a fair guess.
  const options = named.length ? named : thatYear.filter((meta) => meta === metas[0]);
  const released = await Promise.all(options.map(async ({ id }) => (await resolver.resolve('movie', id))?.released));
  const within = (margin) => options.filter((option, index) => isNear(released[index], date, margin));

  const sameDate = within(SAME_DATE);
  if (sameDate.length === 1) return found(sameDate[0], true);
  if (options.length !== 1) return NOT_FOUND;
  return found(options[0], named.length === 1 && within(SAME_RELEASE).length === 1);
}

/** Finds a show by name and by when its watched episodes aired. `sure` is false when the dates do not confirm it. */
export async function findShow({ title, episodes }, resolver) {
  const metas = await resolver.search('series', plainName(title));
  if (!metas) return NO_ANSWER;
  const isNamed = (meta) => comparable(meta.name) === comparable(title);
  const named = metas.filter(isNamed);
  const options = [...named, ...metas.filter((meta) => !isNamed(meta))].slice(0, CANDIDATES);

  const step = Math.max(1, Math.floor(episodes.length / EPISODES_CHECKED));
  const checked = episodes.filter((episode, index) => index % step === 0).slice(0, EPISODES_CHECKED);
  const scores = await Promise.all(
    options.map(async ({ id }) => {
      const videos = (await resolver.resolve('series', id))?.videos ?? [];
      const aired = new Map(videos.map((video) => [`${video.season}|${video.episode ?? video.number}`, video.released ?? video.firstAired]));
      const keyOf = ({ season, episode }) => `${season}|${episode}`;
      return {
        dated: checked.filter((episode) => isNear(aired.get(keyOf(episode)), episode.date)).length,
        complete: checked.every((episode) => aired.has(keyOf(episode))),
      };
    }),
  );
  const top = Math.max(0, ...scores.map(({ dated }) => dated));
  const winners = options.filter((option, index) => scores[index].dated === top);
  if (top > 0 && top >= checked.length / 2 && winners.length === 1) return found(winners[0], true);

  // Some episode lists have wrong dates. The best known title with that name, or else the first result, is a fair guess
  // as long as it has the episodes.
  const guess = options.find((option, index) => scores[index].complete && (named.length ? isNamed(option) : option === metas[0]));
  return guess ? found(guess, false) : NOT_FOUND;
}

// ---------------------------------------------------------------------------------------------------
// From Plex

/** Gathers the plays of deleted titles by movie, or by show. Plays that still link to a title are left out. */
function deletedTitles(history) {
  const titles = new Map();
  let unnamed = 0;
  for (const play of history) {
    if (has(play.ratingKey)) continue;
    const isMovie = play.type === 'movie';
    const title = isMovie ? play.title : play.grandparentTitle;
    if (!title || (!isMovie && !(has(play.parentIndex) && has(play.index)))) {
      unnamed++;
      continue;
    }
    const date = play.originallyAvailableAt;
    const key = isMovie ? `movie|${title}|${date}` : `show|${play.grandparentRatingKey ?? play.grandparentKey ?? title}|${title}`;
    if (!titles.has(key)) titles.set(key, { isMovie, title, date, showKey: play.grandparentRatingKey, plays: [] });
    titles.get(key).plays.push({ season: play.parentIndex, episode: play.index, date, time: time(play.viewedAt) });
  }
  return { titles: [...titles.values()], unnamed };
}

/**
 * Turns a Plex account into the rows Nuvio uses. See `rowCollector` for `known` and `options`. `matches` tells, by
 * `titleKey`, which titles were found by name.
 */
export async function plexRows(account, known, options, resolver, onProgress = () => {}) {
  const { watchlist, movies, shows, episodes, started, history } = account;
  const { skip, idFor, addLibrary, addWatched, addProgress, rows } = rowCollector('Plex', known, options);
  const certain = new Set();
  const matches = new Map();

  // Plex does not say when a title was listed, so they count as added now, in the same order.
  const now = Date.now();
  watchlist.forEach((item, index) => {
    if (item.type !== 'movie' && item.type !== 'show') return;
    const type = item.type === 'movie' ? 'movie' : 'series';
    const id = idFor('library', type, { title: item.title, ids: idsOf(item) });
    if (id) addLibrary(id, type, item, now - index * 1000);
  });

  for (const movie of movies) {
    const id = idFor('watched', 'movie', { title: movie.title, ids: idsOf(movie) });
    if (!id) continue;
    addWatched(id, 'movie', movie.title, { time: time(movie.lastViewedAt) });
    certain.add(titleKey('movie', id));
  }

  const showsByKey = new Map(shows.map((show) => [String(show.ratingKey), show]));
  const showIds = new Map();
  /** The id of a show on the server, reporting a missing one only once per category. */
  const showId = (category, key, title) => {
    const cached = `${category}|${key}`;
    if (!showIds.has(cached)) showIds.set(cached, idFor(category, 'series', { title, ids: idsOf(showsByKey.get(String(key)) ?? {}) }));
    return showIds.get(cached);
  };
  for (const { grandparentRatingKey: key, grandparentTitle: title, parentIndex: season, index: episode, lastViewedAt } of episodes) {
    if (!has(season) || !has(episode)) continue;
    const id = showId('watched', key, title);
    if (!id) continue;
    addWatched(id, 'series', title, { season, episode, time: time(lastViewedAt) });
    certain.add(titleKey('series', id));
  }

  for (const item of started) {
    const isMovie = item.type === 'movie';
    const title = isMovie ? item.title : item.grandparentTitle;
    const id = isMovie ? idFor('progress', 'movie', { title, ids: idsOf(item) }) : showId('progress', item.grandparentRatingKey, title);
    if (!id) continue;
    if (!(item.duration > 0)) {
      skip('progress', title, 'Plex does not know how long it is');
      continue;
    }
    const point = { position: item.viewOffset, duration: item.duration, time: time(item.lastViewedAt) };
    addProgress(id, isMovie ? 'movie' : 'series', title, isMovie ? point : { season: item.parentIndex, episode: item.index, ...point });
  }

  const marked = new Set([...movies, ...episodes].map(({ ratingKey }) => String(ratingKey)));
  const unmarked = new Set(history.filter(({ ratingKey }) => has(ratingKey) && !marked.has(String(ratingKey))).map((play) => play.grandparentTitle ?? play.title));
  for (const title of unmarked) skip('watched', title, 'Plex has plays of it that it no longer marks as watched');

  const { titles, unnamed } = deletedTitles(history);
  if (unnamed) skip('watched', 'Plex history', `${plural(unnamed, 'play')} of deleted titles did not keep a name or episode number`);
  const usesTmdb = [...known].some((key) => key.includes('|tmdb:'));
  let done = 0;
  const results = await mapLimit(titles, LOOKUPS_AT_ONCE, async ({ isMovie, title, date, showKey, plays }) => {
    const ids = !isMovie && idsOf(showsByKey.get(String(showKey)) ?? {}); // The show can outlive its episodes.
    const result = ids?.imdb ? { ids } : await (isMovie ? findMovie({ title, date }, resolver) : findShow({ title, episodes: plays }, resolver));
    // The other account can have the title under its TMDB id.
    if (result.id && usesTmdb) result.tmdb = (await resolver.resolve(isMovie ? 'movie' : 'series', result.id))?.moviedb_id;
    onProgress(++done, titles.length);
    return result;
  });
  results.forEach((result, index) => {
    const { isMovie, title, plays } = titles[index];
    const type = isMovie ? 'movie' : 'series';
    if (result.reason) return skip('watched', title, result.reason);
    const id = idFor('watched', type, { title, ids: result.ids ?? { imdb: result.id, tmdb: result.tmdb } });
    if (!id) return;
    for (const play of plays) addWatched(id, type, title, isMovie ? { time: play.time } : play);
    const key = titleKey(type, id);
    if (result.ids) return certain.add(key);
    const match = matches.get(key) ?? { from: [], name: result.name, year: result.year, sure: true };
    if (!match.from.includes(title)) match.from.push(title);
    match.sure &&= result.sure;
    matches.set(key, match);
  });
  for (const [key, match] of matches) if (certain.has(key)) match.sure = true;

  return { ...rows(), matches };
}

/** Adds to a plan's watched titles how they were found, so that it shows in the review. */
export function noteMatches(plan, matches) {
  for (const entry of plan.watched) {
    const match = matches.get(titleKey(entry.type, entry.id));
    if (match) entry.detail = { ...entry.detail, match };
  }
}
