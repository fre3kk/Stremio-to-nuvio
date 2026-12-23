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

const DIRECTIONS = {
  'to-nuvio': { label: 'Stremio to Nuvio', arrow: '→', targets: ['nuvio'] },
  'to-stremio': { label: 'Nuvio to Stremio', arrow: '←', targets: ['stremio'] },
  both: { label: 'Both ways', arrow: '⇄', targets: ['stremio', 'nuvio'] },
};

// Sessions live in this object only. Nothing is written to browser storage.
const state = {
  direction: 'to-nuvio',
  accounts: { stremio: newAccount(), nuvio: newAccount() },
  profiles: [],
  profile: null,
  job: null, // { label, done, total, writing }
  review: null, // { resolver, plans: { [target]: plan }, selections: { [target]: { categories, addonUrls } } }
  backup: true,
  result: null, // { plans, left: { [target]: number } }
  error: null,
};

function newAccount() {
  return { client: null, busy: false, link: null, error: null };
}

const targets = () => DIRECTIONS[state.direction].targets;
const targetNames = () => targets().map((target) => NAMES[target]).join(' and ');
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
  document.getElementById('direction').replaceChildren(
    h('fieldset', { className: 'direction', disabled: Boolean(state.job) },
      h('legend', {}, 'What to copy where'),
      Object.entries(DIRECTIONS).map(([value, { label }]) =>
        h('label', {},
          h('input', { type: 'radio', name: 'direction', value, checked: value === state.direction, onchange: () => setDirection(value) }),
          h('span', {}, label),
        )),
    ),
  );
}

function setDirection(direction) {
  state.direction = direction;
  resetReview();
  renderAccounts();
}

// ------------------------------------------------------------------ Accounts

function renderAccounts() {
  const root = document.getElementById('accounts');
  // Either card can change while the other is being filled in, so carry typed text and focus across.
  const inputKey = (input) => `${input.closest('.account').classList[1]}.${input.name}`;
  const typed = new Map([...root.querySelectorAll('input')].map((input) => [inputKey(input), input.value]));
  const focused = document.activeElement?.matches('#accounts input') ? inputKey(document.activeElement) : null;
  root.replaceChildren(
    accountCard('stremio'),
    h('span', { className: 'arrow', ariaHidden: 'true' }, DIRECTIONS[state.direction].arrow),
    accountCard('nuvio'),
  );
  for (const input of root.querySelectorAll('input')) {
    const key = inputKey(input);
    if (typed.has(key)) input.value = typed.get(key);
    if (key === focused) input.focus();
  }
}

