import { StremioClient } from './stremio.js';
import { discoverServer, NuvioClient, OFFICIAL_SERVER } from './nuvio.js';
import { TraktClient } from './trakt.js';
import { PlexClient } from './plex.js';
import { MetaResolver } from './meta.js';
import { Approval, CATEGORIES, countOf, describeChange, typeLabel } from './changes.js';
import { applyToNuvio, applyToStremio, applyToTrakt, fetchManifest, planCopy } from './migrate.js';
import { mapLimit } from './http.js';
import { loadChoices, SavedSession, saveChoices, SignInExpired } from './session.js';

/**
 * `startLink` returns the code to approve, with a `wait(signal)` that resolves once that happened.
 * A service without `login` signs in with a code only, and one without `apply` can only be copied from.
 * `options` lists what can be picked once signed in, such as profiles; `optionLabel` names it.
 */
const SERVICES = {
  stremio: {
    name: 'Stremio',
    restore: StremioClient.restore,
    login: (email, password) => StremioClient.login(email, password),
    async startLink() {
      const link = await StremioClient.startLink();
      return { ...link, wait: (signal) => StremioClient.waitForLink(link.code, signal) };
    },
    pull: (account) => account.pull(),
    apply: (plan, account, before, report) => applyToStremio(plan, account, before.items, report),
  },
  nuvio: {
    name: 'Nuvio',
    restore: NuvioClient.restore,
    login: async (email, password, server) => NuvioClient.login(await discoverServer(server), email, password),
    async startLink(address) {
      const server = await discoverServer(address);
      const link = await NuvioClient.startLink(server);
      return { ...link, wait: (signal) => NuvioClient.waitForLink(server, link, signal) };
    },
    pull: (account) => account.pull(state.profile),
    apply: (plan, account, before, report) => applyToNuvio(plan, account, state.profile, report),
  },
  trakt: {
    name: 'Trakt',
    restore: TraktClient.restore,
    note: 'Trakt support is in testing, so for now only people invited to the test can sign in.',
    async startLink() {
      const link = await TraktClient.startLink();
      return { ...link, wait: (signal) => TraktClient.waitForLink(link, signal) };
    },
    pull: (account) => account.pull(),
    apply: (plan, account, before, report) => applyToTrakt(plan, account, report),
  },
  plex: {
    name: 'Plex',
    restore: PlexClient.restore,
    note: 'Plex can only be copied from: it would date everything you add as watched today. Your browser may ask to reach devices on your local network. Allow it if your Plex server is at home.',
    async startLink() {
      const link = await PlexClient.startLink();
      return { ...link, wait: (signal) => PlexClient.waitForLink(link, signal) };
    },
    pull: (account) => account.pull(state.server?.id ? state.server : null),
  },
};

const LABELS = {
  library: ['Library', 'Saved movies and shows'],
  watched: ['Watched history', 'Movies and individual episodes'],
  progress: ['Continue watching', 'Where you stopped in each title'],
  addons: ['Addons', 'Including the configuration in their address'],
};

// Sign-ins and choices are also saved in the browser (see session.js), and so is the time of the last copy to Trakt (see trakt.js).
const state = {
  from: 'stremio',
  to: 'nuvio',
  twoWay: false,
  accounts: Object.fromEntries(Object.keys(SERVICES).map((service) => [service, newAccount()])),
  profiles: [],
  profile: null,
  servers: [], // Plex servers, and last the choice to use none
  server: null,
  job: null, // { label, done, total, writing }
  review: null, // { resolver, plans: { [target]: plan }, approvals: { [target]: Approval }, detailed }
  backup: true,
  result: null, // { plans, left: { [target]: number }, changed }
  error: null,
};

function newAccount() {
  return { client: null, saved: null, busy: false, link: null, error: null };
}

const nameOf = (service) => SERVICES[service].name;
const targets = () => (state.twoWay ? [state.from, state.to] : [state.to]);
const sourceFor = (target) => (target === state.to ? state.from : state.to);
const targetNames = () => targets().map(nameOf).join(' and ');
const canWrite = (service) => Boolean(SERVICES[service].apply);
/** Trakt and Plex have no addons and Trakt takes no resume points, so there is nothing to say about them. */
const shownCategories = (target) =>
  CATEGORIES.filter((category) => {
    if (category === 'addons') return ![state.from, state.to].some((service) => ['trakt', 'plex'].includes(service));
    return category !== 'progress' || target !== 'trakt';
  });
