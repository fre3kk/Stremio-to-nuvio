// Planning is separate from writing: `plan*` compares both accounts and returns what is missing on the
// target, `apply*` writes it. Plans only ever add or advance; nothing on the target is deleted.

import { mapLimit, requestJson } from './http.js';
import { decodeWatched, encodeWatched, episodeOf, isEmptyWatched, parseWatched, seasonOf, sortVideos } from './bitfield.js';
import { isLocalAddon, normalizeAddonUrl } from './addon-url.js';
import { iso, ms, newPlan, plural, titleKey } from './plan.js';
import { traktPlanner, traktRows } from './trakt-plan.js';
import { noteMatches, plexRows } from './plex-plan.js';

const META_CONCURRENCY = 6;
const FINISHED_FRACTION = 0.9;
// Nuvio ignores positions under a second and treats clips this short as error placeholders.
const MIN_POSITION_MS = 1000;
const MIN_DURATION_MS = 121000;
// Stremio keeps one date per series. Spacing episodes this far apart keeps them in viewing order.
const EPISODE_SPACING_MS = 1000;

const watchedKey = (id, season, episode) => `${id}|${season ?? ''}|${episode ?? ''}`;
const progressKey = (id, season, episode) => (season !== null && episode !== null ? `${id}_s${season}e${episode}` : id);
/** When a Stremio record's resume point was set, or 0 without any activity. */
const resumeTime = ({ _mtime, state } = {}) => ms(state?.lastWatched) || (state?.timeOffset > 0 ? ms(_mtime) : 0);
/** Season and episode from a standard video id such as `tt0903747:1:2`. */
function episodeFromId(videoId) {
  const [, season, episode] = String(videoId).match(/^tt\d+:(\d+):(\d+)$/) ?? [];
  return { season: season ? Number(season) : null, episode: episode ? Number(episode) : null };
}
/** A Stremio record's resume point in the form shown for review, or null without one. */
const resumePoint = ({ state } = {}) =>
  state?.timeOffset >= MIN_POSITION_MS ? { ...episodeFromId(state.video_id), position: Math.round(state.timeOffset) } : null;

/** Finds the episode list that Stremio's watched bits refer to. */
async function resolveEpisodes(resolver, type, id, anchorId) {
  const meta = await resolver.resolve(
    type,
    id,
    ({ videos }) => Array.isArray(videos) && videos.length > 0 && (!anchorId || videos.some((video) => video.id === anchorId)),
  );
  return meta && { meta, videos: sortVideos(meta.videos) };
}

/** The anchor to look for, or null when the field holds no watched episode. */
async function watchedAnchor(serialized) {
  if (!serialized || (await isEmptyWatched(serialized))) return null;
  return parseWatched(serialized)?.anchorId ?? null;
}

/** Works out what the account `to` is missing from the account `from`. `accounts` holds both, by service. */
export async function planCopy(from, to, accounts, resolver, onProgress = () => {}) {
  const target = accounts[to];
  let source = accounts[from];
  const options = { imdbOnly: to === 'stremio' };
  if (from === 'trakt') source = traktRows(source, knownTitles(to, target), options);
  if (from === 'plex') source = await plexRows(source, knownTitles(to, target), options, resolver, onProgress);
  const plan = await planFor(from, to, source, target, resolver, onProgress);
  if (source.matches) noteMatches(plan, source.matches);
  return plan;
}

async function planFor(from, to, source, target, resolver, onProgress) {
  if (to === 'stremio') return planToStremio(source, target, resolver, onProgress);

  const planner = to === 'trakt' ? traktPlanner(target) : nuvioPlanner(target);
  await (from === 'stremio' ? readStremio : readRows)(source, planner, resolver, onProgress);
  if (from === 'stremio' && to === 'nuvio') planAddonsToNuvio(planner.plan, source.addons, target);
  return planner.finish();
}

function knownTitles(service, account) {
  if (service === 'trakt') return new Set(); // Its planner recognises a title by any of its ids.
  if (service === 'stremio') return new Set(account.items.map((item) => titleKey(item.type, item._id)));
  return new Set([...account.library, ...account.watched, ...account.progress].map((row) => titleKey(row.content_type, row.content_id)));
}

