// Signal measurements from decoded mono PCM. See DESCRIPTORS.md for meaning and limits.
// Thresholds were set on synthetic signals and are not calibrated against listeners.

export const DESCRIPTOR_VERSION = 'descriptors-v1';

// Shared analysis ceiling, so 24, 44.1 and 48 kHz decodes of a recording are comparable.
const CEILING = 12000;
const BAND_EDGES = [30, 80, 200, 500, 1200, 2500, 5000, 8000, CEILING];
const FRAMES_PER_SECOND = 100;
const MIN_BPM = 45, MAX_BPM = 210;
// Estimates that need interpretation never claim full confidence, even on ideal signals.
const CERTAINTY = 0.9;
// Relative keys share every note, and pitch-class totals cannot hear which chord is home.
const KEY_CERTAINTY = 0.7;
// Temperley's revision of the Krumhansl-Schmuckler key profiles, starting at the tonic.
const PROFILES = {
  major: [5, 2, 3.5, 2, 4.5, 4, 2, 4.5, 2, 3.5, 1.5, 4],
  minor: [5, 2, 3.5, 4.5, 2, 4, 2, 4.5, 3.5, 2, 1.5, 4],
};
const KEYS = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

const clamp = (x, low = 0, high = 1) => Math.min(high, Math.max(low, x));
const mean = values => values.reduce((sum, x) => sum + x, 0) / values.length;
const decibels = ratio => 20 * Math.log10(Math.max(ratio, 1e-9));
function percentile(values, p) {
  const sorted = Float64Array.from(values).sort();
  return sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];
}
function correlation(a, b) {
  const ma = mean(a), mb = mean(b);
  let ab = 0, aa = 0, bb = 0;
  for (let i = 0; i < a.length; i++) {
    ab += (a[i] - ma) * (b[i] - mb);
    aa += (a[i] - ma) ** 2;
    bb += (b[i] - mb) ** 2;
  }
  return aa > 1e-12 && bb > 1e-12 ? ab / Math.sqrt(aa * bb) : 0;
}

/** In-place radix-2 complex FFT. Returns transform(re, im) for one fixed size. */
export function createFFT(size) {
  if (!Number.isInteger(size) || size < 2 || size & (size - 1)) throw new RangeError('FFT size must be a power of two');
  const bits = Math.log2(size);
  const reversed = new Uint32Array(size);
  for (let i = 0; i < size; i++) reversed[i] = (reversed[i >> 1] >> 1) | ((i & 1) << (bits - 1));
  const cos = new Float64Array(size / 2), sin = new Float64Array(size / 2);
  for (let i = 0; i < size / 2; i++) {
    cos[i] = Math.cos(2 * Math.PI * i / size);
    sin[i] = -Math.sin(2 * Math.PI * i / size);
  }
  return (re, im) => {
    for (let i = 0; i < size; i++) {
      const j = reversed[i];
      if (j > i) {
        let t = re[i]; re[i] = re[j]; re[j] = t;
        t = im[i]; im[i] = im[j]; im[j] = t;
      }
    }
    for (let half = 1; half < size; half *= 2) {
      const step = size / half / 2;
      for (let start = 0; start < size; start += 2 * half) {
        for (let k = 0; k < half; k++) {
          const a = start + k, b = a + half, c = cos[k * step], s = sin[k * step];
          const x = re[b] * c - im[b] * s, y = re[b] * s + im[b] * c;
          re[b] = re[a] - x; im[b] = im[a] - y;
          re[a] += x; im[a] += y;
        }
      }
    }
  };
}

// Power spectra of Hann frames centred on `centre(i)`. Two real frames share each FFT.
// The callback's array is reused between calls.
async function eachSpectrum(samples, size, count, centre, { offset, gain, pause }, visit) {
  const transform = createFFT(size);
  const window = Float64Array.from({ length: size }, (_, i) => (0.5 - 0.5 * Math.cos(2 * Math.PI * i / size)) * gain);
  const re = new Float64Array(size), im = new Float64Array(size), power = new Float64Array(size / 2);
  function load(target, frame) {
    const start = Math.round(centre(frame)) - size / 2;
    for (let i = 0; i < size; i++) {
      const j = start + i;
      target[i] = j >= 0 && j < samples.length ? (samples[j] - offset) * window[i] : 0;
    }
  }
  for (let frame = 0; frame < count; frame += 2) {
    if (frame % 32 === 0) await pause();
    const paired = frame + 1 < count;
    load(re, frame);
    if (paired) load(im, frame + 1); else im.fill(0);
    transform(re, im);
    for (let second = 0; second <= (paired ? 1 : 0); second++) {
      power[0] = 0;
      for (let k = 1; k < size / 2; k++) {
        const j = size - k;
        const x = second ? im[k] + im[j] : re[k] + re[j];
        const y = second ? re[j] - re[k] : im[k] - im[j];
        power[k] = (x * x + y * y) / 4;
      }
      visit(power, frame + second);
    }
  }
}

