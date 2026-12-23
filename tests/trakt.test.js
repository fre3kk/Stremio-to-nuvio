import test from 'node:test';
import assert from 'node:assert/strict';
import { encodeWatched } from '../js/bitfield.js';
import { describeChange } from '../js/changes.js';
import { applyToTrakt, buildStremioChanges, planCopy } from '../js/migrate.js';
import { titleKey } from '../js/plan.js';
import { TraktClient } from '../js/trakt.js';
import { traktRows } from '../js/trakt-plan.js';

const DAY = '2026-03-04T20:00:00.000Z';
const LATER = '2026-03-05T20:00:00.000Z';
const videos = [1, 2, 3].map((episode) => ({ id: `tt1:1:${episode}`, season: 1, episode }));
const metas = { tt1: { name: 'Show', poster: 'show.jpg', videos }, tt2: { name: 'Film', poster: 'film.jpg', background: 'bg.jpg' } };
const resolver = { resolve: async (type, id, accept = () => true) => (metas[id] && accept(metas[id]) ? metas[id] : null) };

const show = { title: 'Show', year: 2020, ids: { trakt: 1, imdb: 'tt1', tmdb: 11, tvdb: 111 } };
const film = { title: 'Film', year: 2021, runtime: 100, ids: { trakt: 2, imdb: 'tt2', tmdb: 22 } };
const obscure = { title: 'Obscure', year: 1970, runtime: 90, ids: { trakt: 3, imdb: null, tmdb: 33 } };

const trakt = (changes = {}) => ({
  watchlist: [
    { type: 'movie', listed_at: DAY, movie: film },
    { type: 'season', listed_at: DAY, season: { number: 1 }, show },
  ],
  movies: [{ last_watched_at: DAY, movie: film }],
  shows: [{ last_watched_at: LATER, show, seasons: [{ number: 1, episodes: [{ number: 2, last_watched_at: LATER }, { number: 1, last_watched_at: DAY }] }] }],
  playback: [{ progress: 25, paused_at: LATER, type: 'episode', show, episode: { season: 1, number: 3, runtime: 40 } }],
  stats: { movies: { watched: 1 }, episodes: { watched: 2 } },
  watchlistLimit: null,
  receipts: { sent: new Set(), unknown: new Set(), unclear: new Set(), unconfirmed: 0 },
  ...changes,
});
const nuvio = (changes = {}) => ({ library: [], watched: [], progress: [], addons: [], sharesAddons: false, ...changes });
const stremio = (items = []) => ({ items, addons: [] });
const rowsOf = (plan, category) => plan[category].flatMap((entry) => entry.rows);

test('Trakt → Nuvio copies the watchlist, history and resume points', async () => {
  const plan = await planCopy('trakt', 'nuvio', { trakt: trakt(), nuvio: nuvio() }, resolver);
  assert.deepEqual(plan.skipped, []);
  const [saved, ...others] = rowsOf(plan, 'library');
  assert.equal(others.length, 0); // A listed season does not add its show.
  assert.deepEqual([saved.content_id, saved.name, saved.poster, saved.background, saved.release_info, saved.added_at], ['tt2', 'Film', 'film.jpg', 'bg.jpg', '2021', Date.parse(DAY)]);
  assert.deepEqual(
    rowsOf(plan, 'watched').map((row) => [row.content_id, row.content_type, row.season, row.episode, row.watched_at]).sort(),
    [['tt1', 'series', 1, 1, Date.parse(DAY)], ['tt1', 'series', 1, 2, Date.parse(LATER)], ['tt2', 'movie', null, null, Date.parse(DAY)]],
  );
  const [point] = rowsOf(plan, 'progress');
  assert.deepEqual([point.progress_key, point.video_id, point.position, point.duration, point.last_watched], ['tt1_s1e3', 'tt1:1:3', 600000, 2400000, Date.parse(LATER)]);

  // Running it again on the result finds nothing.
  const after = nuvio({ library: rowsOf(plan, 'library'), watched: rowsOf(plan, 'watched'), progress: rowsOf(plan, 'progress') });
  const again = await planCopy('trakt', 'nuvio', { trakt: trakt(), nuvio: after }, resolver);
  assert.deepEqual([again.library, again.watched, again.progress], [[], [], []]);
  assert.deepEqual(again.present, { library: 1, watched: 3, progress: 1, addons: 0 });
});

