import { chunk, request, requestJson, sleep } from './http.js';

const API = 'https://api.trakt.tv';
const AUTH = 'https://auth.trakt.tv/oauth';
// Public by design: it is visible in every sign-in, and signing in with a code needs no client secret.
const CLIENT_ID = 'uwrZKJhkyfXsg9vrBMN1Pe4raWkJdC3x7nVGxK-1NhQ';

// Trakt documents no maximum. Small batches keep an interrupted one easy to check.
const BATCH = 250;
const HISTORY = '/sync/history';
const WRITE_INTERVAL = 1100; // It accepts one write per second.

// Trakt can answer with lists that are up to an hour old. The receipts below cover that, but reloading the page
// or signing in again loses them, so the time of the last history write (and nothing else) is kept in the browser.
const LAST_COPY = 'watchferry.trakt.lastCopy';
const LISTS_SETTLE = 2 * 60 * 60 * 1000;

function lastCopy() {
  try {
    return Number(globalThis.localStorage?.getItem(LAST_COPY)) || 0;
  } catch {
    return 0; // Storage can be turned off.
  }
}

function rememberCopy() {
  try {
    globalThis.localStorage?.setItem(LAST_COPY, String(Date.now()));
  } catch {
    // Without storage there is no warning after a reload; the copy itself does not depend on it.
  }
}

const REFUSALS = {
  401: 'Your Trakt sign-in is no longer valid. Sign out of Trakt and sign in again.',
  420: 'Your Trakt account has reached its limit',
  423: 'Trakt has locked your account. Its support can help.',
  426: 'Trakt only allows this for VIP accounts',
};

export class TraktClient {
  /**
   * What happened to the things written in this session, by the `key` of their rows. Trakt's lists can lag
   * behind and it does not notice repeats, so this is what keeps a second copy from adding everything twice.
   * `unclear` holds views whose request failed without telling whether Trakt processed them.
   */
  #receipts = { sent: new Set(), unknown: new Set(), unclear: new Set(), unconfirmed: 0 };
  /** When history was last written before this sign-in, which the receipts know nothing about. */
  #earlierCopy = lastCopy();
  #nextWrite = 0;

  constructor(accessToken) {
    this.accessToken = accessToken;
    this.user = 'Trakt account';
  }

  static async startLink() {
    const link = await requestJson(`${AUTH}/device/code`, { method: 'POST', body: { client_id: CLIENT_ID } });
    if (!link?.device_code) throw new Error('Trakt did not return a code');
    return {
      deviceCode: link.device_code,
      code: link.user_code,
      url: `${link.verification_url}/${encodeURIComponent(link.user_code)}`,
      interval: Math.max(link.interval, 1) * 1000,
      expiresAt: Date.now() + link.expires_in * 1000,
    };
  }

  /** Resolves with a client once the user approves the code; null if cancelled. */
  static async waitForLink(link, signal) {
    let { interval } = link;
    while (Date.now() < link.expiresAt) {
      await sleep(interval);
      if (signal.aborted) return null;
      let token;
      try {
        token = await requestJson(`${AUTH}/device/token`, {
          method: 'POST',
          body: { code: link.deviceCode, client_id: CLIENT_ID },
          retries: 0,
        });
      } catch ({ status }) {
        if (status === 418) throw new Error('The request was declined on Trakt');
        if ([404, 409, 410].includes(status)) break;
        if (status === 429) interval += 1000;
        continue; // 400 means not approved yet; anything else may pass before the code expires.
      }
      if (signal.aborted) return null;
      if (!token?.access_token) throw new Error('Trakt did not return a session');
      const client = new TraktClient(token.access_token);
      const { data } = await client.#send('/users/settings');
      client.user = data?.user?.username ?? client.user;
      client.watchlistLimit = data?.limits?.watchlist?.item_count ?? null;
      return client;
    }
    throw new Error('The code expired. Start again to get a new one.');
  }