const powerOfTwo = samples => 2 ** Math.round(Math.log2(samples));

// Yield by elapsed time so an abort message can reach a worker during analysis.
function createPause(signal) {
  let last = performance.now();
  return async () => {
    signal?.throwIfAborted();
    if (performance.now() - last < 25) return;
    await new Promise(resolve => setTimeout(resolve, 0));
    signal?.throwIfAborted();
    last = performance.now();
  };
}

// Validate, then locate audible audio, edge fades and flat-topped (clipped) runs.
async function survey(samples, rate, pause) {
  const hop = Math.round(rate / FRAMES_PER_SECOND);
  const chunk = rate * 5;
  let sum = 0, peak = 0, clipped = 0;
  for (let begin = 0; begin < samples.length; begin += chunk) {
    await pause();
    for (let i = begin, end = Math.min(samples.length, begin + chunk); i < end; i++) {
      const x = samples[i];
      if (!Number.isFinite(x)) throw new TypeError('Corrupt sample');
      sum += x;
      if (Math.abs(x) > peak) peak = Math.abs(x);
    }
  }
  const offset = sum / samples.length;
  const levels = new Float64Array(Math.ceil(samples.length / hop));
  let run = 1;
  for (let f = 0; f < levels.length; f++) {
    if (f % 512 === 0) await pause();
    const begin = f * hop, end = Math.min(samples.length, begin + hop);
    let power = 0;
    for (let i = begin; i < end; i++) {
      const x = samples[i];
      power += (x - offset) ** 2;
      if (i && Math.abs(x) >= 0.98 * peak && Math.abs(x - samples[i - 1]) <= 1e-5) {
        run++;
        if (run === 3) clipped += 3; else if (run > 3) clipped++;
      } else run = 1;
    }
    levels[f] = Math.sqrt(power / (end - begin));
  }
  // Sparse clicks can leave the 95th percentile at zero.
  const loud = percentile(levels, 0.95) || levels.reduce((a, b) => Math.max(a, b), 0);
  const threshold = Math.max(1e-4, loud * 0.003);
  let first = 0, last = levels.length;
  while (first < last && levels[first] <= threshold) first++;
  while (last > first && levels[last - 1] <= threshold) last--;
  if (first === last) return null;

  let from = first, to = last;
  const body = percentile(levels.subarray(first, last), 0.75);
  const longest = Math.min(15 * FRAMES_PER_SECOND, Math.floor((last - first) / 4));
  const fadeIn = fadeLength(i => levels[first + i], longest, body);
  const fadeOut = fadeLength(i => levels[last - 1 - i], longest, body);
  from += fadeIn;
  to -= fadeOut;
  let power = 0, active = 0;
  for (let f = from; f < to; f++) {
    power += levels[f] ** 2;
    if (levels[f] > threshold) active++;
  }
  return { hop, offset, levels, threshold, from, to, rms: Math.sqrt(power / (to - from)),
    seconds: (to - from) * hop / rate, active: active * hop / rate, clipping: clipped / samples.length,
    fadeIn: fadeIn * hop / rate, fadeOut: fadeOut * hop / rate, first, last };
}

// Frames in a steady rise from near silence (25 dB under the body). Half-second steps.
function fadeLength(level, longest, body) {
  const width = FRAMES_PER_SECOND / 2;
  const steps = [];
  for (let i = 0; (i + 1) * width <= longest; i++) {
    let power = 0;
    for (let j = 0; j < width; j++) power += level(i * width + j) ** 2;
    steps.push(decibels(Math.sqrt(power / width) / (body || 1)));
  }
  if (!steps.length || steps[0] > -25) return 0;
  let n = 0;
  while (n + 1 < steps.length && steps[n] < -1.5 && steps[n + 1] > steps[n] - 0.5) {
    if (steps[n + 1] - steps[n] > 15) return 0; // an abrupt entry, not a fade
    n++;
  }
  return n >= 4 && steps[n] > -6 ? n * width : 0;
}