test('Trakt → Stremio merges into records and is repeatable', async () => {
  const existing = {
    _id: 'tt1', name: 'Show', type: 'series', removed: false, temp: false, _ctime: DAY, _mtime: DAY,
    state: { watched: await encodeWatched([true, false, false], videos.map((video) => video.id)), timesWatched: 1, lastWatched: DAY, timeOffset: 0, duration: 0, video_id: null },
  };
  const plan = await planCopy('trakt', 'stremio', { trakt: trakt(), stremio: stremio([existing]) }, resolver);
  assert.deepEqual(plan.watched.find((entry) => entry.id === 'tt1').detail.episodes, [[1, 2]]);
  const changes = buildStremioChanges(plan, [existing]);
  const record = (id) => changes.find((change) => change._id === id);
  assert.deepEqual([record('tt1').state.video_id, record('tt1').state.timeOffset, record('tt1').state.duration], ['tt1:1:3', 600000, 2400000]);
  assert.deepEqual([record('tt2').name, record('tt2').poster, record('tt2').removed, record('tt2').state.timesWatched, record('tt2').state.lastWatched], ['Film', 'film.jpg', false, 1, DAY]);

  const again = await planCopy('trakt', 'stremio', { trakt: trakt(), stremio: stremio(changes) }, resolver);
  assert.deepEqual([again.library, again.watched, again.progress], [[], [], []]);
});

test('a title is matched by whichever of its ids the other account uses', () => {
  const idWith = (known, media = film, type = 'movie') =>
    traktRows(trakt({ movies: [], shows: [], playback: [], watchlist: [{ type: type === 'movie' ? 'movie' : 'show', listed_at: DAY, [type === 'movie' ? 'movie' : 'show']: media }] }), new Set(known)).library[0].content_id;
  assert.equal(idWith([]), 'tt2');
  assert.equal(idWith([titleKey('movie', 'tmdb:22')]), 'tmdb:22');
  assert.equal(idWith([titleKey('movie', 'tmdb:22'), titleKey('movie', 'tt2')]), 'tt2');
  assert.equal(idWith([titleKey('series', 'tmdb:22')]), 'tt2'); // TMDB show 22 is a different title from TMDB movie 22.
  assert.equal(idWith([titleKey('tv', 'tvdb:111')], show, 'series'), 'tvdb:111');
});

test('titles without an IMDb id go to Nuvio by TMDB id and are reported for Stremio', async () => {
  const source = trakt({ watchlist: [{ type: 'movie', listed_at: DAY, movie: obscure }], movies: [], shows: [], playback: [], stats: null });
  const toNuvio = await planCopy('trakt', 'nuvio', { trakt: source, nuvio: nuvio() }, resolver);
  assert.deepEqual(rowsOf(toNuvio, 'library').map((row) => [row.content_id, row.name, row.poster]), [['tmdb:33', 'Obscure', null]]);
  const toStremio = await planCopy('trakt', 'stremio', { trakt: source, stremio: stremio() }, resolver);
  assert.deepEqual(toStremio.library, []);
  assert.deepEqual(toStremio.skipped, [{ category: 'library', name: 'Obscure', reason: 'Trakt has no IMDb ID for it' }]);
});

test('resume points are left out when finished since, nearly done, or of unknown length', async () => {
  const at = (progress, extra = {}) => ({ progress, paused_at: DAY, type: 'movie', movie: film, ...extra });
  const plan = async (playback, movies = []) =>
    planCopy('trakt', 'nuvio', { trakt: trakt({ watchlist: [], shows: [], movies, playback, stats: null }), nuvio: nuvio() }, resolver);
  assert.equal((await plan([at(50)])).progress.length, 1);
  assert.equal((await plan([at(50)], [{ last_watched_at: LATER, movie: film }])).progress.length, 0);
  assert.equal((await plan([at(95)])).progress.length, 0);
  const unknown = await plan([at(50, { movie: { ...film, runtime: null } })]);
  assert.deepEqual([unknown.progress.length, unknown.skipped[0].reason], [0, 'Trakt does not know how long it is']);
});

