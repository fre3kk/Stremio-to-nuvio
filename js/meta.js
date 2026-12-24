import { requestJson } from './http.js';
import { isLocalAddon, normalizeAddonUrl } from './addon-url.js';

const CINEMETA = {
  transportUrl: 'https://v3-cinemeta.strem.io/manifest.json',
  manifest: { types: ['movie', 'series'], idPrefixes: ['tt'], resources: ['meta'] },
};

function servesMeta(manifest, type, id) {
  return (manifest?.resources ?? []).some((resource) => {
    const name = typeof resource === 'string' ? resource : resource?.name;
    if (name !== 'meta') return false;
    const types = resource.types ?? manifest.types ?? [];
    const prefixes = resource.idPrefixes ?? manifest.idPrefixes;
    return types.includes(type) && (!prefixes?.length || prefixes.some((prefix) => id.startsWith(prefix)));
  });
}

/** Looks up titles and episode lists through Cinemeta and the user's own metadata addons. */
export class MetaResolver {
  constructor(addons = []) {
    const own = addons
      .map((addon) => ({ manifest: addon.manifest, transportUrl: normalizeAddonUrl(addon.transportUrl) }))
      .filter((addon) => !isLocalAddon(addon.transportUrl) && addon.transportUrl !== CINEMETA.transportUrl);
    this.addons = [CINEMETA, ...own];
    this.cache = new Map();
  }

  #fetch(addon, type, id) {
    const [base, query] = addon.transportUrl.split('?');
    const root = base.replace(/\/manifest\.json$/, '');
    return this.#cached(`${root}/meta/${encodeURIComponent(type)}/${encodeURIComponent(id)}.json${query ? `?${query}` : ''}`, 'meta');
  }

  #cached(url, field) {
    if (!this.cache.has(url)) {
      const lookup = requestJson(url, { timeout: 15000, retries: 1 }).then(
        (data) => data?.[field] ?? null,
        () => null,
      );
      this.cache.set(url, lookup);
    }
    return this.cache.get(url);
  }

  /** Titles that Cinemeta finds under a name in any language, best first, or null if it did not answer. */
  search(type, name) {
    const root = CINEMETA.transportUrl.replace(/\/manifest\.json$/, '');
    return this.#cached(`${root}/catalog/${type}/top/search=${encodeURIComponent(name)}.json`, 'metas');
  }

  /** First metadata that satisfies `accept`, or null. */
  async resolve(type, id, accept = () => true) {
    for (const addon of this.addons) {
      if (!servesMeta(addon.manifest, type, id)) continue;
      const meta = await this.#fetch(addon, type, id);
      if (meta && accept(meta)) return meta;
    }
    return null;
  }
}