function bandLimits(size, rate, edges) {
  const top = Math.min(size / 2 - 1, Math.floor(CEILING * size / rate));
  return edges.map(f => clamp(Math.round(f * size / rate), 1, top + 1));
}

function measureTempo(onsets, frameRate, seconds) {
  if (seconds < 4) return null;
  // Remove the local average, then smooth by about 30 ms to tolerate timing between frames.
  const reach = Math.round(frameRate / 2), n = onsets.length;
  const total = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) total[i + 1] = total[i] + onsets[i];
  const flux = new Float64Array(n), smooth = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const a = Math.max(0, i - reach), b = Math.min(n, i + reach + 1);
    flux[i] = Math.max(0, onsets[i] - (total[b] - total[a]) / (b - a));
  }
  for (let i = 0; i < n; i++) smooth[i] = (flux[i - 1] ?? 0) / 4 + flux[i] / 2 + (flux[i + 1] ?? 0) / 4;
  if (percentile(smooth, 0.995) < 0.08) return null; // no attacks, only analysis ripple

  const width = Math.min(n, Math.round(12 * frameRate));
  const maxLag = Math.min(Math.round(4 * 60 / MIN_BPM * frameRate) + 4, Math.floor(width * 0.6));
  const count = 1 + Math.ceil((n - width) / (width / 2));
  const curves = [];
  for (let w = 0; w < count; w++) {
    const start = Math.round((n - width) * w / Math.max(1, count - 1));
    const part = smooth.subarray(start, start + width);
    const average = mean(part);
    const x = part.map(v => v - average);
    let zero = 0;
    for (const v of x) zero += v * v;
    if (!(zero > 1e-9)) continue;
    const curve = new Float64Array(maxLag + 1);
    for (let lag = 1; lag <= maxLag; lag++) {
      let sum = 0;
      for (let i = lag; i < width; i++) sum += x[i] * x[i - lag];
      curve[lag] = sum / zero * width / (width - lag);
    }
    curves.push({ start, curve });
  }
  if (!curves.length) return null;

  function pick(curve) {
    const at = lag => {
      const i = Math.floor(lag);
      return i + 1 > maxLag ? null : curve[i] + (lag - i) * (curve[i + 1] - curve[i]);
    };
    function strength(bpm) {
      let sum = 0, mass = 0;
      for (let k = 1; k <= 4; k++) {
        const value = at(k * 60 * frameRate / bpm);
        if (value === null) break;
        sum += (k === 1 ? 2 : 1) * value;
        mass += k === 1 ? 2 : 1;
      }
      return mass >= 3 ? sum / mass : 0;
    }
    let best = 0, bpm = 0;
    for (let candidate = MIN_BPM; candidate <= MAX_BPM; candidate *= 1.004) {
      // Broad preference for a middle octave. It settles ties and cannot prove the felt beat.
      const score = strength(candidate) * Math.exp(-0.5 * (Math.log2(candidate / 115) / 1.2) ** 2);
      if (score > best) { best = score; bpm = candidate; }
    }
    if (!bpm) return null;
    // If the faster pulse is just as strong, no accent supports the slower reading.
    if (bpm * 2 <= MAX_BPM && strength(bpm * 2) >= 0.9 * strength(bpm)) bpm *= 2;
    // Refine against successively longer lags.
    const salience = strength(bpm);
    let lag = 60 * frameRate / bpm;
    for (let k = 1; k * lag + 3 < maxLag && k <= 8; k++) {
      const centre = Math.round(k * lag);
      let top = centre;
      for (let i = Math.max(2, centre - 2); i <= centre + 2; i++) if (curve[i] > curve[top]) top = i;
      if (curve[top] < 0.5 * salience) continue;
      const [a, b, c] = [curve[top - 1], curve[top], curve[top + 1]];
      const bend = a - 2 * b + c;
      lag = (top + (bend < 0 ? clamp(0.5 * (a - c) / bend, -0.5, 0.5) : 0)) / k;
    }
    return { bpm: 60 * frameRate / lag, salience };
  }

  const combined = new Float64Array(maxLag + 1);
  for (const { curve } of curves) for (let i = 0; i <= maxLag; i++) combined[i] += curve[i] / curves.length;
  const local = curves.map(({ start, curve }) => ({ start: start / frameRate, ...pick(curve) }));
  const overall = pick(combined);
  if (!overall) return null;
  const related = (a, b) => {
    const octaves = Math.log2(a / b);
    return Math.abs(octaves - Math.round(octaves)) < 0.045;
  };
  const clear = local.filter(x => x.salience >= 0.15);
  const agreeing = clear.filter(x => related(x.bpm, overall.bpm));
  if (overall.salience < 0.12 || !agreeing.length) return null;
  // Windows without a pulse count against it, so a brief beat cannot speak for a whole recording.
  const stability = agreeing.length / count;
  const salience = mean(agreeing.map(x => x.salience));

  // Runs of at least two windows that disagree by more than an octave relation.
  const segments = [];
  for (const x of clear) {
    const run = segments.at(-1);
    if (run && related(x.bpm, run.bpm)) { run.end = x.start + width / frameRate; run.windows++; }
    else segments.push({ start: x.start, end: x.start + width / frameRate, bpm: x.bpm, windows: 1 });
  }
  const sustained = segments.filter(x => x.windows > 1);
  const { bpm } = overall;
  return {
    bpm, alternates: [bpm / 2, bpm * 2].filter(x => x >= 30 && x <= 300),
    confidence: CERTAINTY * clamp(salience * 1.25) * stability * clamp(seconds / 12),
    stability,
    segments: sustained.length > 1 ? sustained.map(({ start, end, bpm }) => ({ start, end, bpm })) : [],
  };
}

