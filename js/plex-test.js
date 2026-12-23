// Temporary: finds out what a static page can read from Plex. Not part of the app; delete it with plex-test.html.
//
// It only reads. The report holds no titles, names, addresses or tokens, so it can be shared.

import { request, requestJson, sleep } from './http.js';

const ACCOUNT = 'https://clients.plex.tv/api/v2';
const WATCHLIST = 'https://discover.provider.plex.tv/library/sections/watchlist/all';
const HEADERS = { Accept: 'application/json', 'X-Plex-Product': 'WatchFerry test', 'X-Plex-Client-Identifier': crypto.randomUUID() };
const MOVIE = 1;
const EPISODE = 4;
// Long enough to answer the browser's question about the local network.
const LOCAL_TIMEOUT = 60000;
const REMOTE_TIMEOUT = 15000;

const root = document.getElementById('test');
const results = []; // { name, status, note, example }; `example` is shown on this page but left out of the report.
let token = null;
let running = false;

// ------------------------------------------------------------------ Page

function h(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children.filter(Boolean));
  return node;
}

const button = (label, onclick, className = '') => h('button', { type: 'button', onclick, className }, label);

function report() {
  const lines = results.map(({ name, status, note }) => `[${status}] ${name}: ${note}`);
  return [`WatchFerry Plex test, ${new Date().toISOString()}`, navigator.userAgent, ...lines].join('\n');
}

function render(...extra) {
  root.replaceChildren(
    ...results.map(({ name, status, note, example }) =>
      h('div', {}, h('strong', {}, `${{ OK: '✓', FAIL: '✗', NONE: '–' }[status]} ${name}`), h('p', { className: 'muted' }, note), example && h('p', {}, example)),
    ),
    ...extra.filter(Boolean),
  );
}

function add(name, status, note, example) {
  results.push({ name, status, note, example });
  render(h('p', {}, 'Working…'));
}

/** Runs one check. A failure is a result too, so it never stops the others. */
async function check(name, work) {
  try {
    const { status = 'OK', note, example, value } = await work();
    add(name, status, note, example);
    return value;
  } catch (error) {
    add(name, 'FAIL', withoutHost(error));
    return undefined;
  }
}

/** Server addresses contain the person's IP address, so they stay out of the report. */
const withoutHost = ({ message, status }) => (status ? `HTTP ${status}` : String(message).replace(/\S+\.plex\.direct(:\d+)?/g, 'the server'));

// ------------------------------------------------------------------ Plex

const signedIn = (accessToken) => ({ ...HEADERS, 'X-Plex-Token': accessToken });
const page = (size) => `X-Plex-Container-Start=0&X-Plex-Container-Size=${size}`;

/** Says which outside ids `items` carry. */
function idNote(items) {
  const has = (kind) => items.filter(({ Guid }) => Guid?.some(({ id }) => id?.startsWith(`${kind}://`))).length;
  return `of ${items.length} checked, ${has('imdb')} have an IMDb ID, ${has('tmdb')} TMDB, ${has('tvdb')} TVDB`;
}

const day = (seconds) => new Date(seconds * 1000).toLocaleDateString();

async function signIn() {
  results.length = 0;
  render(h('p', {}, 'Asking Plex for a code…'));
  try {
    const pin = await requestJson(`${ACCOUNT}/pins`, { method: 'POST', headers: HEADERS, retries: 0 });
    if (!pin?.id || !pin.code) throw new Error('Plex did not return a code');
    render(
      h('p', {}, 'Open Plex and approve this code: ', h('strong', {}, pin.code)),
      h('p', {}, h('a', { href: `https://plex.tv/link/?pin=${encodeURIComponent(pin.code)}`, target: '_blank', rel: 'noopener noreferrer' }, 'Open plex.tv/link')),
      h('p', { className: 'muted' }, 'This page continues by itself once you have approved it.'),
    );
    token = await waitForApproval(pin);
  } catch (error) {
    render(h('p', { className: 'error' }, `Sign-in failed: ${error.message}`), button('Try again', signIn));
    return;
  }
  add('Sign-in', 'OK', 'Plex accepted the code and returned a session');
  await runChecks();
}

async function waitForApproval({ id, code, expiresIn }) {
  const deadline = Date.now() + (expiresIn || 900) * 1000;
  while (Date.now() < deadline) {
    await sleep(2000);
    const { authToken } = await requestJson(`${ACCOUNT}/pins/${id}?code=${encodeURIComponent(code)}`, { headers: HEADERS });
    if (authToken) return authToken;
  }
  throw new Error('the code expired');
}

async function runChecks() {
  if (running) return;
  running = true;
  results.length = 1; // Keeps the sign-in.
  try {
    await check('Watchlist', readWatchlist);
    const servers = await check('Server list', listServers);
    for (const [index, server] of (servers ?? []).entries()) await checkServer(server, `Server ${index + 1}`);
  } finally {
    running = false;
  }
  const text = report();
  render(
    h('label', { className: 'field' }, 'Report, without titles, names or addresses', h('textarea', { readOnly: true, rows: 10, value: text })),
    button('Copy report', async (event) => {
      await navigator.clipboard.writeText(text);
      event.target.textContent = 'Copied';
    }),
    button('Run again', runChecks),
    button('Sign out of Plex', signOut),
  );
}

