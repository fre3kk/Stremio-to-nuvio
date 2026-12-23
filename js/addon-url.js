/** Canonical manifest URL, so the same addon compares equal in both services. */
export function normalizeAddonUrl(raw) {
  let text = String(raw ?? '').trim();
  if (/^stremio:\/\//i.test(text)) text = `https://${text.slice('stremio://'.length)}`;
  else if (!/^https?:\/\//i.test(text)) text = `https://${text}`;

  // Keep the rest of the string untouched: addon paths often carry encoded configuration.
  const [, origin, path, query] = text.match(/^([^/?#]+:\/\/[^/?#]+)([^?#]*)(\?[^#]*)?/) ?? [];
  if (!origin) return text;
  const trimmed = path.replace(/\/+$/, '');
  return origin.toLowerCase() + (trimmed.endsWith('/manifest.json') ? trimmed : `${trimmed}/manifest.json`) + (query ?? '');
}

/** Addons served by the Stremio desktop app itself; unreachable from any other device. */
export function isLocalAddon(url) {
  try {
    const { hostname } = new URL(url);
    return hostname === 'localhost' || hostname === '[::1]' || hostname.startsWith('127.');
  } catch {
    return false;
  }
}