// Interpolated spectral peaks that stand well above their neighbourhood.
function tonalPeaks(power, size, rate) {
  const low = Math.ceil(100 * size / rate), high = Math.min(size / 2 - 14, Math.floor(2000 * size / rate));
  const magnitude = new Float64Array(high + 14);
  for (let k = Math.max(1, low - 13); k < magnitude.length; k++) magnitude[k] = Math.sqrt(power[k]);
  let around = 0, all = 0, tonal = 0;
  for (let k = low - 12; k <= low + 12; k++) around += magnitude[Math.max(0, k)];
  const peaks = [];
  for (let k = low; k < high; k++) {
    const m = magnitude[k];
    all += power[k];
    if (m > magnitude[k - 1] && m >= magnitude[k + 1] && m > 4 * around / 25) {
      const a = Math.log(magnitude[k - 1] + 1e-12), b = Math.log(m + 1e-12), c = Math.log(magnitude[k + 1] + 1e-12);
      const bend = a - 2 * b + c;
      const bin = k + (bend < 0 ? clamp(0.5 * (a - c) / bend, -0.5, 0.5) : 0);
      peaks.push({ pitch: 69 + 12 * Math.log2(bin * rate / size / 440), m });
      tonal += power[k - 1] + power[k] + power[k + 1];
    }
    around += magnitude[k + 13] - magnitude[Math.max(0, k - 12)];
  }
  const strongest = peaks.reduce((max, p) => Math.max(max, p.m), 0);
  return { peaks: peaks.filter(p => p.m > strongest * 0.05), share: all > 1e-9 ? Math.min(1, tonal / all) : 0 };
}

function chromaOf(peaks, tuning) {
  const chroma = new Float64Array(12);
  for (const { pitch, m } of peaks) {
    const position = pitch - tuning, note = Math.round(position);
    // Compression limits one loud note. Higher partials count for less.
    chroma[((note % 12) + 12) % 12] += Math.sqrt(m) * Math.cos(Math.PI * (position - note)) ** 2 *
      2 ** (-Math.max(0, position - 60) / 18);
  }
  const top = Math.max(...chroma);
  return top > 0 ? chroma.map(x => x / top) : chroma;
}

function keyScores(chroma) {
  const scores = [];
  for (const [mode, profile] of Object.entries(PROFILES)) {
    for (let tonic = 0; tonic < 12; tonic++) {
      scores.push({ tonic, mode, score: correlation(chroma, profile.map((_, i) => profile[(i - tonic + 12) % 12])) });
    }
  }
  return scores.sort((a, b) => b.score - a.score);
}

