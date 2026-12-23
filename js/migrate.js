// Planning is separate from writing: `plan*` compares both accounts and returns what is missing on the
// target, `apply*` writes it. Plans only ever add or advance; nothing on the target is deleted.
//
// A plan holds one entry per title or addon in each category: `{ id, name, type, count, detail, … }`.
// `detail` is what the person reviews (see changes.js); the remaining fields are what gets written.

import { mapLimit, requestJson } from './http.js';
import { decodeWatched, encodeWatched, episodeOf, isEmptyWatched, parseWatched, seasonOf, sortVideos } from './bitfield.js';
import { isLocalAddon, normalizeAddonUrl } from './addon-url.js';

const META_CONCURRENCY = 6;
const FINISHED_FRACTION = 0.9;
// Nuvio ignores positions under a second and treats clips this short as error placeholders.
const MIN_POSITION_MS = 1000;
const MIN_DURATION_MS = 121000;

const ms = (date) => Date.parse(date ?? '') || 0;
const iso = (time) => new Date(time).toISOString();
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
const plural = (count, noun) => `${count} ${noun}${count === 1 ? '' : 's'}`;

function newPlan() {
  return {
    library: [],
    watched: [],
    progress: [],
    addons: [],
    present: { library: 0, watched: 0, progress: 0, addons: 0 },
    skipped: [],
  };
}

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

// ---------------------------------------------------------------------------------------------------
// Stremio → Nuvio

