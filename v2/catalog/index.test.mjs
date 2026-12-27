import test from 'node:test';
import assert from 'node:assert/strict';
import {createIndex} from './index.mjs';

const row = (id, vector, model = 'm1') => ({id, model, vector});
const query = {model: 'm1', vector: [2, 0]};

test('cosine, stable ties, exclusions and model isolation', () => {
  const v = new Float32Array([4, 0]);
  const index = createIndex([
    row('opposite', [-2, 0]), row('z', v), row('a', [1, 0]),
    row('side', [0, 1]), row('z', [1], 'm2')
  ]);
  v.fill(0);
  assert.deepEqual(index.search(query), [
    {id: 'z', score: 1}, {id: 'a', score: 1}, {id: 'side', score: 0},
    {id: 'opposite', score: -1}
  ]);
  assert.deepEqual(index.search({...query, k: 1}), [{id: 'z', score: 1}]);
  assert.deepEqual(index.search({...query, k: 1, exclude: ['z']}), [{id: 'a', score: 1}]);
  assert.deepEqual(index.search({...query, model: 'unknown'}), []);
  assert.deepEqual(index.search({...query, k: 0}), []);
});

test('bounded retrieval agrees with a full stable sort', () => {
  const records = Array.from({length: 101}, (_, i) => row(i, [i % 11 - 5, 1]));
  const index = createIndex(records);
  const sorted = records.map(({id, vector: [x]}) => ({id, score: x / Math.hypot(x, 1)}))
    .sort((a, b) => b.score - a.score);
  for (const k of [1, 2, 5, 10, 40, 100, 102]) {
    const actual = index.search({...query, k});
    assert.deepEqual(actual.map(r => r.id), sorted.slice(0, k).map(r => r.id));
    actual.forEach((r, i) => assert.ok(Math.abs(r.score - sorted[i].score) < 1e-12));
  }
});

test('reject malformed vectors, conflicting dimensions, duplicate IDs and invalid k', () => {
  const r = row('a', [1, 1]);
  const index = createIndex([r]);
  for (const vector of [[], [0, 0], [NaN, 1], [Infinity, 2], ['1', 1], [1]]) {
    assert.throws(() => index.search({...query, vector}));
    assert.throws(() => createIndex([r, row('b', vector)]));
  }
  assert.throws(() => createIndex([r, r]));
  assert.throws(() => index.search({...query, k: -1}));
});