function measureHarmony(frames, tuning, seconds, clipping) {
  const audible = frames.filter(f => f.audible);
  const used = audible.filter(f => f.share >= 0.15 && f.peaks.length);
  if (seconds < 1 || !used.length || used.length < audible.length * 0.1) return null;
  const sum = Array(12).fill(0);
  for (const { chroma, share } of used) for (let i = 0; i < 12; i++) sum[i] += chroma[i] * share;
  const mass = sum.reduce((a, b) => a + b);
  const chroma = sum.map(x => x / mass);
  const evidence = CERTAINTY * (1 - clipping) * used.length / audible.length * clamp(mean(used.map(f => f.share)) * 1.5) * clamp(seconds / 15);
  const scores = keyScores(chroma);
  const [best, next] = scores;
  // Several pitch classes are needed before any key can be argued.
  const notes = chroma.filter(x => x > 0.25 * Math.max(...chroma)).length;
  const contrast = Math.sqrt(mean(chroma.map(x => (x * 12 - 1) ** 2)));
  const argued = notes >= 3 && contrast >= 0.3
    ? KEY_CERTAINTY * evidence * clamp((best.score - 0.5) / 0.4) * clamp((best.score - next.score) / 0.15) * clamp(notes / 6) : 0;
  // Withhold a key that the evidence barely separates from the runner-up.
  const known = argued >= 0.15;
  return {
    chroma, key: known ? KEYS[best.tonic] : null, mode: known ? best.mode : null,
    confidence: evidence, keyConfidence: known ? argued : 0, tuningCents: tuning * 100,
    candidates: scores.slice(0, 3).map(({ tonic, mode, score }) => ({ key: KEYS[tonic], mode, score })),
  };
}

function measureTimbre(spectrum, size, rate, active, clipping) {
  const limits = bandLimits(size, rate, BAND_EDGES);
  const low = limits[0], high = limits.at(-1);
  let total = 0, weighted = 0, logs = 0;
  for (let k = low; k < high; k++) {
    total += spectrum[k];
    weighted += spectrum[k] * k;
    logs += Math.log(spectrum[k] + 1e-15);
  }
  const confidence = clamp(active / 10) * clamp(1 - 2 * clipping);
  if (!(total > 0) || active < 0.2 || !confidence) return null;
  let cumulative = 0, rolloff = low;
  while (rolloff < high - 1 && (cumulative += spectrum[rolloff]) < 0.85 * total) rolloff++;
  const bands = BAND_EDGES.slice(1).map((_, b) => {
    let sum = 0;
    for (let k = limits[b]; k < limits[b + 1]; k++) sum += spectrum[k];
    return sum / total;
  });
  return {
    centroid: weighted / total * rate / size, rolloff: rolloff * rate / size,
    flatness: clamp(Math.exp(logs / (high - low)) / (total / (high - low))), bands,
    confidence, bandwidth: Math.min(CEILING, rate / 2),
  };
}

function measureDynamics(samples, { hop, offset, levels, threshold, from, to, rms, seconds, clipping }) {
  let peak = 0;
  for (let i = from * hop, end = Math.min(samples.length, to * hop); i < end; i++) {
    peak = Math.max(peak, Math.abs(samples[i] - offset));
  }
  const confidence = clamp(seconds / 10) * clamp(1 - 4 * clipping);
  if (!confidence || seconds < 0.4) return null;
  // Spread of three-second levels, 10th to 95th percentile, ignoring passages 20 dB under the mean.
  // Shaped like EBU loudness range but without its frequency weighting.
  const short = [];
  const width = 3 * FRAMES_PER_SECOND;
  for (let f = from; f + width <= to; f += FRAMES_PER_SECOND) {
    let power = 0;
    for (let i = f; i < f + width; i++) power += levels[i] ** 2;
    const level = Math.sqrt(power / width);
    if (level > Math.max(threshold, rms / 10)) short.push(decibels(level));
  }
  return { rms, crest: decibels(peak / rms),
    range: short.length >= 8 ? percentile(short, 0.95) - percentile(short, 0.1) : null, confidence };
}

async function measureStructure(frames, stepSeconds, info, pause) {
  const { levels, from, to, seconds } = info;
  if (seconds < 8) return null;
  const energy = Array.from({ length: 16 }, (_, b) => {
    const start = from + Math.floor((to - from) * b / 16), end = from + Math.floor((to - from) * (b + 1) / 16);
    let power = 0;
    for (let f = start; f < end; f++) power += levels[f] ** 2;
    return Math.sqrt(power / (end - start));
  });
  const top = Math.max(...energy);
  return { energy: energy.map(x => x / top), repetition: await measureRepetition(frames, stepSeconds, pause),
    confidence: clamp(seconds / 60) };
}

