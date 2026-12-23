import { chunk, requestJson, sleep } from './http.js';

export const OFFICIAL_SERVER = 'https://api.nuvio.tv';

/** Reads the public connection document that every Nuvio server publishes. */
export async function discoverServer(input = OFFICIAL_SERVER) {
  const text = input.trim() || OFFICIAL_SERVER;
  const base = (/^https?:\/\//i.test(text) ? text : `https://${text}`).replace(/\/+$/, '').replace(/\/\.well-known\/nuvio$/, '');
  const doc = await requestJson(`${base}/.well-known/nuvio`, { timeout: 15000 });
  if (doc?.service !== 'nuvio' || !doc.backend_url || !doc.publishable_key) {
    throw new Error('That address is not a Nuvio server');
  }
  if (doc.version !== 1) throw new Error('This Nuvio server uses a newer version that is not supported yet');
  const url = doc.backend_url.replace(/\/+$/, '');
  return {
    url,
    key: doc.publishable_key,
    linkUrl: url === OFFICIAL_SERVER ? 'https://nuvio.tv/link' : `${url}/link`,
  };
}

const headersFor = (server, token) => ({ apikey: server.key, Authorization: `Bearer ${token ?? server.key}` });

const publicRpc = (server, name, params) =>
  requestJson(`${server.url}/rest/v1/rpc/${name}`, { method: 'POST', headers: headersFor(server), body: params });

export class NuvioClient {
  constructor(server, session) {
    this.server = server;
    this.clientId = `stremio-to-nuvio-${crypto.randomUUID()}`;
    this.#adopt(session);
  }

  #adopt(session) {
    if (!session?.access_token) throw new Error('Nuvio did not return a session');
    this.accessToken = session.access_token;
    this.refreshToken = session.refresh_token;
    this.email = session.user?.email ?? this.email ?? 'Nuvio account';
  }

  static async login(server, email, password) {
    const session = await requestJson(`${server.url}/auth/v1/token?grant_type=password`, {
      method: 'POST',
      headers: headersFor(server),
      body: { email, password },
    });
    return new NuvioClient(server, session);
  }

  static async startLink(server) {
    const nonce = crypto.randomUUID();
    const rows = await publicRpc(server, 'start_device_login_session', {
      p_device_nonce: nonce,
      p_redirect_base_url: server.linkUrl,
      p_device_name: 'Stremio to Nuvio (web)',
      p_device_type: 'mobile',
    });
    const row = rows?.[0];
    if (!row?.device_code) throw new Error('Nuvio did not return a link code');
    return {
      nonce,
      deviceCode: row.device_code,
      code: row.user_code,
      url: row.verification_uri_complete,
      interval: Math.min(Math.max(row.poll_interval_seconds ?? 3, 2), 10) * 1000,
    };
  }

  /** Resolves with a client once the user approves the code; null if cancelled. */
  static async waitForLink(server, link, signal) {
    for (;;) {
      await sleep(link.interval);
      if (signal.aborted) return null;
      const rows = await publicRpc(server, 'poll_tv_login_session', { p_code: link.deviceCode, p_device_nonce: link.nonce });
      if (signal.aborted) return null;
      const status = rows?.[0]?.status?.toLowerCase();
      if (status === 'approved') {
        const session = await requestJson(`${server.url}/functions/v1/tv-logins-exchange`, {
          method: 'POST',
          headers: headersFor(server),
          body: { code: link.deviceCode, device_nonce: link.nonce },
          retries: 0,
        });
        return new NuvioClient(server, session);
      }
      if (status !== 'pending') throw new Error('The code expired. Start again to get a new one.');
    }
  }

  async #request(path, options = {}) {
    const send = () =>
      requestJson(`${this.server.url}${path}`, { timeout: 60000, ...options, headers: headersFor(this.server, this.accessToken) });
    try {
      return await send();
    } catch (error) {
      if (error.status !== 401 || !this.refreshToken) throw error;
    }
    // Concurrent requests share one refresh: a refresh token can only be spent once.
    this.refreshing ??= requestJson(`${this.server.url}/auth/v1/token?grant_type=refresh_token`, {
      method: 'POST',
      headers: headersFor(this.server),
      body: { refresh_token: this.refreshToken },
      retries: 0,
    })
      .then((session) => this.#adopt(session))
      .finally(() => {
        this.refreshing = null;
      });
    await this.refreshing;
    return send();
  }

  #rpc(name, params = {}) {
    return this.#request(`/rest/v1/rpc/${name}`, { method: 'POST', body: params });
  }

  async #rows(name, params) {
    const rows = await this.#rpc(name, params);
    if (!Array.isArray(rows)) throw new Error('Nuvio sent an unexpected response');
    return rows;
  }

  async profiles() {
    const rows = await this.#rows('sync_pull_profiles');
    if (!rows.length) return [{ index: 1, name: 'Main profile', sharesAddons: false }];
    return rows
      .map((row) => ({
        index: row.profile_index,
        name: row.name || `Profile ${row.profile_index}`,
        sharesAddons: row.profile_index !== 1 && Boolean(row.uses_primary_addons),
      }))
      .sort((a, b) => a.index - b.index);
  }

  async pull(profile) {
    const [library, watched, progress, addons] = await Promise.all([
      this.#pullLibrary(profile.index),
      this.#pullWatched(profile.index),
      this.#rows('sync_pull_watch_progress', { p_profile_id: profile.index }),
      this.pullAddons(profile),
    ]);
    return { library, watched, progress, addons, sharesAddons: profile.sharesAddons };
  }

  async #pullLibrary(profileId, size = 500) {
    const all = [];
    for (;;) {
      const page = await this.#rows('sync_pull_library', { p_profile_id: profileId, p_limit: size, p_offset: all.length });
      all.push(...page);
      if (page.length < size) return all;
    }
  }

  async #pullWatched(profileId, size = 900) {
    const all = [];
    for (let number = 1; ; number++) {
      const page = await this.#rows('sync_pull_watched_items', { p_profile_id: profileId, p_page: number, p_page_size: size });
      all.push(...page);
      if (page.length < size) return all;
    }
  }

  async pullAddons(profile) {
    const owner = profile.sharesAddons ? 1 : profile.index;
    const rows = await this.#request(
      `/rest/v1/addons?select=url,name,enabled,sort_order&profile_id=eq.${owner}&order=sort_order.asc`,
    );
    // Never guess here: the list is written back whole, so a wrong read could erase addons.
    if (!Array.isArray(rows)) throw new Error('Nuvio sent an unexpected addon list');
    return rows;
  }

  async #push(name, field, profile, items, size, onProgress) {
    let done = 0;
    for (const batch of chunk(items, size)) {
      await this.#rpc(name, { p_profile_id: profile.index, [field]: batch, p_origin_client_id: this.clientId });
      onProgress?.((done += batch.length), items.length);
    }
  }

  pushLibrary(profile, items, onProgress) {
    return this.#push('sync_push_library_items', 'p_items', profile, items, 500, onProgress);
  }

  pushWatched(profile, items, onProgress) {
    return this.#push('sync_push_watched_items', 'p_items', profile, items, 500, onProgress);
  }

  pushProgress(profile, items, onProgress) {
    return this.#push('sync_push_watch_progress', 'p_entries', profile, items, 200, onProgress);
  }

  /** Replaces the profile's whole addon list. */
  async pushAddons(profile, addons) {
    await this.#rpc('sync_push_addons', { p_profile_id: profile.index, p_addons: addons, p_origin_client_id: this.clientId });
  }

  async logout() {
    await this.#request('/auth/v1/logout?scope=local', { method: 'POST' });
  }
}