const client = (service) => state.accounts[service].client;
const number = (value) => value.toLocaleString();
const messageOf = (error) => error?.message || 'Something went wrong';

// ------------------------------------------------------------------ DOM helpers

function h(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(props)) {
    if (name.startsWith('on')) node.addEventListener(name.slice(2), value);
    else if (name in node && name !== 'list') node[name] = value;
    else node.setAttribute(name, value);
  }
  node.append(...children.flat(Infinity).filter((child) => child !== null && child !== undefined && child !== false));
  return node;
}

const button = (label, onclick, props = {}) => h('button', { type: 'button', onclick, ...props }, label);
const errorBox = (text) => text && h('p', { className: 'error', role: 'alert' }, text);
const field = (label, props) => h('label', { className: 'field' }, label, h('input', props));

function announce(text) {
  document.getElementById('status').textContent = text;
}

// ------------------------------------------------------------------ Direction

function renderDirection() {
  const side = (key, legend) =>
    h('fieldset', { className: 'side' },
      h('legend', {}, legend),
      Object.entries(SERVICES).filter(([service]) => key === 'from' || canWrite(service)).map(([service, { name }]) =>
        h('label', {},
          h('input', { id: `${key}-${service}`, type: 'radio', name: key, checked: state[key] === service, onchange: () => setSide(key, service) }),
          h('span', {}, name),
        )),
    );
  document.getElementById('direction').replaceChildren(
    h('fieldset', { className: 'direction', disabled: Boolean(state.job) },
      side('from', 'Copy from'),
      side('to', 'Copy to'),
      h('label', { className: 'check' },
        h('input', { id: 'two-way', type: 'checkbox', checked: state.twoWay, disabled: !canWrite(state.from), onchange: (event) => setTwoWay(event.target.checked) }),
        h('span', {}, 'Copy both ways', !canWrite(state.from) && h('span', { className: 'hint' }, `${nameOf(state.from)} can only be copied from`)),
      ),
    ),
  );
}

/** Picking the service that is on the other side swaps the two, unless the old one can only be copied from. */
function setSide(side, service) {
  const other = side === 'from' ? 'to' : 'from';
  if (state[other] === service) {
    const swaps = other === 'from' || canWrite(state[side]);
    state[other] = swaps ? state[side] : Object.keys(SERVICES).find((name) => name !== service && canWrite(name));
  }
  state[side] = service;
  if (!canWrite(state.from)) state.twoWay = false;
  directionChanged(`${side}-${service}`);
}

function setTwoWay(twoWay) {
  state.twoWay = twoWay;
  directionChanged('two-way');
}

function directionChanged(focusId) {
  rememberChoices();
  renderDirection();
  document.getElementById(focusId).focus();
  resetReview();
  renderAccounts();
}

function rememberChoices() {
  const { from, to, twoWay, profile, server } = state;
  // A profile number only means something for the sign-in it was picked in. While Nuvio reconnects, the saved one stands.
  const picked = profile ? { signIn: state.accounts.nuvio.saved.id, index: profile.index } : loadChoices().profile;
  const pickedServer = server ? { signIn: state.accounts.plex.saved.id, id: server.id } : loadChoices().server;
  saveChoices({ from, to, twoWay, profile: picked, server: pickedServer });
}

function restoreChoices() {
  const { from, to, twoWay } = loadChoices();
  if (!Object.hasOwn(SERVICES, from) || !Object.hasOwn(SERVICES, to) || from === to || !canWrite(to)) return;
  Object.assign(state, { from, to, twoWay: twoWay === true && canWrite(from) });
}

// ------------------------------------------------------------------ Accounts

function renderAccounts() {
  const root = document.getElementById('accounts');
  // Either card can change while the other is being filled in, so carry typed text and focus across.
  const inputKey = (input) => `${input.closest('.account').classList[1]}.${input.name}`;
  const typed = new Map([...root.querySelectorAll('input')].map((input) => [inputKey(input), input.value]));
  const focused = document.activeElement?.matches('#accounts input') ? inputKey(document.activeElement) : null;
  root.replaceChildren(
    accountCard(state.from),
    h('span', { className: 'arrow', ariaHidden: 'true' }, state.twoWay ? '⇄' : '→'),
    accountCard(state.to),
  );
  for (const input of root.querySelectorAll('input')) {
    const key = inputKey(input);
    if (typed.has(key)) input.value = typed.get(key);
    if (key === focused) input.focus();
  }
}

