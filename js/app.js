import { StremioClient } from './stremio.js';
import { discoverServer, NuvioClient, OFFICIAL_SERVER } from './nuvio.js';
import { MetaResolver } from './meta.js';
import { Approval, CATEGORIES, countOf, describeChange, typeLabel } from './changes.js';
import { applyToNuvio, applyToStremio, fetchManifest, planToNuvio, planToStremio } from './migrate.js';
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
  review: null, // { resolver, plans: { [target]: plan }, approvals: { [target]: Approval }, detailed }
  backup: true,
  result: null, // { plans, left: { [target]: number }, changed }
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
    h('h2', {}, !hasChanges(plan) ? `${NAMES[target]} already has everything` : `What ${NAMES[target]} is missing`),
    h('ul', { className: 'rows' }, CATEGORIES.map((category) => categoryRow(target, plan, category))),
    skippedView(plan),
  );
}

function categoryRow(target, plan, category) {
  const total = countOf(plan, category);
  const [name, hint] = LABELS[category];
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
      h('h3', {}, `Changes to ${NAMES[target]}`),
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
        h('span', {}, 'Download a backup first', h('span', { className: 'hint' }, `Your current ${targetNames()} data as JSON, including private addon addresses`)),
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
        ? `The data was accepted, but some selected items do not show up yet: ${short.map((target) => `${number(left[target])} in ${NAMES[target]}`).join(', ')}. Compare again to retry them.`
        : `Everything ${changed ? 'that was copied' : 'you selected'} is now in your ${targetNames()} ${targets().length > 1 ? 'accounts' : 'account'}. If an app is already open, restart it to see the changes.`,
    ),
    changed > 0 &&
      h('p', {}, `${number(changed)} ${changed === 1 ? 'change was' : 'changes were'} left out because the accounts moved on while you were reviewing. Compare again to review ${changed === 1 ? 'it' : 'them'}.`),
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
    const approvals = Object.fromEntries(targets().map((target) => [target, new Approval(plans[target])]));
    state.review = { resolver, plans, approvals, detailed: false };
  });
}

function copy() {
  return runJob('Checking for recent changes', async () => {
    const { resolver, approvals } = state.review;
    // Read again so anything watched since the comparison is respected, then keep only what was reviewed.
    const accounts = await pullBoth();
    const plans = await buildPlans(accounts, resolver);
    let changed = 0;
    for (const target of targets()) {
      const reviewed = approvals[target].filter(plans[target]);
      plans[target] = reviewed.plan;
      changed += reviewed.changed;
    }
    if (state.backup) downloadBackup(accounts);

    // From here on the comparison is outdated, whatever happens.
    state.review = null;
    const finished = [];
    for (const target of targets()) {
      setJob(`Copying to ${NAMES[target]}`, 0, 0, true);
      const report = (label, done, total) => setJob(`Copying to ${NAMES[target]}: ${label.toLowerCase()}`, done, total);
      try {
        if (target === 'nuvio') await applyToNuvio(plans.nuvio, client('nuvio'), state.profile, report);
        else await applyToStremio(plans.stremio, client('stremio'), accounts.stremio.items, report);
      } catch (error) {
        const before = finished.length ? `${finished.join(' and ')} was updated, but copying` : 'Copying';
        throw new Error(`${before} to ${NAMES[target]} stopped partway: ${messageOf(error)}. Compare again to see what is left.`);
      }
      finished.push(NAMES[target]);
    }

    setJob('Checking the result', 0, 0, false);
    try {
      const after = await buildPlans(await pullBoth(), resolver);
      const left = Object.fromEntries(targets().map((target) => {
        const written = new Approval(plans[target]);
        return [target, CATEGORIES.reduce((sum, category) => sum + written.count(after[target], category), 0)];
      }));
      state.result = { left, plans, changed };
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
  h('a', { href: url, download: `watchferry-${targets().join('-and-')}-backup-${now.slice(0, 10)}.json` }).click();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

window.addEventListener('beforeunload', (event) => {
  if (state.job?.writing) event.preventDefault();
});

renderDirection();
renderAccounts();
renderReview();