test('a history that Trakt shortened is reported', () => {
  const { skipped } = traktRows(trakt({ stats: { movies: { watched: 1792 }, episodes: { watched: 2 } } }));
  assert.equal(skipped.length, 1);
  assert.match(skipped[0].reason, /1.792 watched movies but only sent 1$/);
});

test('entries that share an id become one, and views without a date stay undated', async () => {
  const twice = trakt({ watchlist: [], shows: [], playback: [], stats: null, movies: [{ last_watched_at: LATER, movie: film }, { last_watched_at: DAY, movie: film }] });
  assert.deepEqual(traktRows(twice).watched.map((row) => row.watched_at), [Date.parse(LATER)]);
  const undated = { ...twice, movies: [{ last_watched_at: null, movie: film }] };
  const plan = await planCopy('trakt', 'stremio', { trakt: undated, stremio: stremio() }, resolver);
  assert.deepEqual(describeChange('watched', plan.watched[0]), ['Marked as watched on an unknown date']);
  assert.equal(buildStremioChanges(plan, [])[0].state.lastWatched, null);
});

/** Replaces `fetch` for one test and returns the requests it received. */
function mockFetch(t, respond) {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, { headers, body }) => {
    const request = { url: new URL(url), headers, body: body && JSON.parse(body) };
    requests.push(request);
    const { status = 200, data, headers: extra } = respond(request);
    return new Response(data === undefined ? null : JSON.stringify(data), { status, headers: extra });
  });
  return requests;
}
const link = () => ({ deviceCode: 'device', interval: 1, expiresAt: Date.now() + 5000 });

async function signedIn(t, respond) {
  let polls = 0;
  const requests = mockFetch(t, (request) => {
    if (request.url.pathname.endsWith('/device/token')) return ++polls < 3 ? { status: 400 } : { data: { access_token: 'token' } };
    if (request.url.pathname === '/users/settings') return { data: { user: { username: 'ferry' } } };
    return respond(request);
  });
  return { client: await TraktClient.waitForLink(link(), new AbortController().signal), requests };
}

test('signing in waits for approval and then reads every page', async (t) => {
  const { client, requests } = await signedIn(t, ({ url }) => {
    const page = Number(url.searchParams.get('page'));
    // Fewer rows per page than asked for, as Trakt does when progress is included.
    if (url.pathname === '/sync/watched/shows') return { data: [{ page }], headers: { 'X-Pagination-Page-Count': '3' } };
    if (url.pathname === '/users/me/stats') return { status: 404 };
    return { data: [], headers: { 'X-Pagination-Page-Count': '0' } };
  });
  assert.equal(client.user, 'ferry');
  const account = await client.pull();
  assert.deepEqual(account.shows, [{ page: 1 }, { page: 2 }, { page: 3 }]);
  assert.deepEqual([account.movies, account.watchlist, account.playback, account.stats], [[], [], [], null]);
  assert.equal(requests.at(-1).headers.Authorization, 'Bearer token');
  assert.ok(requests.every(({ body }) => !body || !('client_secret' in body)));
});

test('an incomplete answer stops the read instead of passing for a short list', async (t) => {
  const { client } = await signedIn(t, () => ({ data: [] }));
  await assert.rejects(client.pull(), /unexpected response/);
});

test('declined, expired and cancelled codes end the wait', async (t) => {
  let status = 418;
  mockFetch(t, () => ({ status }));
  const { signal } = new AbortController();
  await assert.rejects(TraktClient.waitForLink(link(), signal), /declined/);
  status = 410;
  await assert.rejects(TraktClient.waitForLink(link(), signal), /expired/);
  assert.equal(await TraktClient.waitForLink(link(), AbortSignal.abort()), null);
});

// ---------------------------------------------------------------------------------------------------
// To Trakt