/** Gathers the rows of a Nuvio-shaped account by title. TMDB numbers movies and shows separately; other ids are unique. */
function groupByTitle({ library, watched, progress }) {
  const titles = new Map();
  const title = (row) => {
    const { content_id: id } = row;
    const type = stremioType(row);
    const key = /^tmdb:/.test(id) ? titleKey(type, id) : id;
    if (!titles.has(key)) titles.set(key, { id, type, library: null, watched: [], progress: [] });
    return titles.get(key);
  };
  for (const row of library) title(row).library = row;
  for (const row of watched) title(row).watched.push(row);
  for (const row of progress) title(row).progress.push(row);
  return [...titles.values()];
}

const nameOf = ({ library, watched, progress }) =>
  library?.name || watched.find((row) => row.title)?.title || progress.find((row) => row.title)?.title || null;

/** Whether a resume point still means something: not at the very start or end, nor finished since. */
function isUnfinished({ season, episode, position, duration, last_watched: time }, watched) {
  if (position < MIN_POSITION_MS || duration < MIN_DURATION_MS || position / duration >= FINISHED_FRACTION) return false;
  return !watched.some(
    (row) => (row.season ?? null) === (season ?? null) && (row.episode ?? null) === (episode ?? null) && row.watched_at >= time,
  );
}

// ---------------------------------------------------------------------------------------------------
// Reading a source into the planner of a target

/** From an account with Nuvio's shape. */
async function readRows(source, { plan, addLibrary, addWatched, addProgress }, resolver, onProgress) {
  plan.skipped.push(...(source.skipped ?? []));
  const titles = groupByTitle(source);

  let done = 0;
  await mapLimit(titles, META_CONCURRENCY, async (entry) => {
    const { id, type, library, watched, progress } = entry;
    const title = { id, type, name: nameOf(entry) };
    if (library) {
      await addLibrary(title, library.added_at, async () => ({ ...(await resolver.resolve(type, id)), year: library.release_info }));
    }
    const seen = watched.map((row) => ({ season: row.season ?? null, episode: row.episode ?? null, time: row.watched_at }));
    seen.sort((a, b) => a.time - b.time);
    // Views exactly a second apart were dated by readStremio in an earlier copy, not by watching them.
    seen.forEach((view, index) => (view.approximate = seen[index + 1]?.time - view.time === EPISODE_SPACING_MS));
    if (seen.length) addWatched(title, seen);
    for (const row of progress) {
      if (!isUnfinished(row, watched)) continue;
      const { video_id: videoId, season = null, episode = null, position, duration, last_watched: time } = row;
      addProgress(title, { videoId, season, episode, position, duration, time });
    }
    onProgress(++done, titles.length);
  });
}

