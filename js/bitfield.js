// Stremio stores the watched episodes of a series as `{anchorVideoId}:{anchorLength}:{base64(zlib(bits))}`.
// One bit per video, in (season, episode, released) order. The anchor is the last watched video, so the
// bits can be realigned when episodes were added before it. Port of stremio-core's WatchedBitField.

async function pipe(bytes, transform) {
  const stream = new Blob([bytes]).stream().pipeThrough(transform);
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

const fromBase64 = (text) => Uint8Array.from(atob(text), (char) => char.charCodeAt(0));
const toBase64 = (bytes) => btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(''));

const releasedMs = (video) => Date.parse(video.released ?? '') || -Infinity;
const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

export const seasonOf = (video) => (Number.isInteger(video.season) ? video.season : null);
export const episodeOf = (video) => {
  const episode = video.episode ?? video.number;
  return Number.isInteger(episode) ? episode : null;
};

/** Orders videos the way Stremio does when it assigns bits. */
export function sortVideos(videos) {
  // Stremio only treats a video as an episode when it has both numbers.
  const position = (video) => {
    const season = seasonOf(video);
    const episode = episodeOf(video);
    return season === null || episode === null ? [-Infinity, -Infinity] : [season, episode];
  };
  return [...videos].sort((a, b) => {
    const [seasonA, episodeA] = position(a);
    const [seasonB, episodeB] = position(b);
    return compare(seasonA, seasonB) || compare(episodeA, episodeB) || compare(releasedMs(a), releasedMs(b));
  });
}

/** Splits the serialized field. The anchor id may itself contain colons. */
export function parseWatched(serialized) {
  const parts = String(serialized).split(':');
  if (parts.length < 3) return null;
  const data = parts.pop();
  const anchorLength = Number.parseInt(parts.pop(), 10);
  if (!Number.isInteger(anchorLength)) return null;
  return { anchorId: parts.join(':'), anchorLength, data };
}

/** True when no episode is flagged, in which case the anchor carries no meaning. */
export async function isEmptyWatched(serialized) {
  const field = parseWatched(serialized);
  if (!field) return false;
  const bytes = await pipe(fromBase64(field.data), new DecompressionStream('deflate'));
  return bytes.every((byte) => byte === 0);
}

/** Returns one boolean per id, or null when the anchor is not among `videoIds`. */
export async function decodeWatched(serialized, videoIds) {
  const field = parseWatched(serialized);
  if (!field) return null;
  const anchorIndex = videoIds.indexOf(field.anchorId);
  if (anchorIndex === -1) return null;

  const bytes = await pipe(fromBase64(field.data), new DecompressionStream('deflate'));
  const offset = field.anchorLength - anchorIndex - 1;
  return videoIds.map((_, index) => {
    const bit = index + offset;
    return bit >= 0 && bit < bytes.length * 8 && (bytes[bit >> 3] & (1 << (bit & 7))) !== 0;
  });
}

export async function encodeWatched(flags, videoIds) {
  const bytes = new Uint8Array(Math.ceil(videoIds.length / 8));
  flags.forEach((flag, index) => {
    if (flag) bytes[index >> 3] |= 1 << (index & 7);
  });
  const last = Math.max(flags.lastIndexOf(true), 0);
  const packed = await pipe(bytes, new CompressionStream('deflate'));
  return `${videoIds[last] ?? 'undefined'}:${last + 1}:${toBase64(packed)}`;
}