const emptyTrakt = (changes = {}) => trakt({ watchlist: [], movies: [], shows: [], playback: [], stats: null, ...changes });
const series = async (id, flags, state = {}) => ({
  _id: id, name: 'Show', type: 'series', removed: false, temp: false, _ctime: DAY, _mtime: LATER,
  state: { watched: await encodeWatched(flags, videos.map((video) => video.id)), timesWatched: 1, lastWatched: LATER, timeOffset: 0, duration: 0, video_id: null, ...state },
});
const movie = (id, state = {}, rest = {}) => ({ _id: id, name: id, type: 'movie', removed: false, temp: false, _ctime: DAY, _mtime: LATER, state: { timesWatched: 0, lastWatched: null, ...state }, ...rest });
/** Sorted, because titles are read side by side. */
const viewsOf = (plan) => rowsOf(plan, 'watched').map((row) => [row.ids, row.season, row.episode, row.watched_at]).sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1));

test('Stremio → Trakt sends only the date it knows and leaves started titles off the watchlist', async () => {
  const items = [
    await series('tt1', [true, true, false], { video_id: 'tt1:1:3', timeOffset: 600000, duration: 2400000 }),
    movie('tt2', { timesWatched: 1, lastWatched: DAY }),
    movie('tt5'),
    movie('tt6', { timesWatched: 1 }, { removed: true }), // Stremio does not know when.
  ];
  const plan = await planCopy('stremio', 'trakt', { stremio: stremio(items), trakt: emptyTrakt() }, resolver);
  assert.deepEqual(viewsOf(plan), [
    [{ imdb: 'tt1' }, 1, 1, 'unknown'],
    [{ imdb: 'tt1' }, 1, 2, LATER],
    [{ imdb: 'tt2' }, null, null, DAY],
    [{ imdb: 'tt6' }, null, null, 'unknown'],
  ]);
  assert.deepEqual([rowsOf(plan, 'library').map((row) => row.ids), plan.started], [[{ imdb: 'tt5' }], 2]);
  assert.deepEqual([plan.progress, plan.addons, plan.skipped, plan.caution], [[], [], [], undefined]);
  const lines = (id) => describeChange('watched', plan.watched.find((entry) => entry.id === id));
  assert.match(lines('tt1').join(), /^Season 1: episodes 1–2,Last watched .*2026 · 1 without a known date$/);
  assert.deepEqual(lines('tt6'), ['Marked as watched without a date, as it is not known']);
  assert.deepEqual(describeChange('library', plan.library[0]), ['Added to your Trakt watchlist']);
});

test('views that Trakt has under another id are not sent again', async () => {
  const row = (id, type, season = null, episode = null) => ({ content_id: id, content_type: type, title: 'T', season, episode, watched_at: Date.parse(DAY) });
  const source = nuvio({
    watched: [row('tmdb:22', 'movie'), row('tmdb:11', 'series', 1, 1), row('tvdb:111', 'series', 1, 3), row('trakt:1', 'series', 1, 3), row('kitsu:7', 'series', 1, 1), row('tt9', 'channel'), row('tt1', 'series')],
    library: [{ content_id: 'tmdb:22', content_type: 'movie', name: 'Film', added_at: 1 }],
    progress: [{ content_id: 'tt1', content_type: 'series', video_id: 'tt1:1:3', season: 1, episode: 3, position: 600000, duration: 2400000, last_watched: Date.parse(LATER) }],
  });
  const plan = await planCopy('nuvio', 'trakt', { nuvio: source, trakt: trakt() }, resolver);
  assert.deepEqual(viewsOf(plan), [[{ trakt: 1 }, 1, 3, DAY]]); // Once, although two ids name it.
  assert.deepEqual([plan.present.watched, plan.present.library, plan.progress], [3, 1, []]);
  assert.deepEqual(plan.skipped.map((entry) => entry.reason).sort(), ['Trakt cannot look up its ID, kitsu:7', 'Trakt only has movies and shows', 'it is marked as a whole, without individual episodes']);
});