// Average best match of each four-second passage with a passage that does not overlap it.
// The recording's own average is removed, so a constant texture is not counted as repetition.
async function measureRepetition(frames, stepSeconds, pause) {
  const group = Math.max(1, Math.ceil(frames.length / 1500));
  const n = Math.floor(frames.length / group);
  const block = Math.max(4, Math.round(4 / (stepSeconds * group)));
  if (n < 3 * block) return null;
  const width = 12 + BAND_EDGES.length - 1;
  const x = new Float32Array(n * width);
  for (let i = 0; i < n * group; i++) {
    const { chroma, bands, share } = frames[i], row = Math.floor(i / group) * width;
    for (let d = 0; d < 12; d++) x[row + d] += chroma[d] * share / group;
    for (let d = 12; d < width; d++) x[row + d] += bands[d - 12] / group;
  }
  let informative = false;
  // Spread floors keep measurement noise in a steady signal from being scaled up into structure.
  for (const [a, b, floor] of [[0, 12, 0.05], [12, width, 0.05]]) {
    let variance = 0;
    for (let d = a; d < b; d++) {
      let average = 0;
      for (let i = 0; i < n; i++) average += x[i * width + d] / n;
      for (let i = 0; i < n; i++) variance += (x[i * width + d] -= average) ** 2 / n;
    }
    const spread = Math.sqrt(variance / (b - a));
    const scale = spread > floor ? 1 / spread : 0;
    if (scale) informative = true;
    for (let i = 0; i < n; i++) for (let d = a; d < b; d++) x[i * width + d] *= scale / Math.sqrt(b - a);
  }
  if (!informative) return null;
  const energy = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) {
    let sum = 0;
    for (let d = 0; d < width; d++) sum += x[i * width + d] ** 2;
    energy[i + 1] = energy[i] + sum;
  }
  const count = n - block + 1;
  const best = new Float64Array(count);
  const running = new Float64Array(n + 1);
  for (let lag = block; lag < count; lag++) {
    if (lag % 16 === 0) await pause();
    for (let i = 0; i + lag < n; i++) {
      let dot = 0;
      for (let d = 0, a = i * width, b = (i + lag) * width; d < width; d++) dot += x[a + d] * x[b + d];
      running[i + 1] = running[i] + dot;
    }
    for (let i = 0; i + lag < count; i++) {
      const j = i + lag;
      const scale = Math.sqrt((energy[i + block] - energy[i]) * (energy[j + block] - energy[j]));
      const score = scale > 1e-9 ? (running[i + block] - running[i]) / scale : 0;
      if (score > best[i]) best[i] = score;
      if (score > best[j]) best[j] = score;
    }
  }
  return clamp(mean(best));
}

/**
 * Describe decoded mono PCM. Async so a worker can receive an abort during analysis.
 * Rejects on malformed or nonfinite input and on abort. Silence resolves with every group null.
 * The caller owns permission checks, decoding and downmixing. The result is plain JSON data.
 */