function accountCard(service) {
  const role = state.twoWay ? 'Copy to and from' : targets().includes(service) ? 'Copy to' : 'Copy from';
  const account = state.accounts[service];
  let body;
  if (account.client) body = signedIn(service, account);
  else if (account.saved) body = reconnecting(service, account);
  else if (account.link) body = linking(service, account);
  else body = signInForm(service, account);
  return h('div', { className: `panel account ${service}` }, h('div', {}, h('p', { className: 'role' }, role), h('h2', {}, nameOf(service))), body);
}

function signedIn(service, account) {
  const picker =
    service === 'nuvio' &&
    h(
      'label',
      { className: 'field' },
      'Profile',
      h(
        'select',
        {
          disabled: Boolean(state.job),
          onchange: (event) => {
            state.profile = state.profiles.find((profile) => profile.index === Number(event.target.value));
            rememberChoices();
            resetReview();
          },
        },
        state.profiles.map((profile) => h('option', { value: profile.index, selected: profile === state.profile }, profile.name)),
      ),
    );
  const serverPicker =
    service === 'plex' &&
    h('label', { className: 'field' }, 'Server',
      h('select', {
        disabled: Boolean(state.job),
        onchange: (event) => {
          state.server = state.servers[event.target.selectedIndex];
          rememberChoices();
          resetReview();
        },
      }, state.servers.map((server) => h('option', { selected: server === state.server }, server.name))),
    );
  return h(
    'div',
    { className: 'stack' },
    h('p', {}, h('span', { className: 'muted' }, 'Signed in as '), h('span', { className: 'who' }, account.client.user)),
    picker,
    serverPicker,
    h('label', { className: 'check' },
      h('input', {
        name: 'keep',
        type: 'checkbox',
        checked: account.saved.kept,
        onchange: (event) => {
          account.saved.keep(event.target.checked);
          event.target.checked = account.saved.kept; // The browser can refuse to store it.
        },
      }),
      h('span', {}, 'Stay signed in on this device', h('span', { className: 'hint' }, 'Otherwise you are signed out when you close this tab. Leave it off on a shared computer.')),
    ),
    button('Sign out', () => signOut(service), { className: 'link', disabled: Boolean(state.job) }),
  );
}

/** A saved sign-in that is being checked, or could not be. */
function reconnecting(service, account) {
  return h(
    'div',
    { className: 'stack' },
    account.busy ? h('p', { className: 'muted' }, 'Reconnecting…') : [errorBox(account.error), button('Try again', () => reconnect(service), { className: 'primary' })],
    button('Sign out', () => signOut(service), { className: 'link' }),
  );
}

function linking(service, account) {
  return h(
    'div',
    { className: 'stack' },
    h('p', {}, `Open ${nameOf(service)} and approve this code. This page continues by itself.`),
    h('p', { className: 'code' }, account.link.code),
    h('a', { className: 'button primary', href: account.link.url, target: '_blank', rel: 'noopener noreferrer' }, `Approve on ${nameOf(service)}`),
    button('Cancel', () => {
      account.link.controller.abort();
      account.link = null;
      renderAccounts();
    }, { className: 'link' }),
  );
}

function signInForm(service, account) {
  const server = service === 'nuvio' && h(
    'details',
    {},
    h('summary', {}, 'Self-hosted server'),
    field('Server address', { name: 'server', type: 'text', placeholder: OFFICIAL_SERVER, inputMode: 'url', autocapitalize: 'none', spellcheck: false }),
  );
  const { name, note, login } = SERVICES[service];
  const form = h(
    'form',
    {
      onsubmit: (event) => {
        event.preventDefault();
        const data = new FormData(form);
        if (login) signIn(service, () => login(data.get('email').trim(), data.get('password'), data.get('server') ?? ''));
      },
    },
    button(account.busy ? 'Connecting…' : `Sign in with a ${name} code`, () => {
      const data = new FormData(form);
      startLink(service, data.get('server') ?? '');
    }, { className: 'primary', disabled: account.busy }),
    note && h('p', { className: 'muted' }, note),
    login && [
      h('p', { className: 'muted' }, 'or use your email and password'),
      field('Email', { name: 'email', type: 'email', autocomplete: 'username', required: true }),
      field('Password', { name: 'password', type: 'password', autocomplete: 'current-password', required: true }),
      button('Sign in', null, { type: 'submit', disabled: account.busy }),
    ],
    server,
    errorBox(account.error),
  );
  return form;
}

