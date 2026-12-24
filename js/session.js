// Keeps sign-ins across a page refresh, and renews the ones that expire.
//
// A saved sign-in holds the service's access keys, never a password. It lives in the tab (sessionStorage) and is gone
// when the tab closes, unless the user asks to stay signed in on the device (localStorage).

export class SignInExpired extends Error {
  constructor(name) {
    super(`Your ${name} sign-in has expired. Sign out and sign in again.`);
    this.name = 'SignInExpired';
  }
}

const TAB = 'sessionStorage';
const DEVICE = 'localStorage';
const CHOICES = 'watchferry.choices';
const keyOf = (service) => `watchferry.session.${service}`;

// Storage can be turned off or full. Everything then still works until the page is refreshed.
function read(area, key) {
  try {
    return JSON.parse(globalThis[area].getItem(key));
  } catch {
    return null;
  }
}

function write(area, key, value) {
  try {
    globalThis[area].setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

function remove(area, key) {
  try {
    globalThis[area].removeItem(key);
  } catch {
    // Nothing was stored either.
  }
}

/** What was picked on the page. A tab keeps its own; a new tab starts from the latest. */
export const loadChoices = () => read(TAB, CHOICES) ?? read(DEVICE, CHOICES) ?? {};

export function saveChoices(choices) {
  write(TAB, CHOICES, choices);
  write(DEVICE, CHOICES, choices);
}

export class SavedSession {
  #area;
  #key;

  /** `id` tells sign-ins apart, so that a tab never picks up the keys of another account. */
  constructor(service, area, { id, data }) {
    this.#area = area;
    this.#key = keyOf(service);
    this.id = id;
    this.data = data;
  }

  /** Saves a new sign-in for this tab. */
  static start(service, data) {
    const saved = new SavedSession(service, TAB, { id: crypto.randomUUID(), data });
    write(TAB, keyOf(service), { id: saved.id, data });
    return saved;
  }

  static load(service) {
    for (const area of [TAB, DEVICE]) {
      const record = read(area, keyOf(service));
      if (!record?.id || !record.data) continue;
      const saved = new SavedSession(service, area, record);
      saved.data = saved.#stored() ?? saved.data; // The device can have newer tokens.
      return saved;
    }
    return null;
  }

  /**
   * Duplicating a tab copies its sign-ins, also ones that another copy keeps on the device later. The record on the
   * device then counts for all of them, or signing out here would leave it behind.
   */
  #followDevice() {
    if (this.#area !== TAB || read(DEVICE, this.#key)?.id !== this.id) return;
    remove(TAB, this.#key);
    this.#area = DEVICE;
  }

  #stored() {
    this.#followDevice();
    const record = read(this.#area, this.#key);
    return record?.id === this.id ? record.data : null;
  }

  /** Whether it stays on the device after the tab closes. */
  get kept() {
    this.#followDevice();
    return this.#area === DEVICE;
  }

  /** Moves the sign-in. Other tabs that use it from the device are signed out when it leaves there. */
  keep(kept) {
    const area = kept ? DEVICE : TAB;
    const data = this.#stored() ?? this.data;
    const old = this.#area;
    if (area === old) return;
    const moved = write(area, this.#key, { id: this.id, data });
    if (kept && !moved) return; // Better to have it in the tab than nowhere.
    if (read(old, this.#key)?.id === this.id) remove(old, this.#key);
    this.#area = area;
  }

  /** Whether another tab signed out, or signed in to something else. */
  get withdrawn() {
    return this.kept && !this.#stored();
  }

  forget() {
    if (this.#stored()) remove(this.#area, this.#key);
  }

  /**
   * Renews tokens with `exchange`, one tab at a time. A refresh token can only be spent once, and spending it again
   * can end the whole sign-in, so a tab first looks whether another one already did.
   */
  renew = (spent, exchange) => {
    const work = async () => {
      const stored = this.#stored();
      if (stored && stored.refreshToken !== spent) return { accessToken: stored.accessToken, refreshToken: stored.refreshToken };
      const tokens = await exchange();
      this.data = { ...this.data, ...tokens };
      // Signed out in the meantime? Then it must not come back.
      if (this.#stored()) write(this.#area, this.#key, { id: this.id, data: this.data });
      return tokens;
    };
    const locks = globalThis.navigator?.locks; // Missing on plain HTTP.
    return locks ? locks.request(`watchferry.renew.${this.id}`, work) : work();
  };
}

/** The tokens of a sign-in that expires, as `{ accessToken, refreshToken }`. */
export class Tokens {
  #name;
  #exchange;
  #renewing = null;

  /** `exchange(refreshToken)` resolves with new tokens. */
  constructor(name, current, exchange) {
    this.#name = name;
    this.current = current;
    this.#exchange = exchange;
    /** Replaced by `SavedSession.renew` once the sign-in is saved. */
    this.renew = (spent, renewal) => renewal();
  }

  /** Runs `send(accessToken)`, and once more with new tokens if the service refuses the old ones. */
  async use(send) {
    const used = this.current;
    try {
      return await send(used.accessToken);
    } catch (error) {
      if (error.status !== 401) throw error;
      if (!used.refreshToken) throw new SignInExpired(this.#name);
    }
    // Concurrent requests share one renewal, and late ones use its result.
    if (this.current === used) {
      this.#renewing ??= this.#renew(used.refreshToken).finally(() => {
        this.#renewing = null;
      });
      await this.#renewing;
    }
    return send(this.current.accessToken);
  }

  async #renew(spent) {
    try {
      this.current = await this.renew(spent, () => this.#exchange(spent));
    } catch (error) {
      throw [400, 401, 403].includes(error.status) ? new SignInExpired(this.#name) : error;
    }
  }
}
