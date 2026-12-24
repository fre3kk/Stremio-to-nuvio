// Everything about a planned change that a person sees or decides: its wording, and whether it was approved.

export const CATEGORIES = ['library', 'watched', 'progress', 'addons'];

const TYPES = { movie: 'Movie', series: 'Series', tv: 'Live TV', channel: 'Channel', addon: 'Addon' };

/** Number of things a category would write. Watched series count per episode. */
export const countOf = (plan, category) => plan[category].reduce((sum, entry) => sum + entry.count, 0);

// ------------------------------------------------------------------ Approval

const keyOf = (category, entry) => `${category}|${entry.type}|${entry.id}`;
const fingerprint = (entry) => JSON.stringify(entry.detail);

/** The reviewed changes, each remembered with exactly what was shown for it. */
export class Approval {
  #entries = new Map();

  constructor(plan) {
    for (const category of CATEGORIES) this.set(category, plan[category], true);
  }

  has(category, entry) {
    return this.#entries.has(keyOf(category, entry));
  }

  set(category, entries, approved) {
    for (const entry of entries) {
      if (approved) this.#entries.set(keyOf(category, entry), fingerprint(entry));
      else this.#entries.delete(keyOf(category, entry));
    }
  }

  /** Approved items in a category, in the same unit as `countOf`. */
  count(plan, category) {
    return plan[category].reduce((sum, entry) => sum + (this.has(category, entry) ? entry.count : 0), 0);
  }

  /**
   * Reduces a fresh plan to what was approved. A change that no longer matches what was shown is left out
   * and counted in `changed`; one that nobody saw is left out silently.
   */
  filter(plan) {
    const approved = { ...plan };
    let changed = 0;
    for (const category of CATEGORIES) {
      approved[category] = plan[category].filter((entry) => {
        if (!this.has(category, entry)) return false;
        if (this.#entries.get(keyOf(category, entry)) === fingerprint(entry)) return true;
        changed++;
        return false;
      });
    }
    return { plan: approved, changed };
  }
}

// ------------------------------------------------------------------ Wording

export function typeLabel(type) {
  const text = String(type ?? '');
  return TYPES[text] ?? text.charAt(0).toUpperCase() + text.slice(1);
}

export function formatPosition(milliseconds) {
  const total = Math.floor(milliseconds / 1000);
  const two = (value) => String(value).padStart(2, '0');
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  return hours ? `${hours}:${two(minutes)}:${two(total % 60)}` : `${minutes}:${two(total % 60)}`;
}

const formatDate = (time) => (time ? new Date(time).toLocaleDateString(undefined, { dateStyle: 'medium' }) : 'an unknown date');

/** [[1, 1], [1, 2], [1, 3], [2, 5]] → "Season 1: episodes 1–3 · Season 2: episode 5" */
export function formatEpisodes(episodes) {
  const seasons = new Map();
  for (const [season, episode] of episodes) {
    if (!seasons.has(season)) seasons.set(season, new Set());
    seasons.get(season).add(episode);
  }
  return [...seasons]
    .sort(([a], [b]) => (a || Infinity) - (b || Infinity)) // Season 0 holds specials; show it last.
    .map(([season, numbers]) => {
      const ranges = [];
      for (const episode of [...numbers].sort((a, b) => a - b)) {
        const last = ranges.at(-1);
        if (last && episode === last[1] + 1) last[1] = episode;
        else ranges.push([episode, episode]);
      }
      const text = ranges.map(([from, to]) => (from === to ? `${from}` : `${from}–${to}`)).join(', ');
      return `${season === 0 ? 'Specials' : `Season ${season}`}: ${numbers.size === 1 ? 'episode' : 'episodes'} ${text}`;
    })
    .join(' · ');
}

function formatPoint({ season, episode, position, duration }) {
  const where = season != null && episode != null ? `S${season} E${episode} at ` : '';
  return `${where}${formatPosition(position)}${duration ? ` of ${formatPosition(duration)}` : ''}`;
}

/** How a title that was deleted from Plex was found again. */
function formatMatch({ from, name, year, sure }) {
  const names = from.map((title) => `“${title}”`).join(' and ');
  const match = `“${name}”${year ? ` (${year})` : ''}`;
  return sure ? `No longer on Plex; ${names} was found as ${match}` : `Please check: no longer on Plex, and ${names} is probably ${match}`;
}

/** What a change does, as one short line per effect. */
export function describeChange(category, { detail }) {
  switch (category) {
    case 'library':
      if (detail.watchlist) return ['Added to your Trakt watchlist'];
      return [detail.returns ? 'Comes back to the library, from which you had removed it' : 'Added to the library'];
    case 'watched': {
      const { episodes, undated } = detail;
      const lines = [];
      if (episodes) lines.push(formatEpisodes(episodes));
      if (undated && !detail.time) lines.push('Marked as watched without a date, as it is not known');
      else if (episodes) lines.push(`Last watched ${formatDate(detail.time)}${undated ? ` · ${undated} without a known date` : ''}`);
      else lines.push(`Marked as watched on ${formatDate(detail.time)}`);
      if (detail.match) lines.push(formatMatch(detail.match));
      if (detail.unlists) lines.push('Trakt then takes it off your watchlist');
      if (detail.clears) lines.push(`Clears the older resume point, ${formatPoint(detail.clears)}`);
      return lines;
    }
    case 'progress':
      return [
        detail.before
          ? `Resume point moves from ${formatPoint(detail.before)} to ${formatPoint(detail)}`
          : `Resume point set to ${formatPoint(detail)}`,
        `Last watched ${formatDate(detail.time)}`,
      ];
    case 'addons':
      return [`Added from ${detail.host}`];
    default:
      return [];
  }
}
