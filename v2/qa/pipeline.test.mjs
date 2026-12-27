import test from 'node:test';
import assert from 'node:assert/strict';
import { summarizeSections } from '../audio/index.mjs';
import { createIndex } from '../catalog/index.mjs';

const model = 'fixture-v1';
const anchor = { artist: 'A', genre: 'rock', listeners: 500000 };
function recording(id, direction, tags = {}) {
  const { vector } = summarizeSections([{ start: 0, end: 10, vector: direction }]);
  return { id, model, vector, ...tags };
}

test('a different artist with closer audio outranks a metadata match', () => {
  const seed = recording('seed', [4, 0], anchor);
  const index = createIndex([
    recording('metadata', [0, 1], anchor),
    recording('acoustic', [3, 4], { artist: 'B', genre: 'jazz', listeners: 2 }),
  ]);
  const hits = index.search({ model, vector: seed.vector, k: 2, exclude: [] });
  assert.deepEqual(hits.map(hit => hit.id), ['acoustic', 'metadata']);
  assert.ok(Math.abs(hits[0].score - 0.6) < 1e-6);
  assert.ok(Math.abs(hits[1].score) < 1e-6);
});

test('exclusions and model isolation apply before the result limit', () => {
  const seed = recording('seed', [1, 0]);
  const index = createIndex([
    seed,
    { ...recording('incompatible', [1, 0]), model: 'fixture-v2' },
    recording('blocked', [1, 0.1]),
    recording('eligible', [1, 1]),
  ]);
  const hits = index.search({ model, vector: seed.vector, k: 1, exclude: ['seed', 'blocked'] });
  assert.deepEqual(hits.map(hit => hit.id), ['eligible']);
});

test('retained sections independently retrieve their strongest matches', () => {
  const summary = summarizeSections([
    { start: 0, end: 10, vector: [1, 0] },
    { start: 10, end: 20, vector: [0, 1] },
  ]);
  const index = createIndex([
    recording('intro', [1, 0]),
    recording('hook', [0, 1]),
    recording('blend', [1, 1]),
  ]);
  const best = vector => index.search({ model, vector, k: 1, exclude: [] })[0].id;
  assert.deepEqual(summary.sections.map(s => [s.start, s.end]), [[0, 10], [10, 20]]);
  assert.deepEqual(summary.sections.map(s => best(s.vector)), ['intro', 'hook']);
  assert.equal(best(summary.vector), 'blend');
});