export async function describePCM(samples, rate, { signal } = {}) {
  if (!(samples instanceof Float32Array) || !samples.length ||
      !Number.isInteger(rate) || rate < 8000 || rate > 192000) throw new TypeError('Expected mono float PCM and sample rate');
  const pause = createPause(signal);
  const info = await survey(samples, rate, pause);
  const result = { version: DESCRIPTOR_VERSION, confidence: 0, duration: samples.length / rate,
    tempo: null, harmony: null, timbre: null, dynamics: null, structure: null,
    quality: { audible: 0, silence: 1, clipping: 0, fadeIn: 0, fadeOut: 0 } };
  if (!info) return result;
  const { hop, offset, levels, threshold, from, to, rms, seconds, active, clipping } = info;
  const source = { offset, gain: 1 / rms, pause };

  // Short frames: onset strength and the average spectrum.
  const size = powerOfTwo(rate * 0.0427);
  const edges = bandLimits(size, rate, Array.from({ length: 25 }, (_, i) => 40 * (CEILING / 40) ** (i / 24)));
  const scale = 1 / (size * size / 16);
  const onsets = new Float64Array(to - from);
  const spectrum = new Float64Array(size / 2);
  let previous = new Float64Array(24), current = new Float64Array(24);
  await eachSpectrum(samples, size, onsets.length, i => (from + i + 0.5) * hop, source, (power, i) => {
    let total = 0, rise = 0;
    for (let b = 0; b < 24; b++) {
      let sum = 0;
      for (let k = edges[b]; k < edges[b + 1]; k++) sum += power[k];
      total += sum;
      current[b] = Math.log10(1 + 1000 * sum * scale);
      if (i) rise += Math.max(0, current[b] - previous[b]);
    }
    onsets[i] = rise / 24;
    [previous, current] = [current, previous];
    // Weight by amplitude: loud passages lead without erasing quieter ones, and gaps add little.
    if (levels[from + i] > threshold && total > 0) {
      const weight = 1 / Math.sqrt(total);
      for (let k = 1; k < size / 2; k++) spectrum[k] += power[k] * weight;
    }
  });

  // Long frames: pitch classes and coarse balance for repetition.
  const longSize = powerOfTwo(rate * 0.341), longHop = longSize / 2;
  const limits = bandLimits(longSize, rate, BAND_EDGES);
  const longScale = 1 / (longSize * longSize / 16);
  const begin = from * hop, length = Math.min(samples.length, to * hop) - begin;
  const frames = [];
  await eachSpectrum(samples, longSize, Math.max(1, Math.floor(length / longHop)),
    i => begin + Math.min(length / 2, longHop / 2) + i * longHop, source, power => {
      let total = 0;
      const bands = BAND_EDGES.slice(1).map((_, b) => {
        let sum = 0;
        for (let k = limits[b]; k < limits[b + 1]; k++) sum += power[k];
        total += sum;
        return Math.log10(1e-3 + sum * longScale) / 2;
      });
      const audible = total * longScale > 1e-4;
      frames.push({ ...(audible ? tonalPeaks(power, longSize, rate) : { peaks: [], share: 0 }), bands, audible });
    });
  let x = 0, y = 0;
  for (const { peaks } of frames) for (const { pitch, m } of peaks) {
    x += m * Math.cos(2 * Math.PI * pitch);
    y += m * Math.sin(2 * Math.PI * pitch);
  }
  const tuning = x || y ? Math.atan2(y, x) / (2 * Math.PI) : 0;
  for (const frame of frames) frame.chroma = chromaOf(frame.peaks, tuning);

  await pause();
  result.tempo = measureTempo(onsets, rate / hop, seconds);
  await pause();
  result.harmony = measureHarmony(frames, tuning, Math.min(seconds, active), clipping);
  result.timbre = measureTimbre(spectrum, size, rate, active, clipping);
  result.dynamics = measureDynamics(samples, info);
  result.structure = await measureStructure(frames, longHop / rate, info, pause);
  signal?.throwIfAborted();
  // Coverage of the five groups, not a probability that any one is right.
  result.confidence = ['tempo', 'harmony', 'timbre', 'dynamics', 'structure']
    .reduce((sum, name) => sum + (result[name]?.confidence ?? 0) / 5, 0);
  result.quality = { audible: active, silence: 1 - (info.last - info.first) / levels.length, clipping,
    fadeIn: info.fadeIn, fadeOut: info.fadeOut };
  return result;
}

const finite = (...values) => values.every(Number.isFinite);
const vector = (values, length) => Array.isArray(values) && values.length === length &&
  values.every(x => Number.isFinite(x) && x >= 0) && values.some(x => x > 0);

// 1 for the same tempo, up to 0.85 for half or double time, near 0 beyond about 15% apart.
function tempoScore(a, b) {
  if (!finite(a.bpm, b.bpm) || a.bpm <= 0 || b.bpm <= 0) return null;
  const octaves = Math.log2(a.bpm / b.bpm);
  const near = distance => Math.exp(-((distance / 0.13) ** 2));
  return Math.max(near(octaves), 0.85 * near(Math.abs(octaves) - 1));
}

// Closeness of two keys, from 1 (same) through relative and fifth-related to 0 (remote).
function keyScore(a, b) {
  const place = ({ key, mode }) => (KEYS.indexOf(key) * 7 + (mode === 'minor' ? 9 : 0)) % 12;
  const apart = Math.abs(place(a) - place(b));
  return Math.max(0, 1 - Math.min(apart, 12 - apart) / 4 - (a.mode === b.mode ? 0 : 0.15));
}