async function signIn(service, connect) {
  const account = state.accounts[service];
  Object.assign(account, { busy: true, error: null });
  renderAccounts();
  try {
    const connected = await connect();
    if (!connected) return;
    const picks = await picksOf(service, connected);
    adopt(service, connected, SavedSession.start(service, connected.session), picks);
    account.link = null;
    announce(`Signed in to ${nameOf(service)}`);
    resetReview();
  } catch (error) {
    account.link = null;
    account.error = messageOf(error);
  } finally {
    account.busy = false;
    renderAccounts();
  }
}

/** What can be picked on an account: Nuvio profiles or Plex servers. */
async function picksOf(service, connected) {
  if (service === 'nuvio') return connected.profiles();
  if (service === 'plex') return [...(await connected.servers()), { id: null, name: 'Watchlist only' }];
  return null;
}

function adopt(service, connected, saved, picks) {
  if (connected.tokens) connected.tokens.renew = saved.renew;
  Object.assign(state.accounts[service], { client: connected, saved });
  if (!picks) return;
  const { profile, server } = loadChoices();
  if (service === 'plex') {
    state.servers = picks;
    state.server = (server?.signIn === saved.id && picks.find(({ id }) => id === server.id)) || picks[0];
  } else {
    state.profiles = picks;
    state.profile = (profile?.signIn === saved.id && picks.find(({ index }) => index === profile.index)) || picks[0];
  }
  rememberChoices();
}

/** Continues the sign-in that was saved before the page was refreshed, if there is one. */
async function reconnect(service) {
  const saved = SavedSession.load(service);
  if (!saved) return;
  const account = { ...newAccount(), saved, busy: true };
  state.accounts[service] = account;
  renderAccounts();
  try {
    const connected = SERVICES[service].restore(saved.data);
    if (connected.tokens) connected.tokens.renew = saved.renew; // Checking it can already renew it.
    const picks = (await picksOf(service, connected)) ?? (await connected.verify());
    if (state.accounts[service] !== account) return; // Signed out while it was being checked.
    adopt(service, connected, saved, picks);
    if ([state.from, state.to].includes(service)) resetReview(); // The others can finish during a comparison.
  } catch (error) {
    if (state.accounts[service] !== account) return;
    account.error = messageOf(error);
    if (error instanceof SignInExpired) {
      saved.forget();
      account.saved = null;
      account.error = `Your ${nameOf(service)} sign-in has expired. Sign in again.`;
    }
  } finally {
    account.busy = false;
    renderAccounts();
  }
}

/** A sign-in kept on the device ends in every tab at once. */
function followOtherTabs() {
  if (state.job) return; // Looked at again when the job is done.
  for (const [service, { saved }] of Object.entries(state.accounts)) {
    if (saved?.withdrawn) disconnect(service, `${nameOf(service)} was disconnected in another tab.`);
  }
  renderAccounts(); // Another copy of this tab can have ticked or unticked the box.
}

function disconnect(service, error = null) {
  state.accounts[service] = { ...newAccount(), error };
  if (service === 'nuvio') Object.assign(state, { profiles: [], profile: null });
  if (service === 'plex') Object.assign(state, { servers: [], server: null });
  resetReview();
  renderAccounts();
}

function startLink(service, server) {
  const account = state.accounts[service];
  return signIn(service, async () => {
    const link = await SERVICES[service].startLink(server);
    const controller = new AbortController();
    account.link = { ...link, controller };
    account.busy = false;
    renderAccounts();
    announce(`Approve code ${link.code} on ${nameOf(service)}`);
    try {
      return await link.wait(controller.signal);
    } catch (error) {
      if (controller.signal.aborted) return null; // The user moved on; a late failure is not news.
      throw error;
    }
  });
}

function signOut(service) {
  const { client: connected, saved } = state.accounts[service];
  // Best effort: the session is dropped here either way.
  (connected ?? SERVICES[service].restore(saved.data)).logout().catch(() => {});
  saved.forget();
  disconnect(service);
}

// ------------------------------------------------------------------ Review

function resetReview() {
  Object.assign(state, { review: null, result: null, error: null });
  renderReview();
}

