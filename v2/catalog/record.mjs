// Validation and identity rules for catalog records. Pure, no storage access.

export class CatalogError extends Error {
  // code: permission | revoked | conflict | quota | corrupt | closed | unsupported | storage
  constructor(code, message, options) {
    super(message, options);
    this.name = 'CatalogError';
    this.code = code;
  }
}

const maxDimension = 4096;
const maxSections = 512;
const maxNodes = 20000;

// A grant counts only as an own plain data property. Inherited values, getters
// and truthy substitutes are refused.
function granted(permissions, name) {
  return Object.getOwnPropertyDescriptor(permissions, name)?.value === true;
}

export function readPermissions(record) {
  const permissions = record && typeof record === 'object'
    ? Object.getOwnPropertyDescriptor(record, 'permissions')?.value : null;
  if (!permissions || typeof permissions !== 'object' ||
      !granted(permissions, 'analyze') || !granted(permissions, 'store')) {
    throw new CatalogError('permission', 'Analysis and storage permissions required');
  }
  return {analyze: true, store: true, play: granted(permissions, 'play')};
}

// The canonical ID of a record whose analyze or store grant is an explicit
// false, else null. A missing grant is an error but not a withdrawal.
export function refusedId(record) {
  const own = (object, name) => object && typeof object === 'object'
    ? Object.getOwnPropertyDescriptor(object, name)?.value : undefined;
  const permissions = own(record, 'permissions');
  if (own(permissions, 'analyze') !== false && own(permissions, 'store') !== false) return null;
  try { return identifier(own(record, 'id'), 'recording ID'); } catch { return null; }
}

export function identifier(value, name) {
  if (typeof value !== 'string' || !value || value.trim() !== value || value.length > 1024) {
    throw new TypeError('Expected a canonical ' + name);
  }
  return value;
}

function text(value, name) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || value.length > 4096) throw new TypeError('Invalid ' + name);
  return value;
}

function number(value, name, ok) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value) || !ok(value)) throw new TypeError('Invalid ' + name);
  return value;
}

// Copies to Float32. Values that overflow or vanish at that precision fail.
export function floats(vector, dimension) {
  if (!(Array.isArray(vector) || (ArrayBuffer.isView(vector) && !(vector instanceof DataView))) ||
      !vector.length || vector.length > maxDimension ||
      (dimension !== undefined && vector.length !== dimension)) {
    throw new TypeError('Expected a nonempty vector of the model dimension');
  }
  for (let i = 0; i < vector.length; i++) {
    if (typeof vector[i] !== 'number') throw new TypeError('Expected numeric vector values');
  }
  const copy = Float32Array.from(vector);
  if (!(norm(copy) > 0)) throw new TypeError('Expected finite nonzero Float32 vector values');
  return copy;
}

// NaN for any non-finite value, 0 for no direction.
export function norm(vector) {
  let squared = 0;
  for (let i = 0; i < vector.length; i++) squared += vector[i] * vector[i];
  return squared < Infinity ? Math.sqrt(squared) : NaN;
}

// FNV-style word checksum. Detects accidental damage, not tampering.
export function checksum(vector) {
  const words = new Uint32Array(vector.buffer, vector.byteOffset, vector.length);
  let hash = 2166136261;
  for (let i = 0; i < words.length; i++) hash = Math.imul(hash ^ words[i], 16777619);
  return hash >>> 0;
}

// Bounded copy of plain JSON-like data, own enumerable properties only.
function plain(value, name, budget = {nodes: maxNodes}, depth = 0) {
  if (--budget.nodes < 0 || depth > 8) throw new TypeError('Oversized ' + name);
  if (value === null || typeof value === 'boolean' || Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.length <= 4096) return value;
  if (Array.isArray(value) || (ArrayBuffer.isView(value) && !(value instanceof DataView))) {
    return Array.from(value, item => plain(item, name, budget, depth + 1));
  }
  const prototype = typeof value === 'object' ? Object.getPrototypeOf(value) : undefined;
  if (prototype === null || (prototype && Object.getPrototypeOf(prototype) === null)) {
    return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)
      .map(([key, item]) => {
        if (key === '__proto__') throw new TypeError('Invalid ' + name);
        return [key, plain(item, name, budget, depth + 1)];
      }));
  }
  throw new TypeError('Invalid ' + name);
}

