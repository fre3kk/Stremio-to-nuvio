import test from 'node:test';
import assert from 'node:assert/strict';
import { encodeWatched } from '../js/bitfield.js';
import { describeChange } from '../js/changes.js';
import { buildStremioChanges, planCopy } from '../js/migrate.js';
import { titleKey, TraktClient, traktRows } from '../js/trakt.js';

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