function accountCard(service) {
  const role = state.direction === 'both' ? 'Copy to and from' : targets().includes(service) ? 'Copy to' : 'Copy from';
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

// ------------------------------------------------------------------ Review

function resetReview() {
  Object.assign(state, { review: null, result: null, error: null });
  renderReview();
}

function renderReview() {
  const root = document.getElementById('review');
  if (!client('stremio') || !client('nuvio')) return root.replaceChildren();
  let content;
  if (state.job) content = panel(jobView());
  else if (state.result) content = panel(resultView());
  else if (state.review) content = planView();
  else {
    content = panel([
      h('h2', {}, 'Compare the accounts'),
      h('p', { className: 'muted' }, `Reads both accounts and shows what ${targets().length > 1 ? 'each one' : targetNames()} is missing. Nothing is changed yet.`),
      errorBox(state.error),
      h('div', { className: 'actions' }, button('Compare accounts', compare, { className: 'primary' })),
    ]);
  }
  root.replaceChildren(...[content].flat());
}

const panel = (...children) => h('div', { className: 'panel' }, children.flat());

function jobView() {
  const { label, done, total } = state.job;
  return [
    h('h2', {}, label),
    h('progress', { ariaLabel: label, ...(total ? { max: total, value: done } : {}) }),
    h('p', { className: 'muted' }, total ? `${number(done)} of ${number(total)}` : 'This can take a moment.', state.job.writing ? ' Keep this page open.' : ''),
  ];
}

function selectedCount(plan, category, { categories, addonUrls }) {
  if (!categories.has(category)) return 0;
  return category === 'addons' ? plan.addons.filter((addon) => addonUrls.has(addon.url)).length : countOf(plan, category);
}

const selectedTotal = (plan, selection) => CATEGORIES.reduce((sum, category) => sum + selectedCount(plan, category, selection), 0);

function planView() {
  const { plans, selections } = state.review;
  const chosen = targets().reduce((sum, target) => sum + selectedTotal(plans[target], selections[target]), 0);
  const nothing = targets().every((target) => CATEGORIES.every((category) => countOf(plans[target], category) === 0));
  return [
    h('div', { className: 'plans' }, targets().map((target) => targetPlan(target, plans[target]))),
    panel(
      targets().length > 1 && !nothing &&
        h('p', { className: 'muted' }, 'If you removed a title from one account, copying both ways brings it back from the other. To avoid that, untick Library under the account you removed it from.'),
      errorBox(state.error),
      !nothing &&
        h('label', { className: 'check' },
          h('input', { type: 'checkbox', checked: state.backup, onchange: (event) => (state.backup = event.target.checked) }),
          `First download a copy of my current ${targetNames()} data (JSON, contains private addon addresses)`,
        ),
      h('div', { className: 'actions' },
        !nothing && button(`Copy ${number(chosen)} ${chosen === 1 ? 'item' : 'items'} to ${targetNames()}`, copy, { className: 'primary', disabled: chosen === 0 }),
        button('Compare again', compare),
      ),
    ),
  ];
}

function targetPlan(target, plan) {
  const nothing = CATEGORIES.every((category) => countOf(plan, category) === 0);
  return h('section', { className: `panel plan ${target}` },
    h('h2', {}, nothing ? `${NAMES[target]} already has everything` : `What ${NAMES[target]} is missing`),
    h('ul', { className: 'rows' }, CATEGORIES.map((category) => categoryRow(target, plan, category))),
    skippedView(plan),
  );
}

function categoryRow(target, plan, category) {
  const total = countOf(plan, category);
  const [name, hint] = LABELS[category];
  const { categories, addonUrls } = state.review.selections[target];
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
      h('input', { id: `${target}-${category}`, type: 'checkbox', checked: total > 0 && categories.has(category), disabled: total === 0, onchange: toggle(categories, category) }),
      h('span', { className: 'name' }, name, h('span', { className: 'hint' }, hint)),
      h('span', { className: 'count' }, h('strong', {}, number(total)), ' to add', h('span', { className: 'hint' }, `${number(plan.present[category])} already there`)),
    ),
    showAddons &&
      h('ul', { className: 'choices' }, plan.addons.map((addon, index) =>
        h('li', {}, h('label', { className: 'check' },
          h('input', { id: `${target}-addon-${index}`, type: 'checkbox', checked: addonUrls.has(addon.url), onchange: toggle(addonUrls, addon.url) }),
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
  const { left, plans } = state.result;
  const short = targets().filter((target) => left[target] > 0);
  const skipped = targets().filter((target) => plans[target].skipped.length);
  return [
    h('h2', {}, short.length ? 'Copied, with some items missing' : 'Copied'),
    h('p', { className: 'done' },
      short.length
        ? `The data was accepted, but some selected items do not show up yet: ${short.map((target) => `${number(left[target])} in ${NAMES[target]}`).join(', ')}. Compare again to retry them.`
        : `Everything you selected is now in your ${targetNames()} ${targets().length > 1 ? 'accounts' : 'account'}. If an app is already open, restart it to see the changes.`,
    ),
    skipped.map((target) => h('div', {}, targets().length > 1 && h('p', { className: 'muted' }, `To ${NAMES[target]}`), skippedView(plans[target]))),
    h('div', { className: 'actions' }, button('Compare again', compare, { className: short.length ? 'primary' : '' })),
  ];
}

// ------------------------------------------------------------------ Jobs

async function pullBoth() {
  const [stremio, nuvio] = await Promise.all([client('stremio').pull(), client('nuvio').pull(state.profile)]);
  return { stremio, nuvio };
}

/** Plans every direction from the same reading of both accounts. */
async function buildPlans({ stremio, nuvio }, resolver) {
  const plans = {};
  for (const target of targets()) {
    const report = (done, total) => setJob(`Working out what ${NAMES[target]} is missing`, done, total);
    plans[target] = target === 'nuvio'
      ? await planToNuvio(stremio, nuvio, resolver, report)
      : await planToStremio(nuvio, stremio, resolver, report);
  }
  return plans;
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
  }
}

function compare() {
  return runJob('Reading both accounts', async () => {
    state.result = null;
    const accounts = await pullBoth();
    // Metadata addons known to either account help to resolve episode lists.
    const nuvioAddons = targets().includes('stremio')
      ? (await mapLimit(accounts.nuvio.addons, 6, async ({ url }) => ({ transportUrl: url, manifest: await fetchManifest(url) }))).filter((addon) => addon.manifest)
      : [];
    const resolver = new MetaResolver([...accounts.stremio.addons, ...nuvioAddons]);
    const plans = await buildPlans(accounts, resolver);
    const selections = {};
    for (const target of targets()) {
      selections[target] = { categories: new Set(CATEGORIES), addonUrls: new Set(plans[target].addons.map((addon) => addon.url)) };
    }
    state.review = { resolver, plans, selections };
  });
}

function copy() {
  return runJob('Checking for recent changes', async () => {
    const { resolver, selections } = state.review;
    // Read again so anything watched since the comparison is respected, not overwritten.
    const accounts = await pullBoth();
    const plans = await buildPlans(accounts, resolver);
    if (state.backup) downloadBackup(accounts);

    // From here on the comparison is outdated, whatever happens.
    state.review = null;
    const finished = [];
    for (const target of targets()) {
      setJob(`Copying to ${NAMES[target]}`, 0, 0, true);
      const report = (label, done, total) => setJob(`Copying to ${NAMES[target]}: ${label.toLowerCase()}`, done, total);
      try {
        if (target === 'nuvio') await applyToNuvio(plans.nuvio, client('nuvio'), state.profile, selections.nuvio, report);
        else await applyToStremio(plans.stremio, client('stremio'), accounts.stremio.items, selections.stremio, report);
      } catch (error) {
        const before = finished.length ? `${finished.join(' and ')} was updated, but copying` : 'Copying';
        throw new Error(`${before} to ${NAMES[target]} stopped partway: ${messageOf(error)}. Compare again to see what is left.`);
      }
      finished.push(NAMES[target]);
    }

    setJob('Checking the result', 0, 0, false);
    try {
      const after = await buildPlans(await pullBoth(), resolver);
      const left = Object.fromEntries(targets().map((target) => [target, selectedTotal(after[target], selections[target])]));
      state.result = { left, plans };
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
  for (const target of targets()) backup[target] = target === 'nuvio' ? { profile: state.profile, ...accounts.nuvio } : accounts.stremio;
  const url = URL.createObjectURL(new Blob([JSON.stringify(backup, null, 2)], { type: 'application/json' }));
  h('a', { href: url, download: `${targets().join('-and-')}-backup-${now.slice(0, 10)}.json` }).click();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

window.addEventListener('beforeunload', (event) => {
  if (state.job?.writing) event.preventDefault();
});

renderDirection();
renderAccounts();
renderReview();
