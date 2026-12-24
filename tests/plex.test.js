import test from 'node:test';
import assert from 'node:assert/strict';
import { describeChange } from '../js/changes.js';
import { planCopy } from '../js/migrate.js';
import { findMovie, findShow } from '../js/plex-plan.js';
import { PlexClient } from '../js/plex.js';

const seconds = (date) => Date.parse(date) / 1000;
const guids = (...ids) => ids.map((id) => ({ id }));
const DAY = '2026-03-04T20:00:00.000Z';
const LATER = '2026-03-05T20:00:00.000Z';

const metas = {
  tt1: { id: 'tt1', name: 'Show', poster: 'p', videos: [1, 2, 3].map((episode) => ({ id: `tt1:1:${episode}`, season: 1, episode, released: `2020-01-0${episode}T00:00:00.000Z` })) },
  tt2: { id: 'tt2', name: 'Film', poster: 'p', released: '2021-05-01T00:00:00.000Z', moviedb_id: 22 },
  tt3: { id: 'tt3', name: 'The Godfather', poster: 'p', released: '1972-03-24T00:00:00.000Z' },
  tt4: { id: 'tt4', name: 'Show', poster: 'p', videos: [{ id: 'tt4:1:1', season: 1, episode: 1, released: '1990-01-01T00:00:00.000Z' }] },
};
const searches = {
  'movie|Film': [{ id: 'tt2', name: 'Film', releaseInfo: '2021' }, { id: 'tt9', name: 'Film', releaseInfo: '1999' }],
  'movie|Le Parrain': [{ id: 'tt3', name: 'The Godfather', releaseInfo: '1972' }],
  'series|Show': [{ id: 'tt4', name: 'Show', releaseInfo: '1990' }, { id: 'tt1', name: 'Show', releaseInfo: '2020–' }],
};
const resolver = {
  resolve: async (type, id, accept = () => true) => (metas[id] && accept(metas[id]) ? metas[id] : null),
  search: async (type, name) => (name === 'Offline' ? null : searches[`${type}|${name}`] ?? []),
};
const plex = (changes = {}) => ({ watchlist: [], movies: [], shows: [], episodes: [], started: [], history: [], ...changes });
const nuvio = (changes = {}) => ({ library: [], watched: [], progress: [], addons: [], sharesAddons: false, ...changes });
const trakt = () => ({ watchlist: [], movies: [], shows: [], playback: [], stats: null, receipts: { sent: new Set(), unknown: new Set(), unclear: new Set(), unconfirmed: 0 } });
const rowsOf = (plan, category) => plan[category].flatMap((entry) => entry.rows);
const deletedFilm = { type: 'movie', title: 'Film', originallyAvailableAt: '2021-05-01', viewedAt: seconds(DAY), accountID: 1 };
const deletedEpisode = (index, viewedAt = DAY) => ({
  type: 'episode', grandparentTitle: 'Show', parentIndex: 1, index, originallyAvailableAt: `2020-01-0${index}`, viewedAt: seconds(viewedAt), accountID: 1,
});

test('Plex → Nuvio copies the watchlist, marks and resume points of titles on the server', async () => {
  const show = { ratingKey: '10', title: 'Show', Guid: guids('imdb://tt1', 'tmdb://11') };
  const episode = { type: 'episode', grandparentRatingKey: '10', grandparentTitle: 'Show', parentIndex: 1, viewCount: 1 };
  const source = plex({
    watchlist: [{ type: 'movie', title: 'Film', year: 2021, Guid: guids('imdb://tt2') }],
    movies: [{ ratingKey: '5', title: 'Home video', viewCount: 1, lastViewedAt: seconds(DAY) }],
    shows: [show],
    episodes: [{ ...episode, ratingKey: '11', index: 1, lastViewedAt: seconds(DAY) }],
    started: [{ ...episode, ratingKey: '12', index: 2, viewOffset: 600000, duration: 2400000, lastViewedAt: seconds(LATER) }],
    history: [{ type: 'episode', ratingKey: '11', grandparentTitle: 'Show', viewedAt: seconds(DAY) }],
  });
  const plan = await planCopy('plex', 'nuvio', { plex: source, nuvio: nuvio() }, resolver);
  assert.deepEqual(rowsOf(plan, 'library').map((row) => [row.content_id, row.name, row.release_info]), [['tt2', 'Film', '2021']]);
  assert.deepEqual(rowsOf(plan, 'watched').map((row) => [row.content_id, row.season, row.episode, row.watched_at]), [['tt1', 1, 1, Date.parse(DAY)]]);
  assert.deepEqual(rowsOf(plan, 'progress').map((row) => [row.video_id, row.position, row.duration, row.last_watched]), [['tt1:1:2', 600000, 2400000, Date.parse(LATER)]]);
  assert.deepEqual(plan.skipped.map(({ name, reason }) => [name, reason]), [['Home video', 'Plex has no IMDb or TMDB ID for it']]);
  assert.equal(plan.watched[0].detail.match, undefined);
});