test('marking a watchlist title as watched says that Trakt takes it off', async () => {
  const listed = emptyTrakt({ watchlist: [{ type: 'movie', listed_at: DAY, movie: film }] });
  const plan = await planCopy('stremio', 'trakt', { stremio: stremio([movie('tt2', { timesWatched: 1, lastWatched: DAY })]), trakt: listed }, resolver);
  assert.equal(describeChange('watched', plan.watched[0]).at(-1), 'Trakt then takes it off your watchlist');
});

test('a watchlist with a limit takes the newest titles', async () => {
  const items = ['tt10', 'tt11', 'tt12'].map((id, index) => ({ ...movie(id), _ctime: `2026-01-0${index + 1}T00:00:00.000Z` }));
  const listed = [{ type: 'movie', listed_at: DAY, movie: film }];
  const plan = await planCopy('stremio', 'trakt', { stremio: stremio(items), trakt: emptyTrakt({ watchlist: listed, watchlistLimit: 3 }) }, resolver);
  assert.deepEqual(plan.library.map((entry) => entry.id), ['tt12', 'tt11']);
  assert.match(plan.skipped[0].reason, /holds 3 titles at most, so the 1 title you added first/);
});

test('history that Trakt may already hold raises a caution', async () => {
  const items = [movie('tt5', { timesWatched: 1, lastWatched: DAY })];
  const cautionWith = async (changes) => (await planCopy('stremio', 'trakt', { stremio: stremio(items), trakt: emptyTrakt(changes) }, resolver)).caution;
  assert.equal(await cautionWith({ stats: { movies: { watched: 0 }, episodes: { watched: 0 } } }), undefined);
  assert.match(await cautionWith({ stats: { movies: { watched: 40 }, episodes: { watched: 0 } } }), /counts 40 watched movies but only sent 0/);
});

/** A Trakt account whose lists only show new views once `lag` is off, as cached ones would. */
async function liveTrakt(t, { lag = false, fail = () => null, knows = () => true } = {}) {
  const server = { plays: [], watchlist: [], posts: [], lag };
  const { client, requests } = await signedIn(t, ({ url, body }) => {
    const headers = { 'X-Pagination-Page-Count': '1' };
    if (url.pathname === '/users/me/stats') return { data: null };
    if (!body) {
      const views = server.lag ? [] : server.plays;
      if (url.pathname === '/sync/watched/movies') return { headers, data: views.filter((view) => !view.season).map((view) => ({ last_watched_at: null, movie: { ids: view.ids } })) };
      if (url.pathname === '/sync/watched/shows') return { headers, data: views.filter((view) => view.season).map((view) => ({ last_watched_at: null, show: { ids: view.ids }, seasons: [{ number: view.season, episodes: [{ number: view.episode }] }] })) };
      if (url.pathname.startsWith('/users/me/watchlist')) return { headers, data: server.lag ? [] : server.watchlist.map((ids) => ({ type: 'movie', movie: { ids } })) };
      return { headers, data: [] };
    }
    server.posts.push({ path: url.pathname, body, time: Date.now() });
    const failure = fail(server.posts.length);
    if (failure?.before) return failure.before;
    const missing = { movies: body.movies.filter(({ ids }) => !knows(ids)), shows: [] };
    const movies = body.movies.filter(({ ids }) => knows(ids));
    if (url.pathname === '/sync/watchlist') {
      server.watchlist.push(...movies.map(({ ids }) => ids));
      return { status: 201, data: { added: { movies: movies.length, shows: 0 }, existing: { movies: 0 }, not_found: missing } };
    }
    server.plays.push(...movies.map(({ ids }) => ({ ids })));
    let episodes = 0;
    for (const { ids, seasons } of body.shows) {
      const unknown = [];
      for (const { number: season, episodes: list } of seasons) {
        for (const { number } of list) knows(ids, season, number) ? (episodes++, server.plays.push({ ids, season, episode: number })) : unknown.push({ number: season, episodes: [{ number }] });
      }
      if (unknown.length) missing.shows.push({ ids: { trakt: null, ...ids }, seasons: unknown });
    }
    return failure?.after ?? { data: { added: { movies: movies.length, episodes }, not_found: missing } };
  });
  return { server, client, requests };
}
const compareWith = async (client, items) => planCopy('stremio', 'trakt', { stremio: stremio(items), trakt: await client.pull() }, resolver);

