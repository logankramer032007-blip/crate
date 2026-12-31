// Scale first to avoid overflow or underflow in the sum of squares.
function normalize(input, dimension, label) {
  if (!(Array.isArray(input) || ArrayBuffer.isView(input)) || !input.length) {
    throw new TypeError(`${label} must be a nonempty numeric array`);
  }
  if (dimension !== undefined && input.length !== dimension) {
    throw new RangeError(`${label} has inconsistent dimensions`);
  }
  const values = Array.from(input);
  let peak = 0;
  for (const value of values) {
    if (!Number.isFinite(value)) throw new TypeError(`${label} contains a nonfinite or nonnumeric value`);
    peak = Math.max(peak, Math.abs(value));
  }
  if (!peak) throw new RangeError(`${label} cannot be a zero vector`);
  let squares = 0;
  for (let i = 0; i < values.length; i++) {
    values[i] /= peak;
    squares += values[i] ** 2;
  }
  const length = Math.sqrt(squares);
  return values.map(value => value / length);
}

/**
 * Combine fixed-window embeddings from the same model. Times are in seconds.
 * Keep input order and overlapping windows. Quality weights the global direction
 * only. A zero-quality window is retained for inspection and contributes no vote.
 * Returns plain arrays suitable for JSON or structured cloning.
 */
export function summarizeSections(sections) {
  if (!Array.isArray(sections) || !sections.length) {
    throw new TypeError('Expected a nonempty array of sections');
  }
  let sum;
  const normalized = [];
  for (const [i, section] of sections.entries()) {
    const { start, end, vector, quality = 1 } = section ?? {};
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start) {
      throw new RangeError(`Section ${i} requires finite times with 0 <= start < end`);
    }
    if (!Number.isFinite(quality) || quality < 0 || quality > 1) {
      throw new RangeError(`Section ${i} quality must be between 0 and 1`);
    }
    const unit = normalize(vector, sum?.length, `Section ${i} vector`);
    sum ??= new Float64Array(unit.length);
    for (let k = 0; k < unit.length; k++) sum[k] += quality * unit[k];
    normalized.push({ ...section, vector: unit, quality });
  }
  return { vector: normalize(sum, sum.length, 'Aggregate'), sections: normalized };
}

/**
 * Proposed opt-in audio reply. Each window uses the decoded mono sample clock,
 * actual unpadded sample count and linear RMS measured before preprocessing.
 * Suppress digital silence only. Leave the legacy embedding untouched.
 */
export function summarizeWorkerResult({ sampleRate, windows }) {
  if (!Number.isSafeInteger(sampleRate) || sampleRate <= 0 || !Array.isArray(windows)) {
    throw new TypeError('Expected a positive integer sample rate and worker windows');
  }
  const sections = [];
  for (const [i, window] of windows.entries()) {
    const { startSample, sampleCount, rms, embedding } = window ?? {};
    if (!Number.isSafeInteger(startSample) || startSample < 0 ||
        !Number.isSafeInteger(sampleCount) || sampleCount <= 0 ||
        !Number.isSafeInteger(startSample + sampleCount) ||
        !Number.isFinite(rms) || rms < 0) {
      throw new RangeError(`Invalid worker window ${i}`);
    }
    if (rms === 0) continue;
    sections.push({
      start: startSample / sampleRate,
      end: (startSample + sampleCount) / sampleRate,
      vector: embedding,
    });
  }
  if (!sections.length) throw new RangeError('No audible windows');
  return summarizeSections(sections);
}