async function readWatchlist() {
  const data = await requestJson(`${WATCHLIST}?includeGuids=1&${page(20)}`, { headers: signedIn(token) });
  const { Metadata: items = [], totalSize } = data?.MediaContainer ?? {};
  if (!items.length) return { status: 'NONE', note: 'It could be read, but it is empty' };
  return { note: `${totalSize ?? 'unknown number of'} titles; ${idNote(items)}`, example: `For example: ${items[0].title}` };
}

async function listServers() {
  const devices = await requestJson(`${ACCOUNT}/resources?includeHttps=1&includeRelay=1&includeIPv6=1`, { headers: signedIn(token) });
  const servers = devices.filter(({ provides }) => String(provides).split(',').includes('server'));
  if (!servers.length) return { status: 'NONE', note: 'No server is linked to this account' };
  const owned = servers.filter((server) => server.owned).length;
  return { note: `${servers.length} found, ${owned} owned`, value: servers };
}

const kindOf = ({ local, relay }) => (relay ? 'relay' : local ? 'local' : 'remote');

async function checkServer(server, label) {
  const headers = signedIn(server.accessToken ?? token);
  const connections = (server.connections ?? []).filter(({ uri }) => uri?.startsWith('https:'));
  const order = ['local', 'remote', 'relay'];
  connections.sort((a, b) => order.indexOf(kindOf(a)) - order.indexOf(kindOf(b)));
  const version = `version ${server.productVersion ?? 'unknown'}, ${server.owned ? 'owned' : 'shared with you'}`;
  if (!connections.length) return add(label, 'FAIL', `${version}; Plex lists no secure address for it`);

  let reached = null;
  for (const connection of connections) {
    const kind = kindOf(connection);
    const timeout = kind === 'local' ? LOCAL_TIMEOUT : REMOTE_TIMEOUT;
    await check(`${label}, ${kind} address`, async () => {
      const started = Date.now();
      try {
        const data = await requestJson(`${connection.uri}/library/sections`, { headers, timeout, retries: 0 });
        reached ??= { uri: connection.uri, sections: data?.MediaContainer?.Directory ?? [] };
        return { note: `${version}; answered in ${Date.now() - started} ms` };
      } catch (error) {
        if (error.status) return { status: 'FAIL', note: `${version}; answered with HTTP ${error.status}` };
        const why = (await answersAtAll(connection.uri))
          ? 'it answers, but does not allow this website to read the reply'
          : 'no answer: it is unreachable from here, or the browser blocked it';
        return { status: 'FAIL', note: `${version}; ${why}` };
      }
    });
  }
  if (reached) await readServer(reached, headers, label);
}

/** Tells a server that refuses this website from one that cannot be reached. */
async function answersAtAll(uri) {
  try {
    await fetch(`${uri}/identity`, { mode: 'no-cors', credentials: 'omit', referrerPolicy: 'no-referrer', signal: AbortSignal.timeout(REMOTE_TIMEOUT) });
    return true;
  } catch {
    return false;
  }
}