test('nothing is sent twice, even while Trakt still shows its old lists', async (t) => {
  const { server, client, requests } = await liveTrakt(t, { lag: true });
  const items = [await series('tt1', [true, true, false]), movie('tt2', { timesWatched: 1, lastWatched: DAY }), movie('tt5')];
  await applyToTrakt(await compareWith(client, items), client);
  assert.deepEqual(server.posts.map(({ path }) => path), ['/sync/history', '/sync/watchlist']);
  assert.ok(server.posts[1].time - server.posts[0].time >= 1000); // One write per second.
  assert.deepEqual(server.posts[0].body, {
    movies: [{ ids: { imdb: 'tt2' }, watched_at: DAY }],
    shows: [{ ids: { imdb: 'tt1' }, seasons: [{ number: 1, episodes: [{ number: 1, watched_at: 'unknown' }, { number: 2, watched_at: LATER }] }] }],
  });
  for (const lag of [true, false]) {
    server.lag = lag;
    const again = await compareWith(client, items);
    assert.deepEqual([again.watched, again.library, again.present.watched, again.present.library], [[], [], 3, 1]);
  }
  assert.equal(server.plays.length, 3);
  assert.ok(requests.length > 10);
});

test('what Trakt does not know is reported and not offered again', async (t) => {
  const { client } = await liveTrakt(t, { knows: (ids, season, episode) => ids.imdb !== 'tt5' && episode !== 2 });
  const items = [await series('tt1', [true, true, false]), movie('tt5')];
  await applyToTrakt(await compareWith(client, items), client);
  const again = await compareWith(client, items);
  assert.deepEqual([again.watched, again.library, again.caution], [[], [], undefined]);
  assert.deepEqual(again.skipped, [
    { category: 'watched', name: 'Show', reason: 'Trakt does not have 1 episode of it' },
    { category: 'library', name: 'tt5', reason: 'Trakt does not have it' },
  ]);
});

test('a history write is never repeated on its own, and an unclear failure raises a caution', async (t) => {
  // Trakt processes the views, but the answer is lost.
  const { server, client } = await liveTrakt(t, { lag: true, fail: (post) => (post === 1 ? { after: { status: 504 } } : null) });
  const items = [movie('tt2', { timesWatched: 1, lastWatched: DAY })];
  await assert.rejects(applyToTrakt(await compareWith(client, items), client), /HTTP 504/);
  assert.equal(server.posts.length, 1);
  assert.match((await compareWith(client, items)).caution, /interrupted/);
  server.lag = false;
  assert.deepEqual((await compareWith(client, items)).watched, []);
});

test('being told to slow down is retried, because nothing was written', async (t) => {
  const { server, client } = await liveTrakt(t, { fail: (post) => (post === 1 ? { before: { status: 429, headers: { 'Retry-After': '1' } } } : null) });
  await applyToTrakt(await compareWith(client, [movie('tt2', { timesWatched: 1, lastWatched: DAY })]), client);
  assert.deepEqual([server.posts.length, server.plays.length], [2, 1]);
});

test('a full account is explained', async (t) => {
  const { client } = await liveTrakt(t, { fail: () => ({ before: { status: 420 } }) });
  await assert.rejects(applyToTrakt(await compareWith(client, [movie('tt5')]), client), /reached its limit/);
});

test('copying other titles does not clear the caution about an interrupted copy', async (t) => {
  const { client } = await liveTrakt(t, { lag: true, fail: (post) => (post === 1 ? { after: { status: 504 } } : null) });
  const unclear = movie('tt2', { timesWatched: 1, lastWatched: DAY });
  await assert.rejects(applyToTrakt(await compareWith(client, [unclear]), client), /HTTP 504/);
  const other = movie('tt7', { timesWatched: 1, lastWatched: DAY });
  const plan = await compareWith(client, [other]);
  assert.equal(plan.caution, undefined); // It was not part of the interrupted copy.
  await applyToTrakt(plan, client);
  assert.match((await compareWith(client, [unclear, other])).caution, /interrupted/);
});