async function readStremio(stremio, { plan, addLibrary, addWatched, addProgress, markStarted = () => {} }, resolver, onProgress) {
  const items = stremio.items.filter((item) => item?._id && item.state && item.type !== 'other');
  const titleOf = ({ _id: id, type, name }) => ({ id, type, name });
  const addResumePoint = (item, videoId, season, episode) =>
    addProgress(titleOf(item), { videoId, season, episode, position: item.state.timeOffset, duration: item.state.duration, time: resumeTime(item) });

  for (const item of items) {
    if (!item.removed && !item.temp) await addLibrary(titleOf(item), ms(item._ctime) || ms(item._mtime), () => item);
  }

  let done = 0;
  await mapLimit(items, META_CONCURRENCY, async (item) => {
    const { state } = item;
    const hasProgress = state.timeOffset >= MIN_POSITION_MS && state.duration >= MIN_DURATION_MS;
    const isSingle = item.type === 'movie' || (!state.watched && (!state.video_id || state.video_id === item._id));

    if (isSingle) {
      const live = item.type === 'tv' || item.type === 'channel';
      if (state.timesWatched > 0 && item.type !== 'series' && !live) {
        const time = ms(state.lastWatched);
        addWatched(titleOf(item), [{ season: null, episode: null, time: time || ms(item._mtime), approximate: !time }]);
      }
      if (hasProgress && item.type !== 'series' && !live) addResumePoint(item, state.video_id || item._id, null, null);
    } else {
      await readSeries(item, hasProgress);
    }
    onProgress(++done, items.length);
  });

  async function readSeries(item, hasProgress) {
    const { state } = item;
    let anchor = null;
    let damaged = false;
    try {
      anchor = await watchedAnchor(state.watched);
    } catch {
      damaged = true;
    }
    // Standard ids already spell out season and episode, so they need no lookup.
    const spelled = episodeFromId(state.video_id);
    const episodes = anchor || (hasProgress && spelled.season === null) ? await resolveEpisodes(resolver, item.type, item._id, anchor) : null;

    if (damaged || (anchor && !episodes)) markStarted(titleOf(item));
    if (damaged) {
      plan.skipped.push({ category: 'watched', name: item.name, reason: 'Stremio’s watched data for it is unreadable' });
    } else if (anchor && !episodes) {
      plan.skipped.push({ category: 'watched', name: item.name, reason: 'no metadata addon returned a matching episode list' });
    } else if (anchor) {
      const flags = await decodeWatched(state.watched, episodes.videos.map((video) => video.id));
      const seen = episodes.videos.filter((video, index) => flags[index] && seasonOf(video) !== null && episodeOf(video) !== null);
      const latest = ms(state.lastWatched) || ms(item._mtime);
      const views = seen.map((video, index) => {
        const earlier = seen.length - 1 - index;
        return { season: seasonOf(video), episode: episodeOf(video), time: latest - earlier * EPISODE_SPACING_MS, approximate: earlier > 0 || !ms(state.lastWatched) };
      });
      addWatched(titleOf(item), views);
    }

    if (!hasProgress) return;
    const video = episodes?.videos.find((candidate) => candidate.id === state.video_id);
    const { season, episode } = video ? { season: seasonOf(video), episode: episodeOf(video) } : spelled;
    if (season !== null && episode !== null) addResumePoint(item, state.video_id, season, episode);
    else plan.skipped.push({ category: 'progress', name: item.name, reason: 'the episode being watched could not be identified' });
  }
}

// ---------------------------------------------------------------------------------------------------
// To Nuvio

/** Collects what a Nuvio profile is missing. A `title` is `{ id, type, name }`. */
function nuvioPlanner(nuvio) {
  const plan = newPlan();
  const inLibrary = new Set(nuvio.library.map((row) => row.content_id));
  const watchedAt = new Map(nuvio.watched.map((row) => [watchedKey(row.content_id, row.season, row.episode), row.watched_at]));
  const progressRows = new Map(
    nuvio.progress.map((row) => [row.progress_key || progressKey(row.content_id, row.season ?? null, row.episode ?? null), row]),
  );
  const add = (category, { id, type, name }, detail, rows) => plan[category].push({ id, name: name || id, type, count: rows.length, detail, rows });

  return {
    plan,

    /** `lookUp` returns the fields of the row that describe the title. It only runs when the title is missing. */
    async addLibrary(title, addedAt, lookUp) {
      if (inLibrary.has(title.id)) return void plan.present.library++;
      const { poster, posterShape, background, logo, year } = await lookUp();
      const shape = String(posterShape ?? 'poster').toUpperCase();
      add('library', title, {}, [{
        content_id: title.id,
        content_type: title.type,
        name: title.name ?? '',
        poster: poster || null,
        poster_shape: ['SQUARE', 'LANDSCAPE'].includes(shape) ? shape : 'POSTER',
        background: background || null,
        logo: logo || null,
        description: null,
        release_info: year ? String(year) : null,
        imdb_rating: null,
        genres: [],
        addon_base_url: null,
        added_at: addedAt,
        status: null,
        status_updated_at: null,
      }]);
    },

    /** `seen` lists what was watched as `{ season, episode, time, approximate }`, oldest first. */
    addWatched(title, seen) {
      const missing = seen.filter(({ season, episode }) => !watchedAt.has(watchedKey(title.id, season, episode)));
      plan.present.watched += seen.length - missing.length;
      if (!missing.length) return;
      const rows = missing.map(({ season, episode, time }) => ({
        content_id: title.id,
        content_type: title.type,
        title: title.name ?? '',
        season,
        episode,
        watched_at: time,
      }));
      const episodes = missing[0].season === null ? null : missing.map(({ season, episode }) => [season, episode]);
      add('watched', title, { episodes, time: missing.at(-1).time }, rows);
    },

    addProgress(title, { videoId, season, episode, time, ...point }) {
      const key = progressKey(title.id, season, episode);
      const existing = progressRows.get(key);
      const finishedLater = watchedAt.get(watchedKey(title.id, season, episode)) > time;
      if (existing?.last_watched >= time || finishedLater) return void plan.present.progress++;
      const duration = Math.round(point.duration);
      const position = Math.min(Math.round(point.position), duration);
      const before = existing ? { season, episode, position: existing.position } : null;
      add('progress', title, { season, episode, position, duration, time, before }, [
        { content_id: title.id, content_type: title.type, video_id: videoId, season, episode, position, duration, last_watched: time, progress_key: key },
      ]);
    },

    finish: () => plan,
  };
}

