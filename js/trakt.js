import { chunk, request, requestJson, sleep } from './http.js';
import { Tokens } from './session.js';

const API = 'https://api.trakt.tv';
const AUTH = 'https://auth.trakt.tv/oauth';
// Public by design: it is visible in every sign-in, and signing in with a code needs no client secret.
const CLIENT_ID = 'uwrZKJhkyfXsg9vrBMN1Pe4raWkJdC3x7nVGxK-1NhQ';

// Trakt documents no maximum. Small batches keep an interrupted one easy to check.
const BATCH = 250;
const HISTORY = '/sync/history';
const WRITE_INTERVAL = 1100; // It accepts one write per second.

// Trakt can answer with lists that are up to an hour old. The receipts below cover that, but reloading the page or
// signing in again loses them, and other tabs never have them, so the time of the last history write is kept in the browser.
const LAST_COPY = 'watchferry.trakt.lastCopy';
const LISTS_SETTLE = 2 * 60 * 60 * 1000;

function lastCopy() {
  try {
    return Number(globalThis.localStorage?.getItem(LAST_COPY)) || 0;
  } catch {
    return 0; // Storage can be turned off.
  }
}

function rememberCopy(time) {
  try {
    globalThis.localStorage?.setItem(LAST_COPY, String(time));
  } catch {
    // Without storage there is no warning after a reload; the copy itself does not depend on it.
  }
}

const REFUSALS = {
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
  /** When history was last written by anything else: before this page loaded, or in another tab. The receipts do not cover it. */
  #otherCopy = lastCopy();
  #ownCopy = 0;
  #nextWrite = 0;

  constructor(accessToken, refreshToken = null, user = 'Trakt account') {
    this.user = user;
    this.tokens = new Tokens('Trakt', { accessToken, refreshToken }, async (token) =>
      tokensFrom(
        await requestJson(`${AUTH}/token`, {
          method: 'POST',
          body: { grant_type: 'refresh_token', refresh_token: token, client_id: CLIENT_ID },
          retries: 0,
        }),
      ),
    );
  }

  static restore({ accessToken, refreshToken, user }) {
    return new TraktClient(accessToken, refreshToken, user);
  }

  /** What `restore` needs to continue this sign-in. */
  get session() {
    return { user: this.user, ...this.tokens.current };
  }

  /** Reads the account's name and limits. Throws `SignInExpired` if Trakt no longer accepts this sign-in. */
  async verify() {
    const { data } = await this.#send('/users/settings');
    this.user = data?.user?.username ?? this.user;
    this.watchlistLimit = data?.limits?.watchlist?.item_count ?? null;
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
      const { accessToken, refreshToken } = tokensFrom(token);
      const client = new TraktClient(accessToken, refreshToken);
      await client.verify();
      return client;
    }
    throw new Error('The code expired. Start again to get a new one.');
  }

  async #send(path, options) {
    try {
      // Repeating a request after a 401 is safe even for history: Trakt refused it without carrying it out.
      return await this.tokens.use((token) =>
        request(`${API}${path}`, {
          headers: { Authorization: `Bearer ${token}`, 'trakt-api-version': '2', 'trakt-api-key': CLIENT_ID },
          timeout: 60000,
          cache: 'no-store', // Trakt lets browsers keep watched lists for a day.
          ...options,
        }),
      );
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

  /** Notices a copy made by another tab since this one last looked. */
  #noticeOtherCopy() {
    const last = lastCopy();
    if (last !== this.#ownCopy) this.#otherCopy = last;
  }

  async pull() {
    const [watchlist, movies, shows, playback, stats] = await Promise.all([
      this.#all('/users/me/watchlist/movie,show/added'),
      this.#all('/sync/watched/movies'),
      this.#all('/sync/watched/shows', 'progress'),
      this.#all('/sync/playback', 'full'),
      this.#send('/users/me/stats').then(({ data }) => data, () => null), // Only used to notice missing history.
    ]);
    this.#noticeOtherCopy();
    return { watchlist, movies, shows, playback, stats, watchlistLimit: this.watchlistLimit, receipts: this.#receipts, copiedEarlier: Date.now() - this.#otherCopy < LISTS_SETTLE };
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
    if (!repeatable) {
      this.#noticeOtherCopy();
      rememberCopy((this.#ownCopy = Date.now()));
    }
    try {
      const { data } = await this.#send(path, { method: 'POST', body, retries: 5, repeatable, timeout: 120000 });
      return data ?? {};
    } finally {
      this.#nextWrite = Date.now() + WRITE_INTERVAL;
    }
  }

  async logout() {
    await requestJson(`${AUTH}/revoke`, { method: 'POST', body: { token: this.tokens.current.accessToken, client_id: CLIENT_ID } });
  }
}

// ------------------------------------------------------------------ Request and response shapes

function tokensFrom(answer) {
  if (!answer?.access_token) throw new Error('Trakt did not return a session');
  return { accessToken: answer.access_token, refreshToken: answer.refresh_token ?? null };
}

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