function readSections(sections, model, dimension) {
  if (sections === undefined || sections === null) return null;
  if (!Array.isArray(sections) || sections.length > maxSections) throw new TypeError('Invalid sections');
  return Array.from(sections, section => {
    if (!section || typeof section !== 'object') throw new TypeError('Invalid section');
    const {start, end, vector, quality, features} = section;
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start) {
      throw new TypeError('Invalid section times');
    }
    if (section.model !== undefined && section.model !== model) {
      throw new TypeError('Section belongs to another model');
    }
    const copy = {start, end, vector: floats(vector, dimension)};
    if (quality !== undefined) copy.quality = number(quality, 'section quality', x => x >= 0 && x <= 1);
    if (features !== undefined) copy.features = plain(features, 'section features');
    return copy;
  });
}

// Case, width, quote style, dash style and spacing are the only differences
// ignored. "Song (Live)" and "Song - Remaster" stay distinct from "Song".
function fold(value) {
  return value.normalize('NFKC').toLowerCase().replace(/[‘’‛ʼ]/g, "'").replace(/[“”‟]/g, '"')
    .replace(/[‐‑‒–—−]/g, '-').replace(/\s+/g, ' ').trim();
}

export const durationTolerance = 1;

// Validates and copies synchronously, so later caller mutation has no effect.
export function prepare(record) {
  const permissions = readPermissions(record);
  const id = identifier(record.id, 'recording ID');
  const model = identifier(record.model, 'versioned model key');
  const source = identifier(record.source, 'source');
  const version = identifier(record.version, 'recording version');
  const title = text(record.title, 'title');
  const artist = text(record.artist, 'artist');
  const duration = number(record.duration, 'duration', x => x > 0);
  const vector = floats(record.vector);
  // Unknown title, artist or duration means the question cannot be answered.
  const same = title && artist && duration !== null && fold(title) && fold(artist)
    ? [fold(title), fold(artist), version] : null;
  const descriptors = record.descriptors === undefined || record.descriptors === null
    ? null : plain(record.descriptors, 'descriptors');
  if (descriptors !== null && (typeof descriptors !== 'object' || Array.isArray(descriptors))) {
    throw new TypeError('Invalid descriptors');
  }
  const sections = readSections(record.sections, model, vector.length);
  return {
    row: {
      id, model, title, artist, album: text(record.album, 'album'), duration, version, source,
      license: text(record.license, 'license'), permissions,
      confidence: number(record.confidence, 'confidence', x => x >= 0 && x <= 1),
      addedAt: number(record.addedAt, 'addedAt', x => x >= 0) ?? Date.now(),
      dimension: vector.length, same,
      sectionCount: sections?.length ?? 0, hasDescriptors: descriptors !== null
    },
    vector, details: sections || descriptors ? {sections, descriptors} : null
  };
}

// Why a stored row cannot be used, or null.
export function rowFault([model, id], row) {
  if (!row || typeof row !== 'object' || row.id !== id || row.model !== model ||
      !Number.isSafeInteger(row.dimension) || row.dimension < 1) return 'metadata';
  try { readPermissions(row); } catch { return 'permission'; }
  return null;
}

export function vectorFault(stored, dimension) {
  const data = stored?.data;
  return data instanceof Float32Array && data.length === dimension &&
    norm(data) > 0 && checksum(data) === stored.sum ? null : 'vector';
}

export function publicRow({dimension, same, sectionCount, hasDescriptors, ...fields}) {
  return fields;
}

// Little-endian Float32 as base64, about a quarter the size of decimal JSON.
export function encode(vector) {
  const bytes = new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 8192) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  }
  return {f32: btoa(binary), sum: checksum(vector)};
}

export function decode(value) {
  if (Array.isArray(value) || ArrayBuffer.isView(value)) return value;
  if (typeof value?.f32 !== 'string' || value.f32.length > 6 * maxDimension) throw new TypeError('Invalid encoded vector');
  let binary;
  try { binary = atob(value.f32); } catch { throw new TypeError('Invalid encoded vector'); }
  if (!binary.length || binary.length % 4) throw new TypeError('Invalid encoded vector');
  const vector = new Float32Array(Uint8Array.from(binary, c => c.charCodeAt(0)).buffer);
  if (value.sum !== checksum(vector)) throw new TypeError('Encoded vector checksum mismatch');
  return vector;
}