export async function planToNuvio(stremio, nuvio, resolver, onProgress = () => {}) {
  const plan = newPlan();
  const items = stremio.items.filter((item) => item?._id && item.state && item.type !== 'other');
  const inLibrary = new Set(nuvio.library.map((row) => row.content_id));
  const watchedAt = new Map(nuvio.watched.map((row) => [watchedKey(row.content_id, row.season, row.episode), row.watched_at]));
  const progressRows = new Map(
    nuvio.progress.map((row) => [row.progress_key || progressKey(row.content_id, row.season ?? null, row.episode ?? null), row]),
  );
  const add = (category, item, detail, rows) =>
    plan[category].push({ id: item._id, name: item.name || item._id, type: item.type, count: rows.length, detail, rows });

  for (const item of items) {
    if (item.removed || item.temp) continue;
    if (inLibrary.has(item._id)) plan.present.library++;
    else add('library', item, {}, [toNuvioLibraryRow(item)]);
  }

  /** `seen` lists what was watched as `{ season, episode, time }`, oldest first. */
  const addWatched = (item, seen) => {
    const missing = seen.filter(({ season, episode }) => !watchedAt.has(watchedKey(item._id, season, episode)));
    plan.present.watched += seen.length - missing.length;
    if (!missing.length) return;
    const rows = missing.map(({ season, episode, time }) => ({
      content_id: item._id,
      content_type: item.type,
      title: item.name ?? '',
      season,
      episode,
      watched_at: time,
    }));
    const episodes = missing[0].season === null ? null : missing.map(({ season, episode }) => [season, episode]);
    add('watched', item, { episodes, time: missing.at(-1).time }, rows);
  };

  const addProgress = (item, videoId, season, episode) => {
    const key = progressKey(item._id, season, episode);
    const time = resumeTime(item);
    const existing = progressRows.get(key);
    const finishedLater = watchedAt.get(watchedKey(item._id, season, episode)) > time;
    if (existing?.last_watched >= time || finishedLater) return void plan.present.progress++;
    const duration = Math.round(item.state.duration);
    const position = Math.min(Math.round(item.state.timeOffset), duration);
    const before = existing ? { season, episode, position: existing.position } : null;
    add('progress', item, { season, episode, position, duration, time, before }, [
      { content_id: item._id, content_type: item.type, video_id: videoId, season, episode, position, duration, last_watched: time, progress_key: key },
    ]);
  };

  let done = 0;
  await mapLimit(items, META_CONCURRENCY, async (item) => {
    const { state } = item;
    const hasProgress = state.timeOffset >= MIN_POSITION_MS && state.duration >= MIN_DURATION_MS;
    const isSingle = item.type === 'movie' || (!state.watched && (!state.video_id || state.video_id === item._id));

    if (isSingle) {
      const live = item.type === 'tv' || item.type === 'channel';
      if (state.timesWatched > 0 && item.type !== 'series' && !live) {
        addWatched(item, [{ season: null, episode: null, time: ms(state.lastWatched) || ms(item._mtime) }]);
      }
      if (hasProgress && item.type !== 'series' && !live) addProgress(item, state.video_id || item._id, null, null);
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

    if (damaged) {
      plan.skipped.push({ category: 'watched', name: item.name, reason: 'Stremio’s watched data for it is unreadable' });
    } else if (anchor && !episodes) {
      plan.skipped.push({ category: 'watched', name: item.name, reason: 'no metadata addon returned a matching episode list' });
    } else if (anchor) {
      const flags = await decodeWatched(state.watched, episodes.videos.map((video) => video.id));
      const seen = episodes.videos.filter((video, index) => flags[index] && seasonOf(video) !== null && episodeOf(video) !== null);
      const latest = ms(state.lastWatched) || ms(item._mtime);
      // Stremio keeps one date per series. Spacing episodes a second apart keeps them in viewing order.
      const time = (index) => latest - (seen.length - 1 - index) * 1000;
      addWatched(item, seen.map((video, index) => ({ season: seasonOf(video), episode: episodeOf(video), time: time(index) })));
    }

    if (!hasProgress) return;
    const video = episodes?.videos.find((candidate) => candidate.id === state.video_id);
    const { season, episode } = video ? { season: seasonOf(video), episode: episodeOf(video) } : spelled;
    if (season !== null && episode !== null) addProgress(item, state.video_id, season, episode);
    else plan.skipped.push({ category: 'progress', name: item.name, reason: 'the episode being watched could not be identified' });
  }

  planAddonsToNuvio(plan, stremio.addons, nuvio);
  return plan;
}

function toNuvioLibraryRow(item) {
  const shape = String(item.posterShape ?? 'poster').toUpperCase();
  return {
    content_id: item._id,
    content_type: item.type,
    name: item.name ?? '',
    poster: item.poster || null,
    poster_shape: ['SQUARE', 'LANDSCAPE'].includes(shape) ? shape : 'POSTER',
    background: item.background || null,
    logo: item.logo || null,
    description: null,
    release_info: item.year ? String(item.year) : null,
    imdb_rating: null,
    genres: [],
    addon_base_url: null,
    added_at: ms(item._ctime) || ms(item._mtime),
    status: null,
    status_updated_at: null,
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
// Nuvio → Stremio

/** Stremio keeps everything about a title in one record, so each entry carries an `edit` of that record. */
export async function planToStremio(nuvio, stremio, resolver, onProgress = () => {}) {
  const plan = newPlan();
  const records = new Map(stremio.items.map((item) => [item._id, item]));
  const titles = new Map();
  const title = (row) => {
    if (!titles.has(row.content_id)) titles.set(row.content_id, { id: row.content_id, type: stremioType(row), library: null, watched: [], progress: null });
    return titles.get(row.content_id);
  };

  for (const row of nuvio.library) title(row).library = row;
  for (const row of nuvio.watched) title(row).watched.push(row);
  for (const row of nuvio.progress) {
    const entry = title(row);
    if (!entry.progress || row.last_watched > entry.progress.last_watched) entry.progress = row;
  }

  let done = 0;
  await mapLimit([...titles.values()], META_CONCURRENCY, async (entry) => {
    await planTitle(entry);
    onProgress(++done, titles.size);
  });

  async function planTitle(entry) {
    const record = records.get(entry.id);
    const isSeries = entry.type === 'series' || entry.watched.some((row) => row.season != null);
    const name = entry.library?.name || entry.watched.find((row) => row.title)?.title || record?.name || entry.id;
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
    if (entry.progress) planPosition(entry, record, add);
    if (!edits.length) return;

    // A brand-new record needs a title and a poster; history rows do not carry them.
    const meta = !record && !entry.library?.name ? await resolver.resolve(entry.type, entry.id) : null;
    const create = () => newStremioRecord(entry, meta?.name ?? name, meta?.poster);
    for (const edit of edits) plan[edit.category].push({ id: entry.id, name: meta?.name ?? name, type: record?.type ?? entry.type, create, ...edit });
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

  function planPosition({ progress, watched }, record, add) {
    const { position, duration, last_watched: time } = progress;
    if (position < MIN_POSITION_MS || duration < MIN_DURATION_MS || position / duration >= FINISHED_FRACTION) return;
    const finished = watched.some(
      (row) => (row.season ?? null) === (progress.season ?? null) && (row.episode ?? null) === (progress.episode ?? null) && row.watched_at >= time,
    );
    if (finished) return;
    if (resumeTime(record) >= time) return void plan.present.progress++;
    const { season = null, episode = null } = progress;
    add('progress', 1, { season, episode, position, duration, time, before: resumePoint(record) }, (item) => {
      item.state.video_id = progress.video_id;
      item.state.timeOffset = Math.round(position);
      item.state.duration = Math.round(duration);
      item.state.timeWatched = 0;
      item.state.flaggedWatched = 0;
      touchLastWatched(item, time);
      // Stremio lists an item under Continue Watching when it is in the library or temporary.
      if (item.removed) item.temp = true;
    });
  }

  await planAddonsToStremio(plan, nuvio.addons, stremio.addons);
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
