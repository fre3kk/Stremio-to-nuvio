import { request, requestJson, sleep } from './http.js';

const API = 'https://api.trakt.tv';
const AUTH = 'https://auth.trakt.tv/oauth';
// Public by design: it is visible in every sign-in, and signing in with a code needs no client secret.
const CLIENT_ID = 'uwrZKJhkyfXsg9vrBMN1Pe4raWkJdC3x7nVGxK-1NhQ';

const ms = (date) => Date.parse(date ?? '') || 0;

export class TraktClient {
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
      const settings = await client.#get('/users/settings');
      client.user = settings.data?.user?.username ?? client.user;
      return client;
    }
    throw new Error('The code expired. Start again to get a new one.');
  }

  async #get(path) {
    try {
      return await request(`${API}${path}`, {
        headers: { Authorization: `Bearer ${this.accessToken}`, 'trakt-api-version': '2', 'trakt-api-key': CLIENT_ID },
        timeout: 60000,
      });
    } catch (error) {
      if (error.status === 401) throw new Error('Your Trakt sign-in is no longer valid. Sign out of Trakt and sign in again.');
      throw error;
    }
  }

  /** Reads a whole list. Trakt can put fewer items on a page than asked, so only its page count says where the list ends. */
  async #all(path, extended) {
    const rows = [];
    for (let page = 1; ; page++) {
      const { data, headers } = await this.#get(`${path}?page=${page}&limit=250${extended ? `&extended=${extended}` : ''}`);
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
      this.#get('/users/me/stats').then(({ data }) => data, () => null), // Only used to notice missing history.
    ]);
    return { watchlist, movies, shows, playback, stats };
  }

  async logout() {
    await requestJson(`${AUTH}/revoke`, { method: 'POST', body: { token: this.accessToken, client_id: CLIENT_ID } });
  }
}

/** Identifies a title across services. TMDB numbers movies and shows separately, so the type is part of it. */
export const titleKey = (type, id) => `${/^(movie|film)$/i.test(type) ? 'movie' : 'series'}|${id}`;

/**
 * Turns a Trakt account into the rows Nuvio uses, so both can be copied the same way.
 *
 * `known` holds the `titleKey` of every title on the account to copy to. Trakt knows several ids per title:
 * one that is already in use there wins, so that a title is not added twice under different ids.
 */
export function traktRows({ watchlist, movies, shows, playback, stats }, known = new Set(), { imdbOnly = false } = {}) {
  const library = [];
  const skipped = [];
  const skip = (category, name, reason) => skipped.push({ category, name, reason });
  // Two Trakt entries can share an id. Keyed by title and episode, the most recent one stays.
  const watched = new Map();
  const resumePoints = new Map();
  const keepLatest = (map, row, time) => {
    const key = `${row.content_id}|${row.season}|${row.episode}`;
    if (!(map.get(key)?.time > time)) map.set(key, { time, row });
  };

  /** The id to file a title under, or null after reporting that there is none. */
  const idFor = (category, type, { title, ids }) => {
    const tmdb = ids?.tmdb && `tmdb:${ids.tmdb}`;
    const used = [ids?.imdb, tmdb, ids?.tvdb && `tvdb:${ids.tvdb}`].find((id) => id && known.has(titleKey(type, id)));
    const id = used ?? (ids?.imdb || (!imdbOnly && tmdb) || null);
    if (!id) skip(category, title, `Trakt has no ${imdbOnly ? 'IMDb' : 'IMDb or TMDB'} ID for it`);
    return id;
  };

  for (const { type: listed, listed_at: listedAt, movie, show } of watchlist) {
    if (listed !== 'movie' && listed !== 'show') continue; // Single seasons and episodes can be listed too.
    const media = movie ?? show;
    const type = movie ? 'movie' : 'series';
    const id = idFor('library', type, media);
    if (!id) continue;
    library.push({ content_id: id, content_type: type, name: media.title, release_info: media.year ? String(media.year) : null, added_at: ms(listedAt) });
  }

  for (const { movie, last_watched_at: time } of movies) {
    const id = idFor('watched', 'movie', movie);
    if (id) keepLatest(watched, { content_id: id, content_type: 'movie', title: movie.title, season: null, episode: null, watched_at: ms(time) }, ms(time));
  }

  let episodeCount = 0;
  for (const { show, seasons = [], last_watched_at: latest } of shows) {
    const episodes = seasons.flatMap((season) => season.episodes.map((episode) => ({ ...episode, season: season.number })));
    episodeCount += episodes.length;
    const id = episodes.length ? idFor('watched', 'series', show) : null;
    if (!id) continue;
    for (const { season, number, last_watched_at: date } of episodes) {
      const time = ms(date) || ms(latest);
      keepLatest(watched, { content_id: id, content_type: 'series', title: show.title, season, episode: number, watched_at: time }, time);
    }
  }

  // Trakt shortens some lists without saying so, for example for visitors who are not signed in.
  const missing = (count, read, noun) =>
    count > read && skip('watched', 'Trakt history', `Trakt counts ${count.toLocaleString()} watched ${noun} but only sent ${read.toLocaleString()}`);
  missing(stats?.movies?.watched, movies.length, 'movies');
  missing(stats?.episodes?.watched, episodeCount, 'episodes');

  for (const { movie, show, episode, progress, paused_at: pausedAt } of playback) {
    const media = movie ?? show;
    const type = movie ? 'movie' : 'series';
    const id = media && idFor('progress', type, media);
    if (!id) continue;
    // Trakt stores a percentage. Both other services need a position, which takes the length.
    const minutes = (movie ?? episode)?.runtime;
    if (!minutes) {
      skip('progress', media.title, 'Trakt does not know how long it is');
      continue;
    }
    // Only IMDb ids have a standard way to name an episode's video.
    if (!movie && !id.startsWith('tt')) {
      skip('progress', media.title, 'the episode being watched could not be identified');
      continue;
    }
    const duration = minutes * 60000;
    const row = {
      content_id: id,
      content_type: type,
      title: media.title,
      video_id: movie ? id : `${id}:${episode.season}:${episode.number}`,
      season: movie ? null : episode.season,
      episode: movie ? null : episode.number,
      position: Math.round((duration * progress) / 100),
      duration,
      last_watched: ms(pausedAt),
    };
    keepLatest(resumePoints, row, row.last_watched);
  }

  const rowsOf = (map) => [...map.values()].map(({ row }) => row);
  return { library, watched: rowsOf(watched), progress: rowsOf(resumePoints), addons: [], skipped };
}
