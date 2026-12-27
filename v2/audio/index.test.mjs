import test from 'node:test';
import assert from 'node:assert/strict';
import { summarizeSections } from './index.mjs';

const first = { start: 0, end: 10, vector: new Float32Array([3, 0]) };

test('weights unit vectors by quality and preserves independent sections', () => {
  const input = [
    first,
    { start: 9, end: 19, vector: [0, 80], quality: 0.75, label: 'hook' },
    { start: 20, end: 28, vector: [-4, 0], quality: 0 },
  ];
  const snapshot = structuredClone(input);
  const result = summarizeSections(input);
  assert.deepEqual(input, snapshot);
  assert.deepEqual(result.vector, [0.8, 0.6]);
  assert.deepEqual(result.sections, [
    { ...first, vector: [1, 0], quality: 1 },
    { ...input[1], vector: [0, 1] },
    { ...input[2], vector: [-1, 0] },
  ]);
});

test('handles extreme finite magnitudes and 512-dimensional inputs', () => {
  for (const magnitude of [Number.MIN_VALUE, Number.MAX_VALUE]) {
    const vector = new Float64Array(512).fill(magnitude);
    const result = summarizeSections([{ ...first, vector }]);
    assert.ok(Math.abs(Math.hypot(...result.vector) - 1) < 1e-12);
  }
});

test('rejects invalid sections, timing, quality and embeddings', () => {
  for (const value of [null, {}, [], [null], Array(1)]) {
    assert.throws(() => summarizeSections(value));
  }
  for (const patch of [
    { start: -1 }, { start: 10 }, { end: Infinity }, { end: '12' },
    ...[-1, 1.1, NaN, '1', null].map(quality => ({ quality })),
    ...[null, [], [0, 0], [1], [1, NaN], [Infinity, 1], ['1', 0], Array(2)]
      .map(vector => ({ vector })),
  ]) {
    assert.throws(() => summarizeSections([first, { ...first, ...patch }]), /Section 1/);
  }
});

test('rejects aggregates with no direction', () => {
  assert.throws(() => summarizeSections([{ ...first, quality: 0 }]), /Aggregate/);
  assert.throws(() => summarizeSections([first, { ...first, vector: [-1, 0] }]), /Aggregate/);
});
