import test from 'node:test';
import assert from 'node:assert/strict';
import { decodeWatched, encodeWatched } from '../js/bitfield.js';
import { normalizeAddonUrl } from '../js/addon-url.js';
import { applyToNuvio, applyToStremio, buildStremioChanges, countOf, planToNuvio, planToStremio } from '../js/migrate.js';

const ALL = new Set(['library', 'watched', 'progress', 'addons']);
const T = Date.parse('2026-01-02T03:04:05.678Z');
const HOUR = 3600000;

const videos = [1, 2, 3, 4, 5].map((episode) => ({ id: `tt1:1:${episode}`, season: 1, episode }));
const videoIds = videos.map((video) => video.id);
const resolver = {
  async resolve(type, id, accept = () => true) {
    const metas = { tt1: { name: 'Show', poster: 'p', videos }, tt2: { name: 'Movie', poster: 'm' } };
    return metas[id] && accept(metas[id]) ? metas[id] : null;
  },
};

const item = (id, type, state = {}, rest = {}) => ({
  _id: id, name: id, type, poster: 'x', posterShape: 'poster', removed: false, temp: false,
  _ctime: '2025-01-01T00:00:00Z', _mtime: new Date(T).toISOString(),
  state: { lastWatched: new Date(T).toISOString(), timeOffset: 0, duration: 0, timesWatched: 0, video_id: null, watched: null, ...state },
  ...rest,
});
const emptyNuvio = () => ({ library: [], watched: [], progress: [], addons: [], sharesAddons: false });

/** In-memory accounts with the servers' upsert and replace behaviour. */
function fakeNuvio(data) {
  const upsert = (list, rows, key) => rows.forEach((row) => {
    const at = list.findIndex((other) => key(other) === key(row));
    if (at < 0) list.push(row); else list[at] = row;
  });
  return {
    pushLibrary: async (_, rows) => upsert(data.library, rows, (r) => r.content_id),
    pushWatched: async (_, rows) => upsert(data.watched, rows, (r) => `${r.content_id}|${r.season}|${r.episode}`),
    pushProgress: async (_, rows) => upsert(data.progress, rows, (r) => r.progress_key),
    pullAddons: async () => data.addons,
    pushAddons: async (_, rows) => { data.addons = rows; },
  };
}
function fakeStremio(data) {
  return {
    pushItems: async (changes) => changes.forEach((change) => {
      data.items = [...data.items.filter((other) => other._id !== change._id), change];
    }),
    pullAddons: async () => data.addons,
    pushAddons: async (addons) => { data.addons = addons; },
  };
}

async function stremioAccount() {
  return {
    items: [
      item('tt1', 'series', {
        watched: await encodeWatched([true, true, false, false, false], videoIds),
        video_id: 'tt1:1:3', timeOffset: 600000, duration: 2400000, timesWatched: 2,
      }),
      item('tt2', 'movie', { timesWatched: 1 }, { removed: true, temp: true }),
      item('tt3', 'movie'),
      item('tt4', 'movie', {}, { removed: true }),
      item('x', 'other'),
    ],
    addons: [
      { manifest: { name: 'A' }, transportUrl: 'https://a.example/cfg/manifest.json' },
      { manifest: { name: 'Local' }, transportUrl: 'http://127.0.0.1:11470/local-addon/manifest.json' },
    ],
  };
}

test('Stremio → Nuvio maps library, episodes, progress and addons', async () => {
  const plan = await planToNuvio(await stremioAccount(), emptyNuvio(), resolver);
  assert.deepEqual(plan.library.map((row) => row.content_id), ['tt1', 'tt3']);
  assert.equal(plan.library[0].added_at, Date.parse('2025-01-01T00:00:00Z'));
  const episodes = plan.watched.filter((row) => row.content_id === 'tt1');
  assert.deepEqual(episodes.map((row) => [row.season, row.episode, row.watched_at]), [[1, 1, T - 1000], [1, 2, T]]);
  assert.ok(plan.watched.some((row) => row.content_id === 'tt2' && row.season === null));
  assert.deepEqual(plan.progress, [{
    content_id: 'tt1', content_type: 'series', video_id: 'tt1:1:3', season: 1, episode: 3,
    position: 600000, duration: 2400000, last_watched: T, progress_key: 'tt1_s1e3',
  }]);
  assert.deepEqual(plan.addons, [{ name: 'A', url: 'https://a.example/cfg/manifest.json' }]);
  assert.equal(plan.skipped.length, 1);
});