function renderReview() {
  const root = document.getElementById('review');
  if (!client(state.from) || !client(state.to)) return root.replaceChildren();
  let content;
  if (state.job) content = panel(jobView());
  else if (state.result) content = panel(resultView());
  else if (state.review) content = state.review.detailed ? detailedView() : planView();
  else {
    content = panel([
      h('h2', {}, 'Compare the accounts'),
      h('p', { className: 'muted' }, `Reads both accounts and shows what ${targets().length > 1 ? 'each one' : targetNames()} is missing. Nothing is changed yet.`),
      errorBox(state.error),
      h('div', { className: 'actions' }, button('Compare accounts', compare, { className: 'primary' })),
    ]);
  }
  root.replaceChildren(...[content].flat(Infinity));
}

const panel = (...children) => h('div', { className: 'panel' }, children);

function jobView() {
  const { label, done, total } = state.job;
  return [
    h('h2', {}, label),
    h('progress', { ariaLabel: label, ...(total ? { max: total, value: done } : {}) }),
    h('p', { className: 'muted' }, total ? `${number(done)} of ${number(total)}` : 'This can take a moment.', state.job.writing ? ' Keep this page open.' : ''),
  ];
}

const hasChanges = (plan) => CATEGORIES.some((category) => plan[category].length > 0);

function planView() {
  const { plans } = state.review;
  const nothing = !targets().some((target) => hasChanges(plans[target]));
  return [
    h('div', { className: 'plans' }, targets().map((target) => targetPlan(target, plans[target]))),
    panel(
      targets().length > 1 && !nothing &&
        h('p', { className: 'muted' }, 'If you removed a title from one account, copying both ways brings it back from the other. To avoid that, untick Library under the account you removed it from.'),
      targets().includes('nuvio') && !nothing &&
        h('p', { className: 'muted' }, 'If you connected Trakt inside the Nuvio app, Nuvio shows Trakt’s library and progress by default. To see what you copy here, set Library Source to Nuvio Library and Watch Progress to Nuvio Sync in Nuvio’s tracking settings.'),
      !nothing && h('p', { className: 'muted' }, 'Next you see every change in detail. Nothing is written until you confirm there.'),
      h('div', { className: 'actions' },
        !nothing && button('Review the changes', () => showDetails(true), { className: 'primary' }),
        button('Compare again', compare),
      ),
    ),
  ];
}

function targetPlan(target, plan) {
  return h('section', { className: `panel plan ${target}` },
    h('h2', {}, !hasChanges(plan) ? `${nameOf(target)} already has everything` : `What ${nameOf(target)} is missing`),
    h('ul', { className: 'rows' }, shownCategories(target).map((category) => categoryRow(target, plan, category))),
    target === 'trakt' && hasChanges(plan) && traktNotes(plan),
    guessNote(plan),
    skippedView(plan),
  );
}

/** Points out titles that were found by name only roughly. */
function guessNote(plan) {
  const guesses = plan.watched.filter(isGuess).length;
  return guesses > 0 && h('p', { className: 'muted' }, `${number(guesses)} ${guesses === 1 ? 'title' : 'titles'} deleted from Plex could only be matched roughly, so ${guesses === 1 ? 'it starts' : 'they start'} unticked. In the review, search for “please check” to go through them.`);
}

function categoryRow(target, plan, category) {
  const total = countOf(plan, category);
  const [name, description] = LABELS[category];
  const hint = category === 'library' ? libraryHint(target, plan) ?? description : description;
  const approval = state.review.approvals[target];
  const approved = approval.count(plan, category);
  const id = `${target}-${category}`;
  const toggle = (event) => {
    approval.set(category, plan[category], event.target.checked);
    renderReview();
    document.getElementById(id)?.focus();
  };
  return h('li', {},
    h('label', { className: 'row' },
      h('input', { id, type: 'checkbox', checked: total > 0 && approved === total, indeterminate: approved > 0 && approved < total, disabled: total === 0, onchange: toggle }),
      h('span', { className: 'name' }, name, h('span', { className: 'hint' }, hint)),
      h('span', { className: 'count' }, h('strong', {}, number(total)), ' to add', h('span', { className: 'hint' }, `${number(plan.present[category])} already there`)),
    ),
  );
}

function libraryHint(target, plan) {
  if (sourceFor(target) === 'trakt') return 'From your Trakt watchlist';
  if (sourceFor(target) === 'plex' && target !== 'trakt') return 'From your Plex watchlist';
  if (target !== 'trakt') return null;
  return `To your Trakt watchlist${plan.started ? `, without ${number(plan.started)} you already started or finished` : ''}`;
}

