import test from 'node:test';
import assert from 'node:assert/strict';
import { NuvioClient } from '../js/nuvio.js';
import { loadChoices, SavedSession, saveChoices, SignInExpired } from '../js/session.js';
import { StremioClient } from '../js/stremio.js';
import { TraktClient } from '../js/trakt.js';

function storage() {
  const map = new Map();
  return { map, getItem: (key) => map.get(key) ?? null, setItem: (key, value) => map.set(key, String(value)), removeItem: (key) => map.delete(key) };
}

/** A browser with one device storage. `openTab()` switches to a new tab, and calling its result switches back to it. */
function browser(t) {
  const names = ['sessionStorage', 'localStorage'];
  const originals = names.map((name) => Object.getOwnPropertyDescriptor(globalThis, name));
  const set = (name, value) => Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  t.after(() => names.forEach((name, i) => (originals[i] ? Object.defineProperty(globalThis, name, originals[i]) : delete globalThis[name])));
  const device = storage();
  set('localStorage', device);
  const openTab = () => {
    const tab = storage();
    const show = () => set('sessionStorage', tab);
    show();
    return show;
  };
  const first = openTab();
  return { device, openTab, first, set };
}

/** Answers every request with `answer({ url, body, token })`, as `{ status, data }`. */
function serve(t, answer) {
  const original = globalThis.fetch;
  t.after(() => (globalThis.fetch = original));
  globalThis.fetch = async (address, { headers, body }) => {
    const { status = 200, data = null } = answer({ url: new URL(address), body: body && JSON.parse(body), token: headers.Authorization?.slice(7) });
    return new Response(JSON.stringify(data), { status });
  };
}

const SERVER = { url: 'https://nuvio.test', key: 'public', linkUrl: 'https://nuvio.test/link' };

/** A Nuvio where every refresh token works once. */
function nuvioServer(t) {
  const server = { valid: 'a1', refresh: 'r1', renewals: 0 };
  serve(t, ({ url, body, token }) => {
    if (url.pathname === '/auth/v1/token') {
      if (body.refresh_token !== server.refresh) return { status: 400, data: { msg: 'Already Used' } };
      server.renewals++;
      Object.assign(server, { valid: `a${server.renewals + 1}`, refresh: `r${server.renewals + 1}` });
      return { data: { access_token: server.valid, refresh_token: server.refresh } };
    }
    return token === server.valid ? { data: [{ profile_index: 1, name: 'Me' }] } : { status: 401, data: { message: 'JWT expired' } };
  });
  return server;
}

function restoreNuvio() {
  const saved = SavedSession.load('nuvio');
  const client = NuvioClient.restore(saved.data);
  client.tokens.renew = saved.renew;
  return client;
}

test('a sign-in survives a refresh, but reaches other tabs only when it is kept', (t) => {
  const { device, openTab } = browser(t);
  const data = { authKey: 'key', user: 'me@example.com', ownsSession: true };
  const first = SavedSession.start('stremio', data);
  assert.deepEqual(SavedSession.load('stremio').data, data);
  assert.equal(device.map.size, 0);
  const back = openTab();
  assert.equal(SavedSession.load('stremio'), null);

  const second = SavedSession.start('stremio', data);
  second.keep(true);
  assert.equal(sessionStorage.map.size, 0);
  openTab();
  const shared = SavedSession.load('stremio');
  assert.deepEqual([shared.kept, shared.id, shared.withdrawn], [true, second.id, false]);

  back();
  second.keep(false);
  assert.deepEqual([shared.withdrawn, second.withdrawn, device.map.size], [true, false, 0]);
  assert.equal(SavedSession.load('stremio').id, second.id);
  second.forget();
  assert.equal(SavedSession.load('stremio'), null);
  assert.notEqual(first.id, second.id);
});

for (const [action, end] of [['signing out', (saved) => saved.forget()], ['unticking the box', (saved) => saved.keep(false)]]) {
  test(`${action} in a duplicated tab also ends the sign-in that was kept on the device`, (t) => {
    const { device, openTab, first } = browser(t);
    const original = SavedSession.start('stremio', { authKey: 'key' });
    const copied = [...sessionStorage.map];
    const duplicate = openTab();
    copied.forEach(([key, value]) => sessionStorage.setItem(key, value));
    const live = SavedSession.load('stremio');
    assert.equal(live.kept, false);
    first();
    original.keep(true);

    duplicate();
    assert.equal(live.kept, true);
    copied.forEach(([key, value]) => sessionStorage.setItem(key, value));
    const reloaded = SavedSession.load('stremio');
    assert.deepEqual([reloaded.kept, sessionStorage.map.size], [true, 0]);
    end(live);
    assert.deepEqual([device.map.size, original.withdrawn, reloaded.withdrawn], [0, true, true]);
  });
}

test('a duplicated tab uses the tokens of the kept sign-in', async (t) => {
  const { openTab } = browser(t);
  const server = nuvioServer(t);
  const original = SavedSession.start('nuvio', { server: SERVER, user: 'me', accessToken: 'old', refreshToken: 'r1' });
  const copied = new Map(sessionStorage.map);
  original.keep(true);
  await restoreNuvio().profiles();
  openTab();
  for (const [key, value] of copied) sessionStorage.setItem(key, value);
  await restoreNuvio().profiles();
  assert.equal(server.renewals, 1);
});