test('a second Stremio → Nuvio run finds nothing left, and existing addons survive', async () => {
  const stremio = await stremioAccount();
  const nuvio = emptyNuvio();
  nuvio.addons.push({ url: 'https://mine.example/manifest.json', name: 'Mine', enabled: false, sort_order: 0 });
  const plan = await planToNuvio(stremio, nuvio, resolver);
  await applyToNuvio(plan, fakeNuvio(nuvio), { index: 1 }, { categories: ALL, addonUrls: new Set(plan.addons.map((a) => a.url)) });
  assert.deepEqual(nuvio.addons.map((row) => [row.name, row.enabled, row.sort_order]), [['Mine', false, 0], ['A', true, 1]]);
  const again = await planToNuvio(stremio, nuvio, resolver);
  for (const category of ALL) assert.equal(countOf(again, category), 0, category);
});

test('newer Nuvio progress is kept', async () => {
  const nuvio = emptyNuvio();
  nuvio.progress.push({ content_id: 'tt1', season: 1, episode: 3, last_watched: T + 1, progress_key: 'tt1_s1e3' });
  const plan = await planToNuvio(await stremioAccount(), nuvio, resolver);
  assert.equal(plan.progress.length, 0);
  assert.equal(plan.present.progress, 1);
});

test('series without an episode list are reported, not guessed', async () => {
  const plan = await planToNuvio(await stremioAccount(), emptyNuvio(), { resolve: async () => null });
  assert.ok(!plan.watched.some((row) => row.content_id === 'tt1'));
  assert.deepEqual(plan.skipped.map((entry) => entry.category), ['watched', 'addons']);
  assert.equal(plan.progress[0].progress_key, 'tt1_s1e3');
});

function nuvioAccount() {
  return {
    ...emptyNuvio(),
    library: [{ content_id: 'tt3', content_type: 'movie', name: 'Three', poster: 'q', poster_shape: 'POSTER', added_at: T }],
    watched: [
      { content_id: 'tt1', content_type: 'series', title: 'Show', season: 1, episode: 4, watched_at: T + HOUR },
      { content_id: 'tt1', content_type: 'series', title: 'Show', season: 1, episode: 1, watched_at: T },
      { content_id: 'tt2', content_type: 'movie', title: '', season: null, episode: null, watched_at: T },
    ],
    progress: [
      { content_id: 'tt1', content_type: 'series', video_id: 'tt1:1:5', season: 1, episode: 5, position: 300000, duration: 2400000, last_watched: T + 2 * HOUR },
      { content_id: 'tt1', content_type: 'series', video_id: 'tt1:1:4', season: 1, episode: 4, position: 2390000, duration: 2400000, last_watched: T + HOUR },
    ],
  };
}

test('Nuvio → Stremio merges into existing records and is repeatable', async () => {
  const stremio = await stremioAccount();
  stremio.items = [{ ...stremio.items[0], custom: 'kept' }];
  const plan = await planToStremio(nuvioAccount(), stremio, resolver);
  assert.equal(countOf(plan, 'watched'), 2);
  assert.equal(plan.present.watched, 1);

  await applyToStremio(plan, fakeStremio(stremio), stremio.items, { categories: ALL, addonUrls: new Set() });
  const byId = Object.fromEntries(stremio.items.map((entry) => [entry._id, entry]));
  assert.equal(byId.tt1.custom, 'kept');
  assert.deepEqual(await decodeWatched(byId.tt1.state.watched, videoIds), [true, true, false, true, false]);
  assert.equal(byId.tt1.state.video_id, 'tt1:1:5');
  assert.equal(byId.tt1.state.timeOffset, 300000);
  assert.deepEqual([byId.tt2.name, byId.tt2.removed, byId.tt2.temp, byId.tt2.state.timesWatched], ['Movie', true, true, 1]);
  assert.deepEqual([byId.tt3.name, byId.tt3.removed, byId.tt3.temp], ['Three', false, false]);

  const again = await planToStremio(nuvioAccount(), stremio, resolver);
  for (const category of ALL) assert.equal(countOf(again, category), 0, category);
});

/** Copies both ways from one pair of snapshots, like the app does, then plans again. */
async function syncBothWays(stremio, nuvio, categories = ALL) {
  const toNuvio = await planToNuvio(stremio, nuvio, resolver);
  const toStremio = await planToStremio(nuvio, stremio, resolver);
  const pick = (plan) => ({ categories, addonUrls: new Set(plan.addons.map((addon) => addon.url)) });
  await applyToNuvio(toNuvio, fakeNuvio(nuvio), { index: 1 }, pick(toNuvio));
  await applyToStremio(toStremio, fakeStremio(stremio), stremio.items, pick(toStremio));
  const again = [await planToNuvio(stremio, nuvio, resolver), await planToStremio(nuvio, stremio, resolver)];
  return again.map((plan) => [...categories].map((category) => countOf(plan, category)));
}
const NOTHING_LEFT = [[0, 0, 0, 0], [0, 0, 0, 0]];