/** What is different about copying to Trakt. */
function traktNotes(plan) {
  return [
    cautionView(plan),
    h('p', { className: 'muted' }, 'Watched items are added to your Trakt history. WatchFerry cannot undo that; you can remove them on Trakt. Resume points are not copied, because Trakt would date them all today.'),
  ];
}

const cautionView = ({ caution }) =>
  caution && h('p', { className: 'error' }, caution, ' Trakt files a repeated view as another play, so watched history starts unticked.');

function skippedView({ skipped }) {
  if (!skipped.length) return null;
  return h('details', {},
    h('summary', {}, `${number(skipped.length)} that cannot be copied`),
    h('ul', {}, skipped.map((entry) => h('li', {}, `${entry.name || 'Untitled'} (${LABELS[entry.category][0].toLowerCase()}): ${entry.reason}`))),
  );
}

// ------------------------------------------------------------------ Every change in detail

function showDetails(detailed) {
  state.review.detailed = detailed;
  state.error = null;
  renderReview();
  const heading = document.querySelector('#review h2');
  heading.tabIndex = -1;
  heading.focus({ preventScroll: true });
  document.getElementById('review').scrollIntoView();
}

/**
 * Lists every change with its own checkbox. Libraries can hold thousands of titles, so ticking and
 * searching update the existing elements instead of rendering the page again.
 */
function detailedView() {
  const { plans, approvals } = state.review;
  const groups = targets().flatMap((target) =>
    CATEGORIES.filter((category) => plans[target][category].length).map((category) => changeGroup(target, category, () => refresh())),
  );
  const search = h('input', { type: 'search', placeholder: 'Title, season or addon', autocomplete: 'off', oninput: () => refresh() });
  const noMatch = h('p', { className: 'muted', hidden: true }, 'No change matches your search.');
  const confirm = button('', copy, { className: 'primary' });

  const sections = targets().map((target) => {
    const own = groups.filter((group) => group.target === target);
    return h('section', { className: `panel changes ${target}` },
      h('h3', {}, `Changes to ${nameOf(target)}`),
      cautionView(plans[target]),
      own.length ? own.map((group) => group.element) : h('p', { className: 'muted' }, 'None: it already has everything.'),
      skippedView(plans[target]),
    );
  });

  function refresh() {
    const query = search.value.trim().toLowerCase();
    const matches = groups.map((group) => group.refresh(query)).some(Boolean);
    noMatch.hidden = matches;
    const chosen = groups.reduce((sum, { target, category }) => sum + approvals[target].count(plans[target], category), 0);
    confirm.textContent = chosen ? `Copy ${number(chosen)} ${chosen === 1 ? 'item' : 'items'} to ${targetNames()}` : 'Nothing selected';
    confirm.disabled = chosen === 0;
  }
  refresh();

  return [
    panel(
      h('h2', {}, 'Review every change'),
      h('p', { className: 'muted' }, 'Nothing has been written yet. Untick what you do not want, then confirm at the bottom.'),
      h('label', { className: 'field' }, 'Search the changes', search),
      noMatch,
    ),
    sections,
    h('div', { className: 'panel confirm' },
      errorBox(state.error),
      h('label', { className: 'check' },
        h('input', { type: 'checkbox', checked: state.backup, onchange: (event) => (state.backup = event.target.checked) }),
        h('span', {}, 'Download a backup first', h('span', { className: 'hint' }, `Your current ${targetNames()} data as JSON${targets().some((target) => target !== 'trakt') ? ', including private addon addresses' : ''}`)),
      ),
      h('div', { className: 'actions' }, confirm, button('Back', () => showDetails(false))),
    ),
  ];
}

const OPEN_LIMIT = 50;