async function readServer({ uri, sections }, headers, label) {
  const read = async (path) => (await request(`${uri}${path}`, { headers, timeout: LOCAL_TIMEOUT })).data?.MediaContainer ?? {};

  /** Titles of one type from every library that match `accept`, latest first. */
  const find = async (type, filter, accept) => {
    const found = [];
    for (const { key } of sections.filter((section) => section.type === (type === MOVIE ? 'movie' : 'show'))) {
      const { Metadata = [] } = await read(`/library/sections/${key}/all?type=${type}&${filter}sort=lastViewedAt:desc&includeGuids=1&${page(50)}`);
      found.push(...Metadata.filter(accept));
    }
    return found;
  };
  const isWatched = ({ viewCount, lastViewedAt }) => viewCount > 0 && lastViewedAt > 0;
  const showsOf = async (episodes) => {
    const keys = [...new Set(episodes.map((episode) => episode.grandparentRatingKey).filter(Boolean))].slice(0, 5);
    return (await Promise.all(keys.map((key) => read(`/library/metadata/${key}?includeGuids=1`)))).flatMap(({ Metadata = [] }) => Metadata);
  };

  await check(`${label}, watched movies`, async () => {
    const movies = await find(MOVIE, '', isWatched);
    if (!movies.length) return { status: 'NONE', note: 'No watched movie found' };
    return { note: `dates are present; ${idNote(movies)}`, example: `For example: ${movies[0].title}, ${day(movies[0].lastViewedAt)}` };
  });

  const kinds = {};
  for (const { type, agent } of sections) kinds[`${type} (${agent ?? 'no agent'})`] = (kinds[`${type} (${agent ?? 'no agent'})`] ?? 0) + 1;
  add(`${label}, libraries`, 'OK', Object.entries(kinds).map(([kind, count]) => `${count} × ${kind}`).join(', ') || 'none');

  // The server can hold a watched movie as a mark on the title, as an entry in the play history, or both.
  const movieLibraries = sections.filter(({ type }) => type === 'movie');
  for (const [index, { key }] of movieLibraries.entries()) {
    const name = `${label}, movie library ${index + 1}`;
    await check(`${name}, marks`, async () => {
      const sizeOf = async (filter) => {
        const { totalSize, size } = await read(`/library/sections/${key}/all?type=${MOVIE}&${filter}${page(1)}`);
        return totalSize ?? size ?? 0;
      };
      const { Metadata = [] } = await read(`/library/sections/${key}/all?type=${MOVIE}&unwatched=0&includeGuids=1&${page(50)}`);
      const count = (test) => Metadata.filter(test).length;
      return {
        note:
          `${await sizeOf('')} movies, ${await sizeOf('unwatched=0&')} watched according to the server; of ${Metadata.length} of those, ` +
          `${count(({ viewCount }) => viewCount > 0)} have a view count and ${count(({ lastViewedAt }) => lastViewedAt > 0)} a date; ${idNote(Metadata)}`,
      };
    });
    await check(`${name}, history`, () => describeHistory(`librarySectionID=${key}&`));
  }

  // On an owned server, account 1 is the owner.
  await check(`${label}, history of the owner`, () => describeHistory('accountID=1&'));

  async function describeHistory(filter) {
    const { Metadata = [], totalSize } = await read(`/status/sessions/history/all?${filter}sort=viewedAt:desc&${page(300)}`);
    if (!Metadata.length) return { status: 'NONE', note: 'No plays' };
    const movies = Metadata.filter(({ type }) => type === 'movie');
    const kept = movies.filter(({ ratingKey }) => ratingKey);
    const accounts = new Set(Metadata.map(({ accountID }) => accountID)).size;
    let looked = 'none of the movies link to a title';
    if (kept.length) {
      const keys = [...new Set(kept.map(({ ratingKey }) => ratingKey))].slice(0, 5);
      const titles = await Promise.all(keys.map((key) => read(`/library/metadata/${key}?includeGuids=1`).then(({ Metadata: [title] = [] }) => title, () => null)));
      const found = titles.filter(Boolean);
      looked = `${found.length} of ${keys.length} movies looked up still exist, ${found.filter(({ viewCount }) => viewCount > 0).length} marked watched; ${idNote(found)}`;
    }
    return {
      note:
        `${totalSize ?? 'unknown number of'} plays; the latest ${Metadata.length} are by ${accounts} account${accounts === 1 ? '' : 's'} and include ` +
        `${movies.length} movies, ${kept.length} linked to a title; ${looked}`,
    };
  }

  await check(`${label}, watched episodes`, async () => {
    const episodes = await find(EPISODE, '', isWatched);
    if (!episodes.length) return { status: 'NONE', note: 'No watched episode found' };
    const numbered = episodes.filter(({ parentIndex, index }) => parentIndex != null && index != null).length;
    const [first] = episodes;
    return {
      note: `dates are present; ${numbered} of ${episodes.length} have season and episode numbers; shows: ${idNote(await showsOf(episodes))}`,
      example: `For example: ${first.grandparentTitle} S${first.parentIndex}E${first.index}, ${day(first.lastViewedAt)}`,
    };
  });

  await check(`${label}, resume points`, async () => {
    const isStarted = ({ viewOffset }) => viewOffset > 0;
    const items = [...(await find(MOVIE, 'inProgress=1&', isStarted)), ...(await find(EPISODE, 'inProgress=1&', isStarted))];
    if (!items.length) return { status: 'NONE', note: 'Nothing is partly watched' };
    const complete = items.filter(({ duration, lastViewedAt }) => duration > 0 && lastViewedAt > 0).length;
    return {
      note: `${items.length} found, ${complete} with length and date`,
      example: `For example: ${items[0].title}, stopped at ${Math.round(items[0].viewOffset / 60000)} min`,
    };
  });

  await check(`${label}, play history`, async () => {
    const { Metadata = [], totalSize } = await read(`/status/sessions/history/all?sort=viewedAt:desc&${page(20)}`);
    if (!Metadata.length) return { status: 'NONE', note: 'It could be read, but it is empty' };
    return { note: `${totalSize ?? 'unknown number of'} plays; ${Metadata.filter(({ viewedAt }) => viewedAt > 0).length} of ${Metadata.length} checked are dated` };
  });
}

async function signOut() {
  try {
    await requestJson('https://plex.tv/api/v2/users/signout', { method: 'DELETE', headers: signedIn(token) });
    token = null;
    results.length = 0;
    render(h('p', {}, 'Signed out of Plex.'), button('Start again', signIn));
  } catch (error) {
    root.append(h('p', { className: 'error' }, `Signing out failed: ${error.message}. You can remove “WatchFerry test” under Authorized Devices in your Plex account.`));
  }
}

render(h('p', {}, 'You need a Plex account, ideally with a server. Your browser may ask to reach devices on your local network: allow it, or the server test cannot work.'), button('Sign in to Plex', signIn, 'primary'));
