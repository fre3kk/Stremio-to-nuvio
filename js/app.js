import { StremioClient } from './stremio.js';
import { discoverServer, NuvioClient, OFFICIAL_SERVER } from './nuvio.js';
import { MetaResolver } from './meta.js';
import { applyToNuvio, applyToStremio, CATEGORIES, countOf, fetchManifest, planToNuvio, planToStremio } from './migrate.js';
import { mapLimit } from './http.js';

const NAMES = { stremio: 'Stremio', nuvio: 'Nuvio' };
const LABELS = {
  library: ['Library', 'Saved movies and shows'],
  watched: ['Watched history', 'Movies and individual episodes'],
  progress: ['Continue watching', 'Where you stopped in each title'],
  addons: ['Addons', 'Including the configuration in their address'],
};

// Sessions live in this object only. Nothing is written to browser storage.
const state = {
  from: 'stremio',
  accounts: { stremio: newAccount(), nuvio: newAccount() },
  profiles: [],
  profile: null,
  job: null, // { label, done, total, writing }
  review: null, // { plan, source, target, resolver }
  selection: { categories: new Set(CATEGORIES), addonUrls: new Set() },
  backup: true,
  result: null,
  error: null,
};

function newAccount() {
  return { client: null, busy: false, link: null, error: null };
}

const to = () => (state.from === 'stremio' ? 'nuvio' : 'stremio');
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
  node.append(...children.flat().filter((child) => child !== null && child !== undefined && child !== false));
  return node;
}

const button = (label, onclick, props = {}) => h('button', { type: 'button', onclick, ...props }, label);
const errorBox = (text) => text && h('p', { className: 'error', role: 'alert' }, text);
const field = (label, props) => h('label', { className: 'field' }, label, h('input', props));

function announce(text) {
  document.getElementById('status').textContent = text;
}

// ------------------------------------------------------------------ Accounts

function renderAccounts() {
  const locked = Boolean(state.job);
  const root = document.getElementById('accounts');
  // Either card can change while the other is being filled in, so carry typed text and focus across.
  const inputKey = (input) => `${input.closest('.account').classList[1]}.${input.name}`;
  const typed = new Map([...root.querySelectorAll('input')].map((input) => [inputKey(input), input.value]));
  const focused = document.activeElement?.matches('#accounts input') ? inputKey(document.activeElement) : null;
  root.replaceChildren(
    accountCard(state.from, 'Copy from'),
    button('⇄', swap, { className: 'swap', disabled: locked, title: 'Swap direction', ariaLabel: 'Swap direction' }),
    accountCard(to(), 'Copy to'),
  );
  for (const input of root.querySelectorAll('input')) {
    const key = inputKey(input);
    if (typed.has(key)) input.value = typed.get(key);
    if (key === focused) input.focus();
  }
}

function accountCard(service, role) {
  const account = state.accounts[service];
  let body;
  if (account.client) body = signedIn(service, account);
  else if (account.link) body = linking(service, account);
  else body = signInForm(service, account);
  return h('div', { className: `panel account ${service}` }, h('div', {}, h('p', { className: 'role' }, role), h('h2', {}, NAMES[service])), body);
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
            resetReview();
          },
        },
        state.profiles.map((profile) => h('option', { value: profile.index, selected: profile === state.profile }, profile.name)),
      ),
    );
  return h(
    'div',
    { className: 'stack' },
    h('p', {}, h('span', { className: 'muted' }, 'Signed in as '), h('span', { className: 'who' }, account.client.email)),
    picker,
    button('Sign out', () => signOut(service), { className: 'link', disabled: Boolean(state.job) }),
  );
}