test('an expired Nuvio sign-in is renewed once and the new tokens are saved', async (t) => {
  browser(t);
  const server = nuvioServer(t);
  SavedSession.start('nuvio', { server: SERVER, user: 'me', accessToken: 'old', refreshToken: 'r1' });
  const client = restoreNuvio();
  await Promise.all([client.profiles(), client.profiles(), client.profiles()]);
  assert.equal(server.renewals, 1);
  assert.deepEqual(SavedSession.load('nuvio').data, { server: SERVER, user: 'me', accessToken: 'a2', refreshToken: 'r2' });
});

test('a tab uses the tokens that another tab renewed', async (t) => {
  const { openTab } = browser(t);
  const server = nuvioServer(t);
  SavedSession.start('nuvio', { server: SERVER, user: 'me', accessToken: 'old', refreshToken: 'r1' }).keep(true);
  const one = restoreNuvio();
  openTab();
  const two = restoreNuvio();
  await one.profiles();
  await two.profiles();
  assert.equal(server.renewals, 1);
});

test('signing out during a renewal does not bring the sign-in back', async (t) => {
  browser(t);
  nuvioServer(t);
  const saved = SavedSession.start('nuvio', { server: SERVER, user: 'me', accessToken: 'old', refreshToken: 'r1' });
  const reading = restoreNuvio().profiles();
  saved.forget();
  await reading;
  assert.equal(SavedSession.load('nuvio'), null);
});

test('a refused sign-in is told apart from a service that is down', async (t) => {
  browser(t);
  let answer;
  serve(t, () => answer);
  const nuvio = NuvioClient.restore({ server: SERVER, user: 'me', accessToken: 'old', refreshToken: 'spent' });
  const trakt = TraktClient.restore({ user: 'me', accessToken: 'old', refreshToken: null });
  const stremio = StremioClient.restore({ authKey: 'old', user: 'me', ownsSession: true });
  answer = { status: 401, data: { error: 'invalid_grant' } };
  await assert.rejects(nuvio.profiles(), SignInExpired);
  await assert.rejects(trakt.verify(), SignInExpired);
  answer = { data: { error: { code: 1, message: 'Session does not exist' } } };
  await assert.rejects(stremio.verify(), SignInExpired);
  answer = { status: 404 };
  for (const check of [nuvio.profiles(), trakt.verify(), stremio.verify()]) await assert.rejects(check, (error) => !(error instanceof SignInExpired));
});

test('Trakt renews its sign-in without a client secret, and repeats the refused request', async (t) => {
  browser(t);
  const asked = [];
  serve(t, ({ url, body, token }) => {
    asked.push(url.pathname);
    if (url.pathname === '/oauth/token') {
      assert.deepEqual(Object.keys(body).sort(), ['client_id', 'grant_type', 'refresh_token']);
      return { data: { access_token: 'new', refresh_token: 'r2' } };
    }
    return token === 'new' ? { data: { user: { username: 'po' }, limits: { watchlist: { item_count: 5 } } } } : { status: 401 };
  });
  const client = TraktClient.restore({ user: 'old name', accessToken: 'old', refreshToken: 'r1' });
  await client.verify();
  assert.deepEqual(asked, ['/users/settings', '/oauth/token', '/users/settings']);
  assert.deepEqual([client.session, client.watchlistLimit], [{ user: 'po', accessToken: 'new', refreshToken: 'r2' }, 5]);
});

test('a copy to Trakt in another tab is noticed', async (t) => {
  browser(t);
  const request = globalThis.fetch;
  t.after(() => (globalThis.fetch = request));
  globalThis.fetch = async () => new Response('[]', { headers: { 'X-Pagination-Page-Count': '1' } });
  const [one, two] = [new TraktClient('token'), new TraktClient('token')];
  assert.equal((await two.pull()).copiedEarlier, false);
  await one.addHistory([{ key: 'a', type: 'movie', ids: { imdb: 'tt1' }, watched_at: 'unknown' }]);
  assert.deepEqual([(await one.pull()).copiedEarlier, (await two.pull()).copiedEarlier], [false, true]);
  await two.addHistory([{ key: 'b', type: 'movie', ids: { imdb: 'tt2' }, watched_at: 'unknown' }]);
  assert.deepEqual([(await one.pull()).copiedEarlier, (await two.pull()).copiedEarlier], [true, true]);
});

test('without browser storage everything works until a refresh', (t) => {
  const { set } = browser(t);
  const refuse = () => {
    throw new Error('denied');
  };
  for (const area of ['sessionStorage', 'localStorage']) set(area, { getItem: refuse, setItem: refuse, removeItem: refuse });
  const saved = SavedSession.start('stremio', { authKey: 'key' });
  saved.keep(true);
  saveChoices({ from: 'trakt' });
  assert.deepEqual([saved.kept, saved.withdrawn, SavedSession.load('stremio'), loadChoices()], [false, false, null, {}]);
});
