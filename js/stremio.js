import { chunk, requestJson, sleep } from './http.js';
import { SignInExpired } from './session.js';

const API = 'https://api.strem.io/api';
const LINK = 'https://link.stremio.com/api/v2';
const NO_SESSION = 1;

async function call(path, body) {
  const data = await requestJson(`${API}/${path}`, { method: 'POST', body, timeout: 60000 });
  if (data?.error?.code === NO_SESSION) throw new SignInExpired('Stremio');
  if (data?.error) throw new Error(`Stremio: ${data.error.message ?? 'request failed'}`);
  if (data?.result === undefined || data.result === null) throw new Error('Stremio sent an unexpected response');
  return data.result;
}

export class StremioClient {
  /** `ownsSession` is false for linked logins, whose key may be shared with the user's browser session. */
  constructor(authKey, user, ownsSession) {
    this.authKey = authKey;
    this.user = user;
    this.ownsSession = ownsSession;
  }

  static restore({ authKey, user, ownsSession }) {
    return new StremioClient(authKey, user, ownsSession);
  }

  /** What `restore` needs to continue this sign-in. */
  get session() {
    return { authKey: this.authKey, user: this.user, ownsSession: this.ownsSession };
  }

  /** Throws `SignInExpired` if Stremio no longer accepts this sign-in. */
  async verify() {
    await call('getUser', { type: 'GetUser', authKey: this.authKey });
  }

  static async login(email, password) {
    const result = await call('login', { type: 'Login', email, password, facebook: false });
    return new StremioClient(result.authKey, result.user?.email ?? email, true);
  }

  static async startLink() {
    const { result, error } = await requestJson(`${LINK}/create?type=Create`);
    if (!result?.code) throw new Error(error?.message ?? 'Stremio did not return a link code');
    return { code: result.code, url: result.link };
  }

  /** Resolves with a client once the user approves the code; null if cancelled. */
  static async waitForLink(code, signal) {
    const deadline = Date.now() + 5 * 60000;
    while (Date.now() < deadline) {
      await sleep(3000);
      if (signal.aborted) return null;
      const data = await requestJson(`${LINK}/read?type=Read&code=${encodeURIComponent(code)}`);
      if (signal.aborted) return null;
      const authKey = data?.result?.authKey;
      if (authKey) {
        const user = await call('getUser', { type: 'GetUser', authKey });
        return new StremioClient(authKey, user.email ?? 'Stremio account', false);
      }
    }
    throw new Error('The code expired. Start again to get a new one.');
  }

  async pull() {
    const [items, collection] = await Promise.all([
      call('datastoreGet', { authKey: this.authKey, collection: 'libraryItem', ids: [], all: true }),
      this.pullAddons(),
    ]);
    if (!Array.isArray(items)) throw new Error('Stremio sent an unexpected library');
    return { items, addons: collection };
  }

  async pullAddons() {
    const { addons } = await call('addonCollectionGet', { type: 'AddonCollectionGet', authKey: this.authKey, update: true });
    // Never guess here: the collection is written back whole, so a wrong read could erase addons.
    if (!Array.isArray(addons)) throw new Error('Stremio sent an unexpected addon list');
    return addons;
  }

  async pushItems(changes, onProgress = () => {}) {
    let done = 0;
    for (const batch of chunk(changes, 100)) {
      await call('datastorePut', { authKey: this.authKey, collection: 'libraryItem', changes: batch });
      onProgress((done += batch.length), changes.length);
    }
  }

  async pushAddons(addons) {
    await call('addonCollectionSet', { type: 'AddonCollectionSet', authKey: this.authKey, addons });
  }

  async logout() {
    if (this.ownsSession) await call('logout', { type: 'Logout', authKey: this.authKey });
  }
}
