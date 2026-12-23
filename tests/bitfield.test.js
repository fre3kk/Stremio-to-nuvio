import test from 'node:test';
import assert from 'node:assert/strict';
import { decodeWatched, encodeWatched, isEmptyWatched, sortVideos } from '../js/bitfield.js';

const ids = (count, from = 1) => Array.from({ length: count }, (_, i) => `tt2934286:1:${i + from}`);
// Reference value from stremio-core's own test suite.
const REFERENCE = 'tt2934286:1:5:5:eJyTZwAAAEAAIA==';

test('decodes and re-encodes the stremio-core reference value', async () => {
  const flags = await decodeWatched(REFERENCE, ids(16));
  assert.equal(flags.lastIndexOf(true), 4);
  const again = await encodeWatched(flags, ids(16));
  assert.match(again, /^tt2934286:1:5:5:/);
  assert.deepEqual(await decodeWatched(again, ids(16)), flags);
});

test('realigns when episodes were added before or after', async () => {
  const flags = ids(10).map((_, i) => i === 0 || i === 6);
  const field = await encodeWatched(flags, ids(10));
  const shifted = await decodeWatched(field, ['sp1', 'sp2', ...ids(40)]);
  assert.deepEqual(shifted.flatMap((flag, i) => (flag ? [i] : [])), [2, 8]);
  const trimmed = await decodeWatched(field, ids(9, 2));
  assert.deepEqual(trimmed.flatMap((flag, i) => (flag ? [i] : [])), [5]);
});

test('reports an unknown anchor and an empty field', async () => {
  assert.equal(await decodeWatched(REFERENCE, ['other']), null);
  assert.equal(await isEmptyWatched(REFERENCE), false);
  assert.equal(await isEmptyWatched(await encodeWatched([false, false], ids(2))), true);
});

test('sorts specials first, then by season and episode', () => {
  const sorted = sortVideos([{ id: 'c', season: 2, episode: 1 }, { id: 'b', season: 1, number: 2 }, { id: 'a', season: 0, episode: 9 }]);
  assert.deepEqual(sorted.map((video) => video.id), ['a', 'b', 'c']);
});