/** One category for one account. `refresh(query)` returns whether anything in it matches. */
function changeGroup(target, category, onChange) {
  const plan = state.review.plans[target];
  const approval = state.review.approvals[target];
  const entries = plan[category].toSorted((a, b) => a.name.localeCompare(b.name));
  const rows = entries.map((entry) => {
    const lines = describeChange(category, entry);
    const box = h('input', {
      type: 'checkbox',
      onchange: () => {
        approval.set(category, [entry], box.checked);
        onChange();
      },
    });
    const element = h('li', {},
      h('label', { className: 'change' },
        box,
        h('span', { className: 'title' }, entry.name, ' ', category !== 'addons' && h('span', { className: 'type' }, typeLabel(entry.type))),
        h('span', { className: 'effect' }, lines.map((line) => h('span', {}, line))),
      ),
    );
    return { entry, box, element, text: [entry.name, typeLabel(entry.type), ...lines].join(' ').toLowerCase() };
  });

  const visible = () => rows.filter((row) => !row.element.hidden);
  const all = h('input', {
    type: 'checkbox',
    onchange: () => {
      approval.set(category, visible().map((row) => row.entry), all.checked);
      onChange();
    },
  });
  const allLabel = h('span', {});
  const count = h('span', { className: 'muted' });
  const element = h('details', { open: rows.length <= OPEN_LIMIT },
    h('summary', {}, h('strong', {}, LABELS[category][0]), ' ', count),
    h('label', { className: 'check all' }, all, allLabel),
    h('ul', { className: 'change-list' }, rows.map((row) => row.element)),
  );

  let lastQuery = '';
  function refresh(query) {
    if (query !== lastQuery) {
      for (const row of rows) row.element.hidden = !row.text.includes(query);
      // Matches inside a closed list would be invisible.
      if (query) element.open = true;
      lastQuery = query;
    }
    for (const { box, entry } of rows) box.checked = approval.has(category, entry);
    const shown = visible();
    const ticked = shown.filter((row) => row.box.checked).length;
    all.checked = shown.length > 0 && ticked === shown.length;
    all.indeterminate = ticked > 0 && ticked < shown.length;
    allLabel.textContent = query ? `All ${number(shown.length)} matching` : 'All';
    count.textContent = `${number(approval.count(plan, category))} of ${number(countOf(plan, category))} selected`;
    element.hidden = shown.length === 0;
    return shown.length > 0;
  }

  return { target, category, element, refresh };
}

function resultView() {
  const { left, plans, changed } = state.result;
  const short = targets().filter((target) => left[target] > 0);
  const skipped = targets().filter((target) => plans[target].skipped.length);
  return [
    h('h2', {}, short.length ? 'Copied, with some items missing' : 'Copied'),
    h('p', { className: 'done' },
      short.length
        ? `The data was accepted, but some selected items do not show up yet: ${short.map((target) => `${number(left[target])} in ${nameOf(target)}`).join(', ')}. Compare again to retry them.`
        : `Everything ${changed ? 'that was copied' : 'you selected'} is now in your ${targetNames()} ${targets().length > 1 ? 'accounts' : 'account'}. If an app is already open, restart it to see the changes.`,
    ),
    changed > 0 &&
      h('p', {}, `${number(changed)} ${changed === 1 ? 'change was' : 'changes were'} left out because the accounts moved on while you were reviewing. Compare again to review ${changed === 1 ? 'it' : 'them'}.`),
    skipped.map((target) => h('div', {}, targets().length > 1 && h('p', { className: 'muted' }, `To ${nameOf(target)}`), skippedView(plans[target]))),
    h('div', { className: 'actions' }, button('Compare again', compare, { className: short.length ? 'primary' : '' })),
  ];
}

// ------------------------------------------------------------------ Jobs

async function pullBoth() {
  const services = [state.from, state.to];
  const accounts = await Promise.all(services.map((service) => SERVICES[service].pull(client(service))));
  return Object.fromEntries(services.map((service, index) => [service, accounts[index]]));
}

/** Plans every direction from the same reading of both accounts. */
async function buildPlans(accounts, resolver) {
  const plans = {};
  for (const target of targets()) {
    const report = (done, total) => setJob(`Working out what ${nameOf(target)} is missing`, done, total);
    plans[target] = await planCopy(sourceFor(target), target, accounts, resolver, report);
  }
  return plans;
}

/** Metadata addons known to either account help to resolve episode lists. */
async function findAddons({ stremio, nuvio }) {
  // Stremio's own addons cover everything it holds, and Trakt and Plex need no more than Nuvio knows.
  const needed = targets().some((target) => target === 'stremio' || (target === 'nuvio' && ['trakt', 'plex'].includes(sourceFor(target))));
  const rows = nuvio && needed ? nuvio.addons : [];
  const found = await mapLimit(rows, 6, async ({ url }) => ({ transportUrl: url, manifest: await fetchManifest(url) }));
  return [...(stremio?.addons ?? []), ...found.filter((addon) => addon.manifest)];
}