const addonEntry = (name, url, manifest) => ({ id: url, name, type: 'addon', count: 1, detail: { host: new URL(url).host }, url, manifest });

function planAddonsToNuvio(plan, addons, nuvio) {
  const known = new Set(nuvio.addons.map((row) => normalizeAddonUrl(row.url)));
  for (const { manifest, transportUrl } of addons) {
    const name = manifest?.name ?? transportUrl;
    const url = normalizeAddonUrl(transportUrl);
    if (known.has(url)) plan.present.addons++;
    else if (nuvio.sharesAddons) plan.skipped.push({ category: 'addons', name, reason: 'this profile uses the main profile’s addons' });
    else if (isLocalAddon(url)) plan.skipped.push({ category: 'addons', name, reason: 'it only runs inside the Stremio desktop app' });
    else if (!/\/manifest\.json(\?|$)/.test(transportUrl)) plan.skipped.push({ category: 'addons', name, reason: 'it uses a legacy addon format' });
    else plan.addons.push(addonEntry(name, url));
    known.add(url);
  }
}

export async function applyToNuvio(plan, client, profile, onProgress = () => {}) {
  const rows = (category) => plan[category].flatMap((entry) => entry.rows);
  const report = (label) => (done, total) => onProgress(label, done, total);
  await client.pushLibrary(profile, rows('library'), report('Library'));
  await client.pushWatched(profile, rows('watched'), report('Watched history'));
  await client.pushProgress(profile, rows('progress'), report('Continue watching'));

  const { addons } = plan;
  if (addons.length) {
    const current = await client.pullAddons(profile);
    const known = new Set(current.map((row) => normalizeAddonUrl(row.url)));
    const merged = [
      ...current.map((row) => ({ url: row.url, name: row.name ?? '', enabled: row.enabled ?? true })),
      ...addons.filter((addon) => !known.has(addon.url)).map((addon) => ({ url: addon.url, name: addon.name, enabled: true })),
    ];
    await client.pushAddons(profile, merged.map((row, index) => ({ ...row, sort_order: index })));
    onProgress('Addons', addons.length, addons.length);
  }
}

// ---------------------------------------------------------------------------------------------------
// To Stremio

/**
 * From an account with Nuvio's shape. Stremio keeps everything about a title in one record, so each entry
 * carries an `edit` of that record.
 */
