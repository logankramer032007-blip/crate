import { summarizeSections } from './index.mjs';

// Six first-order low-pass differences plus the high residual.
// These are overlapping filters, not spectral power estimates.
function measure(samples, rate) {
  const alpha = [80, 160, 320, 640, 1280, 2560].map(f => 1 - Math.exp(-2 * Math.PI * f / rate));
  const state = new Float64Array(alpha.length);
  const bands = Array(7).fill(0);
  const frames = [];
  const hop = Math.round(rate / 50);
  let power = 0, clipped = 0, frame = 0;
  for (let i = 0; i < samples.length; i++) {
    const x = samples[i];
    if (!Number.isFinite(x)) throw new TypeError('Corrupt sample');
    power += x * x;
    frame += x * x;
    if (Math.abs(x) >= 0.999) clipped++;
    if ((i + 1) % hop === 0) {
      frames.push(Math.sqrt(frame / hop));
      frame = 0;
    }
    let previous = 0;
    for (let j = 0; j < alpha.length; j++) {
      state[j] += alpha[j] * (x - state[j]);
      bands[j] += (state[j] - previous) ** 2;
      previous = state[j];
    }
    bands[6] += (x - previous) ** 2;
  }
  const rms = Math.sqrt(power / samples.length);
  if (rms < 0.0001) return null;
  const onset = frames.slice(1).map((x, i) => Math.max(0, x - frames[i] - rms * 0.1));
  const norm = onset.reduce((sum, x) => sum + x * x, 0);
  const rhythm = [];
  if (frames.length >= 150 && norm > rms ** 2) {
    for (let lag = 10; lag <= 50; lag++) {
      let sum = 0;
      for (let i = lag; i < onset.length; i++) sum += onset[i] * onset[i - lag];
      rhythm.push(sum / norm);
    }
  }
  const active = frames.filter(x => x > rms * 0.1).length / (frames.length || 1);
  const clipping = clipped / samples.length;
  const quality = active * Math.min(1, rms / 0.01) * Math.max(0, 1 - clipping * 4);
  if (!quality) return null;
  const total = bands.reduce((a, b) => a + b);
  return { quality, features: { rms, clipping, active, rhythm, production: bands.map(x => Math.sqrt(x / total)) } };
}

function cosine(a, b) {
  return a.reduce((sum, x, i) => sum + x * b[i], 0) / (Math.hypot(...a) * Math.hypot(...b));
}

/**
 * Average equal-length channels into new mono samples. When the average falls more than 10 dB
 * below the loudest channel (R = -L, for example) return a copy of that channel instead.
 * The choice covers the whole recording, so brief or bass-only cancellation can remain.
 */
export function downmix(channels) {
  if (!Array.isArray(channels) || !channels.length || channels.some(c =>
      !(c instanceof Float32Array) || !c.length || c.length !== channels[0].length)) {
    throw new TypeError('Expected equal-length float channels');
  }
  const mono = new Float32Array(channels[0].length);
  const powers = channels.map(() => 0);
  let power = 0;
  for (let i = 0; i < mono.length; i++) {
    let sum = 0;
    for (let c = 0; c < channels.length; c++) {
      const x = channels[c][i];
      if (!Number.isFinite(x)) throw new TypeError('Corrupt sample');
      sum += x;
      powers[c] += x * x;
    }
    mono[i] = sum / channels.length;
    power += mono[i] ** 2;
  }
  const loudest = Math.max(...powers);
  return power < loudest * 0.1 ? channels[powers.indexOf(loudest)].slice() : mono;
}

// The caller owns permission checks, decoding, downmix and resampling.
// The adapter model key must include the exact checkpoint and preprocessing.
export async function analyzePCM(samples, rate, { signal, onProgress, adapter } = {}) {
  if (!(samples instanceof Float32Array) || !samples.length ||
      !Number.isInteger(rate) || rate < 8000 || rate > 192000) throw new TypeError('Expected mono float PCM and sample rate');
  if (adapter !== undefined && (adapter?.sampleRate !== rate || typeof adapter.embed !== 'function' ||
      typeof adapter.model !== 'string' || !adapter.model.trim())) throw new TypeError('Invalid adapter or sample rate');
  const width = Math.min(samples.length, rate * 10);
  const span = samples.length - width;
  const count = Math.min(48, 1 + Math.round(span / (rate * 5)));
  const sections = [];
  let covered = 0, lastEnd = 0;
  for (let i = 0; i < count; i++) {
    await new Promise(resolve => setTimeout(resolve, 0));
    signal?.throwIfAborted();
    const offset = Math.round(span * i / (count - 1 || 1));
    const chunk = samples.subarray(offset, offset + width);
    const measured = measure(chunk, rate);
    if (measured) {
      const { production, rhythm } = measured.features;
      const vector = adapter ? await adapter.embed(chunk.slice(), signal)
        : [...production, ...Array.from({ length: 41 }, (_, j) => (rhythm[j] ?? 0) * 0.5)];
      signal?.throwIfAborted();
      const start = offset / rate, end = (offset + width) / rate;
      covered += end - Math.max(lastEnd, start);
      lastEnd = end;
      sections.push({ start, end, vector, ...measured });
    }
    onProgress?.((i + 1) / count);
    signal?.throwIfAborted();
  }
  if (!sections.length) throw new RangeError('No usable audio windows');
  const result = summarizeSections(sections);
  const quality = sections.reduce((sum, s) => sum + s.quality, 0) / sections.length;
  const distinct = sections.filter((s, i) => !sections.slice(0, i).some(p =>
    cosine(s.features.production, p.features.production) > 0.98)).length;
  const confidence = quality * Math.min(1, covered / 30) * (0.7 + 0.1 * Math.min(3, distinct));
  const model = pcmModel(rate, adapter);
  for (const section of result.sections) section.model = model;
  return { model, ...result, confidence };
}

export function pcmModel(rate, adapter) {
  return JSON.stringify(['mono-window-v1', rate, adapter?.model ?? null]);
}

function asRecord(input) {
  if (input.sections) return input;
  return { model: input.model, sections: [input],
    confidence: input.quality * Math.min(1, (input.end - input.start) / 10) };
}

export function compareFeatures(left, right) {
  const a = asRecord(left), b = asRecord(right);
  if (a.model !== b.model) throw new RangeError('Incompatible audio models');
  const result = {};
  for (const name of ['production', 'rhythm']) {
    function average(record) {
      const sum = Array(name === 'production' ? 7 : 41).fill(0);
      for (const section of record.sections) {
        section.features[name].forEach((x, i) => { sum[i] += x * section.quality; });
      }
      return sum;
    }
    // Windows without this evidence lower its confidence, weighted like the averages above.
    function share(record) {
      let held = 0, total = 0;
      for (const { features, quality } of record.sections) {
        total += quality;
        if (features[name].length) held += quality;
      }
      return held / total;
    }
    const score = cosine(average(a), average(b));
    if (Number.isFinite(score)) result[name] = {
      score: Math.min(1, score), confidence: Math.min(a.confidence * share(a), b.confidence * share(b)), source: 'measured',
    };
  }
  return result;
}