function setJob(label, done = 0, total = 0, writing = state.job?.writing ?? false) {
  const last = state.job;
  state.job = { label, done, total, writing };
  if (last?.label !== label) announce(label);
  // One paint per frame is plenty when hundreds of lookups finish together.
  if (!setJob.queued) {
    setJob.queued = true;
    requestAnimationFrame(() => {
      setJob.queued = false;
      if (state.job) renderReview();
    });
  }
}

async function runJob(label, work) {
  if (state.job) return;
  state.error = null;
  setJob(label);
  renderDirection();
  renderAccounts();
  try {
    await work();
  } catch (error) {
    console.error(error);
    state.error = messageOf(error);
    announce(state.error);
  } finally {
    state.job = null;
    renderDirection();
    renderAccounts();
    renderReview();
    followOtherTabs();
  }
}

const isGuess = ({ detail }) => detail.match?.sure === false;

function compare() {
  return runJob('Reading both accounts', async () => {
    state.result = null;
    const accounts = await pullBoth();
    const resolver = new MetaResolver(await findAddons(accounts));
    const plans = await buildPlans(accounts, resolver);
    const approvals = Object.fromEntries(targets().map((target) => [target, new Approval(plans[target])]));
    // What was found by name without being certain has to be ticked by hand.
    for (const target of targets()) approvals[target].set('watched', plans[target].watched.filter(isGuess), false);
    for (const target of targets()) if (plans[target].caution) approvals[target].set('watched', plans[target].watched, false);
    state.review = { resolver, plans, approvals, detailed: false };
  });
}

function copy() {
  return runJob('Checking for recent changes', async () => {
    const { resolver, approvals, plans: compared } = state.review;
    // Read again so anything watched since the comparison is respected, then keep only what was reviewed.
    const accounts = await pullBoth();
    const plans = await buildPlans(accounts, resolver);
    let changed = 0;
    for (const target of targets()) {
      const reviewed = approvals[target].filter(plans[target]);
      if (plans[target].caution && !compared[target].caution && reviewed.plan.watched.length) {
        throw new Error(`Nothing was copied. ${plans[target].caution} Compare again to review them.`);
      }
      plans[target] = reviewed.plan;
      changed += reviewed.changed;
    }
    if (state.backup) downloadBackup(accounts);

    // From here on the comparison is outdated, whatever happens.
    state.review = null;
    const finished = [];
    for (const target of targets()) {
      setJob(`Copying to ${nameOf(target)}`, 0, 0, true);
      const report = (label, done, total) => setJob(`Copying to ${nameOf(target)}: ${label.toLowerCase()}`, done, total);
      try {
        await SERVICES[target].apply(plans[target], client(target), accounts[target], report);
      } catch (error) {
        const before = finished.length ? `${finished.join(' and ')} was updated, but copying` : 'Copying';
        throw new Error(`${before} to ${nameOf(target)} stopped partway: ${messageOf(error)}. Compare again to see what is left.`);
      }
      finished.push(nameOf(target));
    }

    setJob('Checking the result', 0, 0, false);
    try {
      const after = await buildPlans(await pullBoth(), resolver);
      const left = Object.fromEntries(targets().map((target) => {
        const written = new Approval(plans[target]);
        return [target, CATEGORIES.reduce((sum, category) => sum + written.count(after[target], category), 0)];
      }));
      // The new comparison also knows what the service turned down.
      state.result = { left, plans: after, changed };
    } catch (error) {
      throw new Error(`Everything was sent, but the result could not be checked: ${messageOf(error)}. Compare again to verify.`);
    }
    announce('Copy finished');
  });
}

/** Saves the accounts about to be written to, in one file. */
function downloadBackup(accounts) {
  const now = new Date().toISOString();
  const backup = { savedAt: now };
  for (const target of targets()) backup[target] = target === 'nuvio' ? { profile: state.profile, ...accounts.nuvio } : accounts[target];
  const url = URL.createObjectURL(new Blob([JSON.stringify(backup, (key, value) => (key === 'receipts' ? undefined : value), 2)], { type: 'application/json' }));
  h('a', { href: url, download: `watchferry-${targets().join('-and-')}-backup-${now.slice(0, 10)}.json` }).click();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

window.addEventListener('beforeunload', (event) => {
  if (state.job?.writing) event.preventDefault();
});

window.addEventListener('storage', ({ key }) => {
  if (key === null || key.startsWith('watchferry.session.')) followOtherTabs(); // Null means that everything was cleared.
});

restoreChoices();
renderDirection();
renderAccounts();
renderReview();
for (const service of Object.keys(SERVICES)) reconnect(service);