async function planToStremio(source, stremio, resolver, onProgress = () => {}) {
  const plan = newPlan();
  plan.skipped.push(...(source.skipped ?? []));
  const records = new Map(stremio.items.map((item) => [item._id, item]));
  const titles = groupByTitle(source);

  let done = 0;
  await mapLimit(titles, META_CONCURRENCY, async (entry) => {
    await planTitle(entry);
    onProgress(++done, titles.length);
  });

  async function planTitle(entry) {
    const record = records.get(entry.id);
    const isSeries = entry.type === 'series' || entry.watched.some((row) => row.season != null);
    const name = nameOf(entry) || record?.name || entry.id;
    const edits = [];
    const add = (category, count, detail, edit) => edits.push({ category, count, detail, edit });

    if (entry.library) {
      if (record && !record.removed && !record.temp) plan.present.library++;
      else add('library', 1, { returns: Boolean(record?.removed && !record.temp) }, (item) => Object.assign(item, { removed: false, temp: false }));
    }
    if (entry.watched.length) {
      if (isSeries) await planEpisodes(entry, record, name, add);
      else if (record?.state?.timesWatched > 0) plan.present.watched++;
      else {
        const time = entry.watched[0].watched_at;
        add('watched', 1, { episodes: null, time, clears: time > resumeTime(record) ? resumePoint(record) : null }, (item) => {
          item.state.timesWatched = 1;
          recordHistory(item, time, time);
        });
      }
    }
    if (entry.progress.length) planPosition(entry, record, add);
    if (!edits.length) return;

    // A brand-new record needs a title and a poster; history rows do not carry them.
    const complete = record || (entry.library?.name && entry.library.poster);
    const meta = complete ? null : await resolver.resolve(entry.type, entry.id);
    const label = entry.library?.name || meta?.name || name;
    const create = () => newStremioRecord(entry, label, meta?.poster);
    for (const edit of edits) plan[edit.category].push({ id: entry.id, name: label, type: record?.type ?? entry.type, create, ...edit });
  }

  async function planEpisodes(entry, record, name, add) {
    const rows = entry.watched.filter((row) => row.season != null && row.episode != null);
    const skip = (reason) => plan.skipped.push({ category: 'watched', name, reason });
    if (!rows.length) return skip('it is marked as a whole, without individual episodes');

    let anchor;
    try {
      anchor = await watchedAnchor(record?.state?.watched);
    } catch {
      return skip('its existing Stremio history is unreadable and was left alone');
    }
    const episodes = await resolveEpisodes(resolver, entry.type, entry.id, anchor);
    if (!episodes) return skip('no metadata addon returned a matching episode list');

    const ids = episodes.videos.map((video) => video.id);
    const flags = anchor ? await decodeWatched(record.state.watched, ids) : ids.map(() => false);
    const indexes = new Map(episodes.videos.map((video, index) => [`${seasonOf(video)}|${episodeOf(video)}`, index]));
    const added = [];
    let unknown = 0;
    let latest = 0;
    let resumedWatchedAt = 0;
    for (const row of rows) {
      const index = indexes.get(`${row.season}|${row.episode}`);
      if (index !== undefined && ids[index] === record?.state?.video_id) resumedWatchedAt = row.watched_at;
      if (index === undefined) unknown++;
      else if (flags[index]) plan.present.watched++;
      else {
        flags[index] = true;
        added.push([row.season, row.episode]);
        latest = Math.max(latest, row.watched_at);
      }
    }
    if (unknown) skip(`${plural(unknown, 'episode')} not found in the episode list`);
    if (!added.length) return;
    const serialized = await encodeWatched(flags, ids);
    const clears = resumedWatchedAt > resumeTime(record) ? resumePoint(record) : null;
    add('watched', added.length, { episodes: added, time: latest, clears }, (item) => {
      item.state.watched = serialized;
      item.state.timesWatched = (item.state.timesWatched ?? 0) + added.length;
      recordHistory(item, latest, resumedWatchedAt);
    });
  }

  /** Stremio has room for one resume point per title: the latest. */
  function planPosition({ progress, watched }, record, add) {
    const latest = progress.reduce((best, row) => (row.last_watched > best.last_watched ? row : best));
    if (!isUnfinished(latest, watched)) return;
    const { position, duration, last_watched: time, season = null, episode = null } = latest;
    if (resumeTime(record) >= time) return void plan.present.progress++;
    add('progress', 1, { season, episode, position, duration, time, before: resumePoint(record) }, (item) => {
      item.state.video_id = latest.video_id;
      item.state.timeOffset = Math.round(position);
      item.state.duration = Math.round(duration);
      item.state.timeWatched = 0;
      item.state.flaggedWatched = 0;
      touchLastWatched(item, time);
      // Stremio lists an item under Continue Watching when it is in the library or temporary.
      if (item.removed) item.temp = true;
    });
  }

  await planAddonsToStremio(plan, source.addons, stremio.addons);
  return plan;
}

function stremioType({ content_type: type, content_id: id }) {
  const lower = String(type).toLowerCase();
  if (lower === 'film') return 'movie';
  if (lower === 'show' || lower === 'tvshow') return 'series';
  // "tv" means live channels in Stremio, but some trackers use it for shows.
  if (lower === 'tv' && /^(tt\d|tmdb:|tvdb:)/.test(id)) return 'series';
  return type;
}

function touchLastWatched(item, time) {
  if (!time) return; // Trakt can hold views without a known date.
  item.state.lastWatched = iso(Math.max(ms(item.state.lastWatched), time));
}