test('both ways gives each side the union and settles in one pass', async () => {
  const stremio = await stremioAccount();
  const nuvio = nuvioAccount();
  assert.deepEqual(await syncBothWays(stremio, nuvio), NOTHING_LEFT);

  assert.deepEqual(nuvio.library.map((row) => row.content_id).sort(), ['tt1', 'tt3']);
  assert.deepEqual(nuvio.watched.filter((row) => row.content_id === 'tt1').map((row) => row.episode).sort(), [1, 2, 4]);
  const show = stremio.items.find((entry) => entry._id === 'tt1');
  assert.deepEqual(await decodeWatched(show.state.watched, videoIds), [true, true, false, true, false]);
  assert.equal(show.state.video_id, 'tt1:1:5'); // Nuvio's resume point is the newer one.
});

test('both ways: newer history does not make an old Stremio resume point look new', async () => {
  const stremio = await stremioAccount();
  const nuvio = { ...nuvioAccount(), progress: [] };
  assert.deepEqual(await syncBothWays(stremio, nuvio), NOTHING_LEFT);
  assert.equal(nuvio.progress.find((row) => row.progress_key === 'tt1_s1e3').last_watched, T);
});

test('both ways: a resume point without a date settles too', async () => {
  const stremio = { items: [item('tt2', 'movie', { lastWatched: null, timeOffset: 600000, duration: 6000000 }, { removed: true, temp: true })], addons: [] };
  const nuvio = { ...emptyNuvio(), library: [{ content_id: 'tt2', content_type: 'movie', name: 'Movie', added_at: T }] };
  assert.deepEqual(await syncBothWays(stremio, nuvio), NOTHING_LEFT);
});

test('finishing something later in Nuvio clears its Stremio resume point, an earlier viewing does not', async () => {
  for (const [offset, remaining] of [[HOUR, 0], [-HOUR, 600000]]) {
    const stremio = {
      items: [
        item('tt2', 'movie', { timeOffset: 600000, duration: 6000000 }),
        item('tt1', 'series', { video_id: 'tt1:1:3', timeOffset: 600000, duration: 2400000 }),
      ],
      addons: [],
    };
    const nuvio = {
      ...emptyNuvio(),
      watched: [
        { content_id: 'tt2', content_type: 'movie', title: 'Movie', season: null, episode: null, watched_at: T + offset },
        { content_id: 'tt1', content_type: 'series', title: 'Show', season: 1, episode: 3, watched_at: T + offset },
      ],
    };
    assert.deepEqual(await syncBothWays(stremio, nuvio), NOTHING_LEFT);
    assert.deepEqual(stremio.items.map((entry) => entry.state.timeOffset), [remaining, remaining]);
  }
});

test('unselected categories are not written, and sources are not mutated', async () => {
  const stremio = await stremioAccount();
  const before = structuredClone(stremio.items);
  const plan = await planToStremio(nuvioAccount(), stremio, resolver);
  const changes = buildStremioChanges(plan, stremio.items, new Set(['progress']));
  assert.deepEqual(changes.map((change) => change._id), ['tt1']);
  assert.equal(changes[0].state.watched, before[0].state.watched);
  assert.deepEqual(stremio.items, before);
});

test('unknown Stremio history is never overwritten', async () => {
  const stremio = { items: [item('tt1', 'series', { watched: await encodeWatched([true], ['tt1:9:9']) })], addons: [] };
  const plan = await planToStremio(nuvioAccount(), stremio, resolver);
  assert.ok(!plan.watched.some((entry) => entry.id === 'tt1'));
  assert.ok(plan.skipped.some((entry) => entry.category === 'watched'));
});

test('addon addresses compare equal across notations', () => {
  const expected = 'https://a.example/Cfg%7B/manifest.json';
  for (const url of ['stremio://a.example/Cfg%7B/manifest.json', 'https://A.example/Cfg%7B/', expected]) {
    assert.equal(normalizeAddonUrl(url), expected);
  }
  assert.equal(normalizeAddonUrl('https://a.example/manifest.json?k=1'), 'https://a.example/manifest.json?k=1');
});
