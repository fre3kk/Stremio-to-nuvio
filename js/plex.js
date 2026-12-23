import { mapLimit, requestJson, sleep } from './http.js';
import { SignInExpired } from './session.js';

const ACCOUNT = 'https://clients.plex.tv/api/v2';
const WATCHLIST = 'https://discover.provider.plex.tv/library/sections/watchlist/all';
const TYPES = { movie: 1, show: 2, episode: 4 };
const PAGE = 300;
const WATCHLIST_PAGE = 50;
const READS_AT_ONCE = 4;
// Contacting a server at home can make the browser ask for permission first, and that answer takes a person's time.
const LOCAL_TIMEOUT = 60000;
const REMOTE_TIMEOUT = 15000;
/** Plex limits the speed of its relay, so the direct addresses get a head start. */
const RELAY_DELAY = 4000;
/** Libraries for home videos. Their names say nothing about which title it is. */
const NO_AGENT = /\.none$/;

const headersFor = (clientId, token) => ({
  Accept: 'application/json',
  'X-Plex-Product': 'WatchFerry',
  'X-Plex-Client-Identifier': clientId,
  ...(token && { 'X-Plex-Token': token }),
});

/** Reads a whole list. Plex can put fewer items on a page than asked, so the first page sets the pace. */
async function readAll(read, size) {
  const { Metadata: rows = [], totalSize = rows.length } = await read(0, size);
  if (!rows.length) return [];
  const starts = [];
  for (let start = rows.length; start < totalSize; start += rows.length) starts.push(start);
  const pages = await mapLimit(starts, READS_AT_ONCE, async (start) => (await read(start, rows.length)).Metadata ?? []);
  const all = [...rows, ...pages.flat()];
  if (all.length < totalSize) throw new Error('Plex sent an incomplete list. Try again.');
  return all;
}

const paging = (start, size) => `X-Plex-Container-Start=${start}&X-Plex-Container-Size=${size}`;

/** Only reads: nothing here changes a Plex account or server, apart from signing in and out. */
export class PlexClient {
  /** The address each server last answered on, by server id. */
  #addresses = new Map();

  constructor(token, clientId, user = 'Plex account') {
    this.token = token;
    this.clientId = clientId;
    this.user = user;
  }

  static restore({ token, clientId, user }) {
    return new PlexClient(token, clientId, user);
  }

  /** What `restore` needs to continue this sign-in. */
  get session() {
    return { token: this.token, clientId: this.clientId, user: this.user };
  }

  static async startLink() {
    const clientId = `watchferry-${crypto.randomUUID()}`;
    const pin = await requestJson(`${ACCOUNT}/pins`, { method: 'POST', headers: headersFor(clientId) });
    if (!pin?.id || !pin.code) throw new Error('Plex did not return a code');
    return {
      clientId,
      id: pin.id,
      code: pin.code,
      url: `https://plex.tv/link/?pin=${encodeURIComponent(pin.code)}`,
      expiresAt: Date.now() + (pin.expiresIn || 900) * 1000,
    };
  }

  /** Resolves with a client once the user approves the code; null if cancelled. */
  static async waitForLink({ clientId, id, code, expiresAt }, signal) {
    while (Date.now() < expiresAt) {
      await sleep(2000);
      if (signal.aborted) return null;
      let pin;
      try {
        pin = await requestJson(`${ACCOUNT}/pins/${id}?code=${encodeURIComponent(code)}`, { headers: headersFor(clientId) });
      } catch (error) {
        if (error.status === 404) break;
        throw error;
      }
      if (signal.aborted) return null;
      if (!pin?.authToken) continue;
      const client = new PlexClient(pin.authToken, clientId);
      const user = await client.#account(`${ACCOUNT}/user`);
      client.user = user?.username || user?.title || client.user;
      return client;
    }
    throw new Error('The code expired. Start again to get a new one.');
  }