test('titles deleted from Plex are found by name, and say so', async () => {
  const history = [
    deletedFilm,
    { ...deletedFilm, viewedAt: seconds(LATER) },
    { ...deletedFilm, title: 'Le Parrain', originallyAvailableAt: '1972-10-18' },
    { ...deletedFilm, title: 'Nowhere' },
    { ...deletedFilm, title: 'Offline' },
    deletedEpisode(1),
    deletedEpisode(2, LATER),
  ];
  const plan = await planCopy('plex', 'nuvio', { plex: plex({ history }), nuvio: nuvio() }, resolver);
  assert.deepEqual(
    rowsOf(plan, 'watched').map((row) => [row.content_id, row.season, row.episode, row.watched_at]).sort(),
    [['tt1', 1, 1, Date.parse(DAY)], ['tt1', 1, 2, Date.parse(LATER)], ['tt2', null, null, Date.parse(LATER)], ['tt3', null, null, Date.parse(DAY)]],
  );
  const match = (id) => plan.watched.find((entry) => entry.id === id).detail.match;
  assert.deepEqual([match('tt1').sure, match('tt2').sure, match('tt3').sure], [true, true, false]);
  assert.ok(describeChange('watched', plan.watched.find(({ id }) => id === 'tt3')).includes('Please check: no longer on Plex, and “Le Parrain” is probably “The Godfather” (1972)'));
  assert.deepEqual(plan.skipped.map(({ name }) => name).sort(), ['Nowhere', 'Offline']);
});

test('deleted titles reach Stremio and Trakt too, under the id already in use', async () => {
  const source = plex({ history: [deletedFilm, deletedEpisode(1)] });
  const toStremio = await planCopy('plex', 'stremio', { plex: source, stremio: { items: [], addons: [] } }, resolver);
  assert.deepEqual(toStremio.watched.map(({ id, count }) => [id, count]).sort(), [['tt1', 1], ['tt2', 1]]);
  assert.ok(toStremio.watched.every(({ detail }) => detail.match));

  const toTrakt = await planCopy('plex', 'trakt', { plex: source, trakt: trakt() }, resolver);
  assert.deepEqual(rowsOf(toTrakt, 'watched').map((row) => [row.ids.imdb, row.watched_at]).sort(), [['tt1', DAY], ['tt2', DAY]]);

  const has = nuvio({ watched: [{ content_id: 'tmdb:22', content_type: 'movie', season: null, episode: null, watched_at: 1 }] });
  const again = await planCopy('plex', 'nuvio', { plex: plex({ history: [deletedFilm] }), nuvio: has }, resolver);
  assert.deepEqual([again.watched, again.present.watched], [[], 1]);
});

test('a name shared by several titles is settled by dates or left out', async () => {
  const twins = (released) => ({
    search: async () => [{ id: 'a', name: 'Twin', releaseInfo: '2020' }, { id: 'b', name: 'Twin', releaseInfo: '2020' }],
    resolve: async (type, id) => ({ released: released[id] }),
  });
  const movie = { title: 'Twin', date: '2020-06-01' };
  assert.equal((await findMovie(movie, twins({ a: '2020-01-01', b: '2020-06-02' }))).id, 'b');
  assert.ok((await findMovie(movie, twins({ a: '2020-01-01', b: '2020-02-01' }))).reason);
  assert.ok((await findMovie({ title: 'Twin' }, twins({}))).reason);
  // The same name and year is not enough: “Vice-versa” is also what Inside Out is called in French.
  const alone = { search: async () => [{ id: 'a', name: 'Vice Versa', releaseInfo: '2015' }], resolve: async () => ({}) };
  assert.equal((await findMovie({ title: 'Vice-versa', date: '2015-06-17' }, alone)).sure, false);
  assert.ok((await findShow({ title: 'Show', episodes: [{ season: 9, episode: 9, date: '2001-01-01' }] }, resolver)).reason);
  assert.equal((await findShow({ title: 'Show (US)', episodes: [{ season: 1, episode: 2, date: '2020-01-02' }] }, { ...resolver, search: () => searches['series|Show'] })).id, 'tt1');
});

test('the client reads every page, only the owner’s plays, and falls back to another address', async (t) => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (input, { headers }) => {
    const url = new URL(input);
    calls.push(url);
    const answer = (container) => new Response(JSON.stringify({ MediaContainer: container }));
    if (url.host.startsWith('dead')) throw new TypeError('unreachable');
    if (url.host.startsWith('discover')) return answer({ totalSize: 0 });
    assert.equal(headers['X-Plex-Token'], 'server-token');
    if (url.pathname === '/library/sections') {
      return answer({ Directory: [{ key: '1', type: 'movie', agent: 'tv.plex.agents.movie' }, { key: '2', type: 'movie', agent: 'tv.plex.agents.none' }] });
    }
    if (!url.pathname.includes('history')) return answer({ totalSize: 0 });
    const start = Number(url.searchParams.get('X-Plex-Container-Start'));
    const plays = [1, 2, 3, 4, 5].map((viewedAt) => ({ type: 'movie', title: `M${viewedAt}`, accountID: 1, librarySectionID: viewedAt === 5 ? '2' : '1', viewedAt }));
    return answer({ totalSize: 5, Metadata: plays.slice(start, start + 2) });
  });
  const server = { id: 's', name: 'Home', owned: true, accessToken: 'server-token', connections: [{ uri: 'https://dead.plex.direct', local: true }, { uri: 'https://live.plex.direct' }] };
  const { history } = await new PlexClient('token', 'client').pull(server);
  assert.deepEqual(history.map(({ viewedAt }) => viewedAt), [1, 2, 3, 4]);
  assert.ok(calls.filter(({ pathname }) => pathname.includes('history')).every(({ searchParams }) => searchParams.get('accountID') === '1'));
  await assert.rejects(new PlexClient('token', 'client').pull({ ...server, connections: server.connections.slice(0, 1) }), /could not be reached/);
});

test('a list that Plex counts but does not send is an error, not an empty list', async (t) => {
  let container = { totalSize: 42 };
  t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify({ MediaContainer: container })));
  const client = new PlexClient('token', 'client');
  await assert.rejects(client.pull(null), /incomplete list/);
  container = { totalSize: 0 };
  assert.deepEqual((await client.pull(null)).watchlist, []);
});