/**
 * Dates newly added history. Stremio has one date per title, which also dates its resume point: moving it
 * would make an old resume point look recent. So it only moves when there is none, or when the resumed video
 * was finished later (`resumedWatchedAt`), which clears the resume point as Stremio itself does.
 */
function recordHistory(item, time, resumedWatchedAt) {
  if (resumedWatchedAt > resumeTime(item)) item.state.timeOffset = 0;
  if (!(item.state.timeOffset > 0)) touchLastWatched(item, time);
}

function newStremioRecord({ id, type, library }, name, poster) {
  const created = iso(library?.added_at || Date.now());
  return {
    _id: id,
    name,
    type,
    poster: library?.poster || poster || null,
    posterShape: (library?.poster_shape ?? 'poster').toLowerCase(),
    removed: true,
    temp: true,
    _ctime: created,
    _mtime: created,
    state: {
      lastWatched: null,
      timeWatched: 0,
      timeOffset: 0,
      overallTimeWatched: 0,
      timesWatched: 0,
      flaggedWatched: 0,
      duration: 0,
      video_id: null,
      watched: null,
      noNotif: false,
    },
    behaviorHints: { defaultVideoId: null, featuredVideoId: null, hasScheduledVideos: false },
  };
}

async function planAddonsToStremio(plan, rows, addons) {
  const known = new Set(addons.map((addon) => normalizeAddonUrl(addon.transportUrl)));
  const missing = [];
  for (const row of rows) {
    const url = normalizeAddonUrl(row.url);
    if (known.has(url)) plan.present.addons++;
    else if (row.enabled === false) plan.skipped.push({ category: 'addons', name: row.name || url, reason: 'it is turned off in Nuvio' });
    else missing.push({ name: row.name || url, url });
    known.add(url);
  }
  // Stremio stores the manifest next to the address, so each addon has to answer.
  const manifests = await mapLimit(missing, META_CONCURRENCY, ({ url }) => fetchManifest(url));
  missing.forEach((addon, index) => {
    const manifest = manifests[index];
    if (manifest) plan.addons.push(addonEntry(manifest.name, addon.url, manifest));
    else plan.skipped.push({ category: 'addons', name: addon.name, reason: 'its address did not answer with a manifest' });
  });
}

export async function fetchManifest(url) {
  try {
    const manifest = await requestJson(url, { timeout: 15000, retries: 1 });
    return manifest?.id && manifest.name ? manifest : null;
  } catch {
    return null;
  }
}

/** Merges the planned edits into complete Stremio records. */
export function buildStremioChanges(plan, items, now = Date.now()) {
  const records = new Map(items.map((item) => [item._id, item]));
  const changes = new Map();
  for (const category of ['library', 'watched', 'progress']) {
    for (const { id, create, edit } of plan[category]) {
      if (!changes.has(id)) changes.set(id, records.has(id) ? structuredClone(records.get(id)) : create());
      const item = changes.get(id);
      item.state ??= create().state;
      // `_mtime` is about to change, so pin the date of a resume point that relied on it.
      if (item.state.timeOffset > 0 && !item.state.lastWatched) item.state.lastWatched = iso(resumeTime(item));
      edit(item);
      item._mtime = iso(now);
    }
  }
  return [...changes.values()];
}

export async function applyToStremio(plan, client, items, onProgress = () => {}) {
  const changes = buildStremioChanges(plan, items);
  await client.pushItems(changes, (done, total) => onProgress('Titles', done, total));

  const { addons } = plan;
  if (addons.length) {
    const current = await client.pullAddons();
    const known = new Set(current.map((addon) => normalizeAddonUrl(addon.transportUrl)));
    const added = addons
      .filter((addon) => !known.has(addon.url))
      .map(({ manifest, url }) => ({ manifest, transportUrl: url, flags: { official: false, protected: false } }));
    await client.pushAddons([...current, ...added]);
    onProgress('Addons', addons.length, addons.length);
  }
}

// ---------------------------------------------------------------------------------------------------
// To Trakt (planned in trakt-plan.js)

export async function applyToTrakt(plan, client, onProgress = () => {}) {
  const rows = (category) => plan[category].flatMap((entry) => entry.rows);
  await client.addHistory(rows('watched'), (done, total) => onProgress('Watched history', done, total));
  await client.addToWatchlist(rows('library'), (done, total) => onProgress('Watchlist', done, total));
}