test('a new sign-in shortly after a copy raises a caution, because Trakt may still show its old lists', async (t) => {
  const stored = new Map();
  const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: (key) => stored.get(key) ?? null, setItem: (key, value) => stored.set(key, value) } });
  t.after(() => (original ? Object.defineProperty(globalThis, 'localStorage', original) : delete globalThis.localStorage));

  const { client } = await liveTrakt(t, { lag: true });
  const items = [movie('tt2', { timesWatched: 1, lastWatched: DAY })];
  const plan = await compareWith(client, items);
  assert.equal(plan.caution, undefined);
  await applyToTrakt(plan, client);
  assert.equal((await compareWith(client, items)).caution, undefined); // The same sign-in knows what it sent.
  assert.match((await compareWith(new TraktClient('token'), items)).caution, /less than two hours ago/);
  for (const key of stored.keys()) stored.set(key, String(Date.now() - 3 * 60 * 60 * 1000));
  assert.equal((await compareWith(new TraktClient('token'), items)).caution, undefined);
});

test('titles that were just sent count towards the watchlist limit while Trakt does not show them', async (t) => {
  const { client } = await liveTrakt(t, { lag: true });
  client.watchlistLimit = 2;
  await applyToTrakt(await compareWith(client, [movie('tt10'), movie('tt11')]), client);
  const again = await compareWith(client, [movie('tt10'), movie('tt11'), movie('tt12')]);
  assert.deepEqual([again.library, again.present.library], [[], 2]);
  assert.match(again.skipped[0].reason, /holds 2 titles at most/);
});

test('views that Trakt says it updated count as confirmed', async (t) => {
  const { client } = await liveTrakt(t, { fail: () => ({ after: { data: { added: { movies: 0, episodes: 0 }, updated: { movies: 1, episodes: 0 }, not_found: {} } } }) });
  const items = [movie('tt2', { timesWatched: 1, lastWatched: DAY })];
  await applyToTrakt(await compareWith(client, items), client);
  assert.deepEqual((await compareWith(client, items)).skipped, []);
});

test('a watched series without a usable episode list stays off the watchlist', async () => {
  const unlisted = await series('tt404', [true, false, false]);
  const plan = await planCopy('stremio', 'trakt', { stremio: stremio([unlisted]), trakt: emptyTrakt() }, resolver);
  assert.deepEqual([plan.library, plan.started, plan.skipped.length], [[], 1, 1]);
});

test('a movie and a show with the same TMDB number stay apart', async () => {
  const row = (type, season = null, episode = null) => ({ content_id: 'tmdb:5', content_type: type, title: type, season, episode, watched_at: Date.parse(DAY) });
  const source = nuvio({
    library: [{ content_id: 'tmdb:5', content_type: 'movie', name: 'Film', added_at: 1 }],
    watched: [row('series', 1, 1)],
  });
  const plan = await planCopy('nuvio', 'trakt', { nuvio: source, trakt: emptyTrakt() }, resolver);
  assert.deepEqual(rowsOf(plan, 'library').map(({ type, ids }) => [type, ids]), [['movie', { tmdb: 5 }]]);
  assert.deepEqual(rowsOf(plan, 'watched').map(({ type, season, episode }) => [type, season, episode]), [['series', 1, 1]]);
  assert.deepEqual(plan.skipped, []);
});

test('dates that an earlier copy from Stremio made up do not reach Trakt', async () => {
  const items = [await series('tt1', [true, true, true])];
  const toNuvio = await planCopy('stremio', 'nuvio', { stremio: stremio(items), nuvio: nuvio() }, resolver);
  const plan = await planCopy('nuvio', 'trakt', { nuvio: nuvio({ watched: rowsOf(toNuvio, 'watched') }), trakt: emptyTrakt() }, resolver);
  assert.deepEqual(rowsOf(plan, 'watched').map((view) => view.watched_at), ['unknown', 'unknown', LATER]);
});