  async #account(url) {
    try {
      return await requestJson(url, { headers: headersFor(this.clientId, this.token), cache: 'no-store' });
    } catch (error) {
      throw error.status === 401 ? new SignInExpired('Plex') : error;
    }
  }

  /** The servers this account can use, its own first. Throws `SignInExpired` if Plex no longer accepts this sign-in. */
  async servers() {
    const devices = await this.#account(`${ACCOUNT}/resources?includeHttps=1&includeRelay=1&includeIPv6=1`);
    if (!Array.isArray(devices)) throw new Error('Plex sent an unexpected server list');
    return devices
      .filter(({ provides }) => String(provides).split(',').includes('server'))
      .map(({ clientIdentifier: id, name, owned, accessToken, connections = [] }) => ({
        id,
        name: owned ? name : `${name} (shared with you)`,
        owned: Boolean(owned),
        accessToken: accessToken ?? this.token,
        // A secure page cannot call an address without HTTPS.
        connections: connections.filter(({ uri }) => uri?.startsWith('https:')),
      }))
      .sort((a, b) => b.owned - a.owned);
  }

  /** Finds the address that answers first, and returns it with the server's libraries. */
  async #connect(server) {
    const headers = headersFor(this.clientId, server.accessToken);
    const attempt = async ({ uri, local, relay }) => {
      if (relay) await sleep(RELAY_DELAY);
      const timeout = local ? LOCAL_TIMEOUT : REMOTE_TIMEOUT;
      const { MediaContainer } = await requestJson(`${uri}/library/sections`, { headers, timeout, retries: 0, cache: 'no-store' });
      return { uri, sections: MediaContainer?.Directory ?? [] };
    };
    const last = this.#addresses.get(server.id);
    try {
      const found = await (last ? attempt(last).catch(() => Promise.any(server.connections.map(attempt))) : Promise.any(server.connections.map(attempt)));
      this.#addresses.set(server.id, server.connections.find(({ uri }) => uri === found.uri));
      return found;
    } catch ({ errors = [] }) {
      if (errors.some(({ status }) => status === 401 || status === 403)) throw new Error(`Your Plex server ${server.name} refused this sign-in`);
      throw new Error(
        `Your Plex server ${server.name} could not be reached from this browser. Check that it is on, and allow access to your local network if the browser asks. You can also pick “Watchlist only”.`,
      );
    }
  }

  /** `server` is one of `servers()`, or null to read only the watchlist. */
  async pull(server) {
    const [watchlist, library] = await Promise.all([
      readAll(async (start, size) => {
        const data = await this.#account(`${WATCHLIST}?includeGuids=1&sort=watchlistedAt:desc&${paging(start, size)}`);
        return data?.MediaContainer ?? {};
      }, WATCHLIST_PAGE),
      server ? this.#pullServer(server) : { movies: [], shows: [], episodes: [], started: [], history: [] },
    ]);
    return { watchlist, ...library };
  }

  async #pullServer(server) {
    const { uri, sections } = await this.#connect(server);
    const headers = headersFor(this.clientId, server.accessToken);
    const list = (path) =>
      readAll(async (start, size) => {
        const data = await requestJson(`${uri}${path}${paging(start, size)}`, { headers, timeout: LOCAL_TIMEOUT, cache: 'no-store' });
        return data?.MediaContainer ?? {};
      }, PAGE);
    const inLibraries = async (type, filter) => {
      const libraries = sections.filter((section) => section.type === (type === 'movie' ? 'movie' : 'show'));
      const found = await Promise.all(libraries.map(({ key }) => list(`/library/sections/${key}/all?type=${TYPES[type]}&${filter}includeGuids=1&`)));
      return found.flat();
    };

    const [movies, shows, episodes, startedMovies, startedEpisodes, history] = await Promise.all([
      inLibraries('movie', 'unwatched=0&'),
      inLibraries('show', ''),
      inLibraries('episode', 'unwatched=0&'),
      inLibraries('movie', 'inProgress=1&'),
      inLibraries('episode', 'inProgress=1&'),
      // The owner of a server can see what everyone played on it. Account 1 is the owner; others only get their own.
      list(`/status/sessions/history/all?${server.owned ? 'accountID=1&' : ''}sort=viewedAt:desc&`),
    ]);
    const isWatched = ({ viewCount }) => viewCount > 0;
    const homeVideos = new Set(sections.filter(({ agent }) => NO_AGENT.test(agent ?? '')).map(({ key }) => String(key)));
    return {
      movies: movies.filter(isWatched),
      shows,
      episodes: episodes.filter(isWatched),
      started: [...startedMovies, ...startedEpisodes].filter(({ viewOffset }) => viewOffset > 0),
      history: history.filter(
        ({ type, accountID, librarySectionID }) =>
          (type === 'movie' || type === 'episode') && !homeVideos.has(String(librarySectionID)) && (!server.owned || accountID === 1),
      ),
    };
  }

  /** Withdraws WatchFerry's access. */
  async logout() {
    await requestJson('https://plex.tv/api/v2/users/signout', { method: 'DELETE', headers: headersFor(this.clientId, this.token) });
  }
}
