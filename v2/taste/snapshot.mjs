// Shared shape, limits and validation of a version 2 taste snapshot.
export const VERSION = 2;
export const CAPACITY = 1000;
const MAX_DIMENSIONS = 1024;

export const validKey = v => typeof v === 'string' && v.length <= 512 && v.trim().length > 0;
// Room for five long seed IDs plus settings.
export const validContext = v => typeof v === 'string' && v.length <= 4096 && (v === '' || v.trim().length > 0);
export const validTraits = v => Array.isArray(v) && v.length <= 16 &&
  Array.from(v).every(validKey) && new Set(v).size === v.length;
export const validTime = v => v === null || Number.isSafeInteger(v) && v >= 0;
export const validWeight = v => Number.isFinite(v) && v !== 0 && Math.abs(v) <= 1;

// Direction only. Returns null for anything that is not a usable fingerprint.
export function unit(v) {
  if (!(Array.isArray(v) || ArrayBuffer.isView(v) && !(v instanceof DataView)) ||
      !v.length || v.length > MAX_DIMENSIONS) return null;
  let peak = 0;
  for (let i = 0; i < v.length; i++) {
    if (!Number.isFinite(v[i])) return null;
    peak = Math.max(peak, Math.abs(v[i]));
  }
  if (!peak) return null;
  let sum = 0;
  for (let i = 0; i < v.length; i++) sum += (v[i] / peak) ** 2;
  const norm = Math.sqrt(sum);
  return Float32Array.from(v, x => x / peak / norm);
}

export function encode(vector) {
  const bytes = new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength);
  let text = '';
  for (const b of bytes) text += String.fromCharCode(b);
  return btoa(text);
}

export function decode(text) {
  if (typeof text !== 'string' || !text || text.length > 5464) return null;
  let raw;
  try { raw = atob(text); } catch { return null; }
  if (!raw.length || raw.length % 4 || raw.length > MAX_DIMENSIONS * 4) return null;
  const vector = new Float32Array(Uint8Array.from(raw, c => c.charCodeAt(0)).buffer);
  return vector.every(Number.isFinite) ? vector : null;
}

// Stored fingerprints are already unit length. Keep their exact bits so that
// exporting and importing repeatedly cannot drift.
function sound(value) {
  if (!validKey(value?.model)) return null;
  const vector = decode(value.vector);
  if (!vector) return null;
  const length = vector.reduce((sum, x) => sum + x * x, 0);
  return Math.abs(length - 1) < 1e-3 ? { model: value.model, vector } : null;
}

function readEntry(row) {
  if (!row || typeof row !== 'object') return null;
  const { id, context, weight, at, traits } = row;
  if (!validKey(id) || !validContext(context) || !validWeight(weight) || !validTime(at) || !validTraits(traits)) return null;
  const entry = { id, context, weight, at, traits: [...traits], session: false };
  for (const name of ['key', 'title', 'artist']) {
    if (row[name] === undefined) continue;
    if (!validKey(row[name])) return null;
    entry[name] = row[name];
  }
  for (const name of ['sound', 'query']) {
    if (row[name] === undefined) continue;
    if (!(entry[name] = sound(row[name]))) return null;
  }
  return entry;
}

export function writeEntry({ session, ...entry }) {
  const row = { ...entry, traits: [...entry.traits] };
  for (const name of ['sound', 'query']) {
    if (entry[name]) row[name] = { model: entry[name].model, vector: encode(entry[name].vector) };
  }
  return row;
}

// All or nothing. Returns detached internal data, or null if any part is invalid.
export function readSnapshot(data) {
  if (data?.version !== VERSION || typeof data.paused !== 'boolean' || !Array.isArray(data.entries) ||
      data.entries.length > CAPACITY || !Array.isArray(data.artists) || data.artists.length > CAPACITY ||
      !Array.from(data.artists).every(validKey)) return null;
  const entries = [], seen = new Set();
  for (const row of data.entries) {
    const entry = readEntry(row);
    if (!entry) return null;
    const pair = JSON.stringify([entry.context, entry.id]);
    if (seen.has(pair)) return null;
    seen.add(pair);
    entries.push(entry);
  }
  return { paused: data.paused, artists: [...new Set(data.artists)], entries };
}