  async #send(path, options) {
    try {
      return await request(`${API}${path}`, {
        headers: { Authorization: `Bearer ${this.accessToken}`, 'trakt-api-version': '2', 'trakt-api-key': CLIENT_ID },
        timeout: 60000,
        cache: 'no-store', // Trakt lets browsers keep watched lists for a day.
        ...options,
      });
    } catch (error) {
      if (REFUSALS[error.status]) error.message = REFUSALS[error.status];
      throw error;
    }
  }

  /** Reads a whole list. Trakt can put fewer items on a page than asked, so only its page count says where the list ends. */
  async #all(path, extended) {
    const rows = [];
    for (let page = 1; ; page++) {
      const { data, headers } = await this.#send(`${path}?page=${page}&limit=250${extended ? `&extended=${extended}` : ''}`);
      const pages = headers.get('X-Pagination-Page-Count');
      if (!Array.isArray(data) || pages === null) throw new Error('Trakt sent an unexpected response');
      rows.push(...data);
      if (page >= Number(pages)) return rows;
    }
  }

  async pull() {
    const [watchlist, movies, shows, playback, stats] = await Promise.all([
      this.#all('/users/me/watchlist/movie,show/added'),
      this.#all('/sync/watched/movies'),
      this.#all('/sync/watched/shows', 'progress'),
      this.#all('/sync/playback', 'full'),
      this.#send('/users/me/stats').then(({ data }) => data, () => null), // Only used to notice missing history.
    ]);
    return { watchlist, movies, shows, playback, stats, watchlistLimit: this.watchlistLimit, receipts: this.#receipts, copiedEarlier: Date.now() - this.#earlierCopy < LISTS_SETTLE };
  }

  /** Each row is `{ key, type, ids, season, episode, watched_at }`. */
  addHistory(rows, onProgress) {
    return this.#add(HISTORY, historyBody, rows, onProgress);
  }

  /** Each row is `{ key, type, ids }`. */
  addToWatchlist(rows, onProgress) {
    return this.#add('/sync/watchlist', watchlistBody, rows, onProgress);
  }

  async #add(path, toBody, rows, onProgress = () => {}) {
    let done = 0;
    for (const batch of chunk(rows, BATCH)) {
      const { added, updated, existing, not_found: missing } = await this.#write(path, toBody(batch)).catch((error) => {
        // Without a clear refusal there is no telling whether Trakt still processed it.
        const refusedOutright = error.status >= 400 && error.status < 500;
        if (path === HISTORY && !refusedOutright) for (const row of batch) this.#receipts.unclear.add(row.key);
        throw error;
      });
      const refused = findRefused(batch, missing);
      for (const row of batch) this.#receipts[refused.has(row) ? 'unknown' : 'sent'].add(row.key);
      const confirmed = [added, updated, existing].reduce((sum, counts) => sum + (counts?.movies ?? 0) + (counts?.shows ?? 0) + (counts?.episodes ?? 0), 0);
      this.#receipts.unconfirmed += Math.max(0, batch.length - refused.size - confirmed);
      onProgress((done += batch.length), rows.length);
    }
  }

  async #write(path, body) {
    const repeatable = path !== HISTORY;
    await sleep(Math.max(0, this.#nextWrite - Date.now()));
    if (!repeatable) rememberCopy();
    try {
      const { data } = await this.#send(path, { method: 'POST', body, retries: 5, repeatable, timeout: 120000 });
      return data ?? {};
    } finally {
      this.#nextWrite = Date.now() + WRITE_INTERVAL;
    }
  }

  async logout() {
    await requestJson(`${AUTH}/revoke`, { method: 'POST', body: { token: this.accessToken, client_id: CLIENT_ID } });
  }
}

// ------------------------------------------------------------------ Request and response shapes

function historyBody(rows) {
  const movies = [];
  const shows = new Map();
  for (const { type, ids, season, episode, watched_at: watchedAt } of rows) {
    if (type === 'movie') {
      movies.push({ ids, watched_at: watchedAt });
      continue;
    }
    // A show without episodes would mark every one of them as watched.
    if (!Number.isInteger(season) || !Number.isInteger(episode)) throw new Error('A view of a show needs an episode');
    const key = JSON.stringify(ids);
    if (!shows.has(key)) shows.set(key, { ids, seasons: [] });
    const { seasons } = shows.get(key);
    let entry = seasons.find(({ number }) => number === season);
    if (!entry) seasons.push((entry = { number: season, episodes: [] }));
    entry.episodes.push({ number: episode, watched_at: watchedAt });
  }
  return { movies, shows: [...shows.values()] };
}

function watchlistBody(rows) {
  const idsOf = (type) => rows.filter((row) => row.type === type).map(({ ids }) => ({ ids }));
  return { movies: idsOf('movie'), shows: idsOf('series') };
}

/** The rows that Trakt answered it does not know, whether as a title, a season or an episode. */
function findRefused(rows, missing) {
  const refused = new Set();
  const named = (type, { ids }) =>
    rows.filter((row) => row.type === type && Object.entries(row.ids).some(([source, id]) => String(ids?.[source]) === String(id)));
  for (const movie of missing?.movies ?? []) named('movie', movie).forEach((row) => refused.add(row));
  for (const show of [missing?.shows, missing?.seasons, missing?.episodes].flatMap((list) => list ?? [])) {
    for (const row of named('series', show)) {
      const season = show.seasons?.find(({ number }) => number === row.season);
      const isNamed = season && (!season.episodes?.length || season.episodes.some(({ number }) => number === row.episode));
      if (!show.seasons?.length || isNamed) refused.add(row);
    }
  }
  return refused;
}