function linking(service, account) {
  return h(
    'div',
    { className: 'stack' },
    h('p', {}, `Open ${NAMES[service]} and approve this code. This page continues by itself.`),
    h('p', { className: 'code' }, account.link.code),
    h('a', { className: 'button primary', href: account.link.url, target: '_blank', rel: 'noopener noreferrer' }, `Approve on ${NAMES[service]}`),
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
  const form = h(
    'form',
    {
      onsubmit: (event) => {
        event.preventDefault();
        const data = new FormData(form);
        signIn(service, () => passwordLogin(service, data));
      },
    },
    button(account.busy ? 'Connecting…' : `Sign in with a ${NAMES[service]} code`, () => {
      const data = new FormData(form);
      startLink(service, data.get('server') ?? '');
    }, { className: 'primary', disabled: account.busy }),
    h('p', { className: 'muted' }, 'or use your email and password'),
    field('Email', { name: 'email', type: 'email', autocomplete: 'username', required: true }),
    field('Password', { name: 'password', type: 'password', autocomplete: 'current-password', required: true }),
    button('Sign in', null, { type: 'submit', disabled: account.busy }),
    server || null,
    errorBox(account.error),
  );
  return form;
}

async function passwordLogin(service, data) {
  const email = data.get('email').trim();
  const password = data.get('password');
  if (service === 'stremio') return StremioClient.login(email, password);
  return NuvioClient.login(await discoverServer(data.get('server')), email, password);
}

async function signIn(service, connect) {
  const account = state.accounts[service];
  Object.assign(account, { busy: true, error: null });
  renderAccounts();
  try {
    const connected = await connect();
    if (!connected) return;
    if (service === 'nuvio') {
      state.profiles = await connected.profiles();
      state.profile = state.profiles[0];
    }
    account.client = connected;
    account.link = null;
    announce(`Signed in to ${NAMES[service]}`);
    resetReview();
  } catch (error) {
    account.link = null;
    account.error = messageOf(error);
  } finally {
    account.busy = false;
    renderAccounts();
  }
}

function startLink(service, serverInput) {
  const account = state.accounts[service];
  return signIn(service, async () => {
    const server = service === 'nuvio' ? await discoverServer(serverInput) : null;
    const link = service === 'nuvio' ? await NuvioClient.startLink(server) : await StremioClient.startLink();
    const controller = new AbortController();
    account.link = { ...link, controller };
    account.busy = false;
    renderAccounts();
    announce(`Approve code ${link.code} on ${NAMES[service]}`);
    try {
      return await (service === 'nuvio'
        ? NuvioClient.waitForLink(server, link, controller.signal)
        : StremioClient.waitForLink(link.code, controller.signal));
    } catch (error) {
      if (controller.signal.aborted) return null; // The user moved on; a late failure is not news.
      throw error;
    }
  });
}

function signOut(service) {
  client(service)?.logout().catch(() => {}); // Best effort: the session is dropped here either way.
  state.accounts[service] = newAccount();
  if (service === 'nuvio') Object.assign(state, { profiles: [], profile: null });
  resetReview();
  renderAccounts();
}

function swap() {
  state.from = to();
  resetReview();
  renderAccounts();
}

// ------------------------------------------------------------------ Review

function resetReview() {
  Object.assign(state, { review: null, result: null, error: null });
  renderReview();
}

function renderReview() {
  const root = document.getElementById('review');
  if (!client('stremio') || !client('nuvio')) return root.replaceChildren();
  let content;
  if (state.job) content = jobView();
  else if (state.result) content = resultView();
  else if (state.review) content = planView();
  else {
    content = [
      h('h2', {}, 'Compare the accounts'),
      h('p', { className: 'muted' }, `Reads both accounts and shows what ${NAMES[to()]} is missing. Nothing is changed yet.`),
      errorBox(state.error),
      h('div', { className: 'actions' }, button('Compare accounts', compare, { className: 'primary' })),
    ];
  }
  root.replaceChildren(h('div', { className: 'panel' }, content));
}

function jobView() {
  const { label, done, total } = state.job;
  return [
    h('h2', {}, label),
    h('progress', { ariaLabel: label, ...(total ? { max: total, value: done } : {}) }),
    h('p', { className: 'muted' }, total ? `${number(done)} of ${number(total)}` : 'This can take a moment.', state.job.writing ? ' Keep this page open.' : ''),
  ];
}

const selectedCount = (plan, category) => {
  if (!state.selection.categories.has(category)) return 0;
  return category === 'addons' ? plan.addons.filter((addon) => state.selection.addonUrls.has(addon.url)).length : countOf(plan, category);
};

function planView() {
  const { plan } = state.review;
  const chosen = CATEGORIES.reduce((sum, category) => sum + selectedCount(plan, category), 0);
  const nothing = CATEGORIES.every((category) => countOf(plan, category) === 0);
  return [
    h('h2', {}, nothing ? `${NAMES[to()]} already has everything` : `What ${NAMES[to()]} is missing`),
    h('ul', { className: 'rows' }, CATEGORIES.map((category) => categoryRow(plan, category))),
    skippedView(plan),
    errorBox(state.error),
    !nothing &&
      h('label', { className: 'check' },
        h('input', { type: 'checkbox', checked: state.backup, onchange: (event) => (state.backup = event.target.checked) }),
        `First download a copy of my current ${NAMES[to()]} data (JSON, contains private addon addresses)`,
      ),
    h('div', { className: 'actions' },
      !nothing && button(`Copy ${number(chosen)} ${chosen === 1 ? 'item' : 'items'} to ${NAMES[to()]}`, copy, { className: 'primary', disabled: chosen === 0 }),
      button('Compare again', compare),
    ),
  ];
}

function categoryRow(plan, category) {
  const total = countOf(plan, category);
  const [name, hint] = LABELS[category];
  const { categories, addonUrls } = state.selection;
  const toggle = (set, key) => (event) => {
    if (event.target.checked) set.add(key);
    else set.delete(key);
    const { id } = event.target;
    renderReview();
    document.getElementById(id)?.focus();
  };
  const showAddons = category === 'addons' && total > 0 && categories.has('addons');
  return h('li', {},
    h('label', { className: 'row' },
      h('input', { id: `category-${category}`, type: 'checkbox', checked: total > 0 && categories.has(category), disabled: total === 0, onchange: toggle(categories, category) }),
      h('span', { className: 'name' }, name, h('span', { className: 'hint' }, hint)),
      h('span', { className: 'count' }, h('strong', {}, number(total)), ' to add', h('span', { className: 'hint' }, `${number(plan.present[category])} already there`)),
    ),
    showAddons &&
      h('ul', { className: 'choices' }, plan.addons.map((addon, index) =>
        h('li', {}, h('label', { className: 'check' },
          h('input', { id: `addon-${index}`, type: 'checkbox', checked: addonUrls.has(addon.url), onchange: toggle(addonUrls, addon.url) }),
          h('span', {}, addon.name, ' ', h('span', { className: 'host' }, new URL(addon.url).host)),
        )),
      )),
  );
}

function skippedView({ skipped }) {
  if (!skipped.length) return null;
  return h('details', {},
    h('summary', {}, `${number(skipped.length)} that cannot be copied`),
    h('ul', {}, skipped.map((entry) => h('li', {}, `${entry.name || 'Untitled'} (${LABELS[entry.category][0].toLowerCase()}): ${entry.reason}`))),
  );
}

function resultView() {
  const { left, plan } = state.result;
  return [
    h('h2', {}, left ? 'Copied, with some items missing' : 'Copied'),
    h('p', { className: 'done' },
      left
        ? `${NAMES[to()]} accepted the data, but ${number(left)} of the selected items do not show up there yet. Compare again to retry them.`
        : `Everything you selected is now in your ${NAMES[to()]} account. If an app is already open, restart it to see the changes.`,
    ),
    skippedView(plan),
    h('div', { className: 'actions' }, button('Compare again', compare, { className: left ? 'primary' : '' })),
  ];
}

// ------------------------------------------------------------------ Jobs

const pull = (service) => (service === 'nuvio' ? client('nuvio').pull(state.profile) : client('stremio').pull());

function buildPlan(source, target, resolver) {
  const planner = state.from === 'stremio' ? planToNuvio : planToStremio;
  return planner(source, target, resolver, (done, total) => setJob('Reading titles and episode lists', done, total));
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
  renderAccounts();
  try {
    await work();
  } catch (error) {
    console.error(error);
    state.error = messageOf(error);
    announce(state.error);
  } finally {
    state.job = null;
    renderAccounts();
    renderReview();
  }
}

function compare() {
  return runJob('Reading both accounts', async () => {
    state.result = null;
    const [source, target] = await Promise.all([pull(state.from), pull(to())]);
    const stremio = state.from === 'stremio' ? source : target;
    // Metadata addons known to either account help to resolve episode lists.
    const nuvioAddons = state.from === 'nuvio'
      ? (await mapLimit(source.addons, 6, async ({ url }) => ({ transportUrl: url, manifest: await fetchManifest(url) }))).filter((addon) => addon.manifest)
      : [];
    const resolver = new MetaResolver([...stremio.addons, ...nuvioAddons]);
    const plan = await buildPlan(source, target, resolver);
    state.selection = { categories: new Set(CATEGORIES), addonUrls: new Set(plan.addons.map((addon) => addon.url)) };
    state.review = { plan, source, target, resolver };
  });
}

function copy() {
  return runJob('Checking for recent changes', async () => {
    const { source, resolver } = state.review;
    // Re-read the target so anything watched since the comparison is respected, not overwritten.
    const target = await pull(to());
    const plan = await buildPlan(source, target, resolver);
    if (state.backup) downloadBackup(target);

    setJob(`Copying to ${NAMES[to()]}`, 0, 0, true);
    const report = (label, done, total) => setJob(`Copying: ${label.toLowerCase()}`, done, total);
    if (to() === 'nuvio') await applyToNuvio(plan, client('nuvio'), state.profile, state.selection, report);
    else await applyToStremio(plan, client('stremio'), target.items, state.selection, report);

    setJob('Checking the result', 0, 0, false);
    try {
      const after = await buildPlan(source, await pull(to()), resolver);
      const left = CATEGORIES.reduce((sum, category) => sum + selectedCount(after, category), 0);
      state.result = { left, plan };
    } catch (error) {
      throw new Error(`Everything was sent, but the result could not be checked: ${messageOf(error)}. Compare again to verify.`);
    }
    announce('Copy finished');
  });
}

function downloadBackup(target) {
  const blob = new Blob([JSON.stringify({ service: to(), profile: to() === 'nuvio' ? state.profile : undefined, savedAt: new Date().toISOString(), ...target }, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  h('a', { href: url, download: `${to()}-backup-${new Date().toISOString().slice(0, 10)}.json` }).click();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

window.addEventListener('beforeunload', (event) => {
  if (state.job?.writing) event.preventDefault();
});

renderAccounts();
renderReview();