function harmonyScore(a, b) {
  if (!vector(a.chroma, 12) || !vector(b.chroma, 12)) return null;
  // Same pitch-class shape in any key. Taking the best of twelve shifts flatters
  // unrelated songs, so correlation up to 0.4 earns nothing.
  let shape = -1;
  for (let shift = 0; shift < 12; shift++) {
    shape = Math.max(shape, correlation(a.chroma, b.chroma.map((_, i) => b.chroma[(i + shift) % 12])));
  }
  shape = clamp((shape - 0.4) / 0.6);
  const known = [a, b].every(x => KEYS.includes(x.key) && Object.hasOwn(PROFILES, x.mode) &&
    finite(x.keyConfidence ?? x.confidence));
  // Absolute key is a minor factor, and only as far as both key estimates can be trusted.
  const trust = known ? 0.25 * clamp(Math.min(a.keyConfidence ?? a.confidence, b.keyConfidence ?? b.confidence)) : 0;
  return (1 - trust) * shape + (trust && trust * keyScore(a, b));
}

function timbreScore(a, b) {
  const count = BAND_EDGES.length - 1;
  if (!vector(a.bands, count) || !vector(b.bands, count)) return null;
  // Compare only the range that both decodes contain.
  const width = Math.min(a.bandwidth ?? CEILING, b.bandwidth ?? CEILING);
  const shared = BAND_EDGES.slice(1).filter(edge => edge <= width).length;
  if (shared < 4) return null;
  const profile = ({ bands }) => {
    const part = bands.slice(0, shared), total = part.reduce((x, y) => x + y, 0);
    return total > 0 ? part.map(x => 10 * Math.log10(Math.max(x / total, 1e-4))) : null;
  };
  const x = profile(a), y = profile(b);
  if (!x || !y) return null;
  const balance = Math.exp(-mean(x.map((v, i) => Math.abs(v - y[i]))) / 9);
  if (a.bandwidth !== b.bandwidth || !finite(a.flatness, b.flatness)) return balance;
  const noise = Math.exp(-Math.abs(Math.log2((a.flatness + 0.001) / (b.flatness + 0.001))) / 3);
  return 0.8 * balance + 0.2 * noise;
}

// Level depends on mastering and decoding, so only crest and range count.
function dynamicsScore(a, b) {
  if (!finite(a.crest, b.crest)) return null;
  const crest = Math.exp(-Math.abs(a.crest - b.crest) / 5);
  return finite(a.range, b.range) ? (crest + Math.exp(-Math.abs(a.range - b.range) / 5)) / 2 : crest;
}

function structureScore(a, b) {
  if (!vector(a.energy, 16) || !vector(b.energy, 16)) return null;
  const level = x => Math.max(-30, decibels(x));
  const path = clamp(1 - mean(a.energy.map((x, i) => Math.abs(level(x) - level(b.energy[i])))) / 10);
  return finite(a.repetition, b.repetition) ? 0.7 * path + 0.3 * clamp(1 - Math.abs(a.repetition - b.repetition)) : path;
}

/**
 * Compare two describePCM results. Groups missing or malformed on either side are omitted,
 * and unlike versions give {}. Scores order candidates and are not percentages of similarity.
 */
export function compareDescriptors(a, b) {
  if (a?.version !== DESCRIPTOR_VERSION || b?.version !== DESCRIPTOR_VERSION) return {};
  const result = {};
  const compare = { tempo: tempoScore, harmony: harmonyScore, timbre: timbreScore, dynamics: dynamicsScore, structure: structureScore };
  for (const [name, score] of Object.entries(compare)) {
    const x = a[name], y = b[name];
    if (!x || !y || !finite(x.confidence, y.confidence)) continue;
    const value = score(x, y);
    let confidence = clamp(Math.min(x.confidence, y.confidence));
    // A clip cannot show the shape of a whole song.
    if (name === 'structure' && a.duration > 0 && b.duration > 0) {
      confidence *= Math.min(a.duration, b.duration) / Math.max(a.duration, b.duration);
    }
    if (Number.isFinite(value) && confidence > 0) result[name] = { score: clamp(value), confidence, source: 'measured' };
  }
  return result;
}
