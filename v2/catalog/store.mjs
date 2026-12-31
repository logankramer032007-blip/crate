// Persistent, incremental index of permitted recordings. Each add or delete is
// one transaction over the rows it touches. Search is exact cosine.
import {unit, retain, checkModel} from './index.mjs';
import {memoryBackend, indexedDBBackend, stores} from './backends.mjs';
import {CatalogError, prepare, identifier, refusedId, rowFault, vectorFault, norm, publicRow, checksum, encode, decode,
  durationTolerance} from './record.mjs';

export {memoryBackend, indexedDBBackend, CatalogError};
export const defaultName = 'crate-v2-catalog';
const format = 'crate-v2-catalog';
const chunkBytes = 2 * 2 ** 20;
const metadataChunk = 1000;
const newToken = () => Array.from(crypto.getRandomValues(new Uint32Array(4)), x => x.toString(36)).join('-');
const rowsPerChunk = dimension => Math.max(16, Math.floor(chunkBytes / (4 * dimension)));

export function checkName(name) {
  // The legacy databases are named crate and crate-clap-q8-v1.
  if (typeof name !== 'string' || !/^crate-v2-[a-z0-9-]+$/.test(name)) {
    throw new TypeError('Catalog database names must start with crate-v2-');
  }
  return name;
}

// Visits every row under prefix in key order with bounded reads.
async function each(t, store, prefix, limit, visit, signal) {
  let after;
  for (;;) {
    signal?.throwIfAborted();
    const rows = await t.scan(store, prefix, {after, limit});
    if (rows.length) await visit(rows, after);
    if (rows.length < limit) return;
    after = rows.at(-1).key;
  }
}

// Pairs metadata with vectors. fault is null for usable rows.
function eachVector(t, prefix, limit, visit, signal) {
  return each(t, 'records', prefix, limit, async (rows, after) => {
    const vectors = await t.scan('vectors', prefix, {after, upTo: rows.at(-1).key});
    const found = new Map(vectors.map(({key, value}) => [JSON.stringify(key), value]));
    await visit(rows.map(({key, value: row}) => {
      const stored = found.get(JSON.stringify(key));
      return {key, row, stored, fault: rowFault(key, row) ?? vectorFault(stored, row.dimension)};
    }));
  }, signal);
}

function checkModelRow(row) {
  if (!Number.isSafeInteger(row.dimension) || row.dimension < 1 ||
      !Number.isSafeInteger(row.count) || typeof row.token !== 'string') {
    throw new CatalogError('corrupt', 'Model entry is damaged, run verify({repair: true})');
  }
  return row;
}

async function readModel(t, model) {
  const row = await t.get('models', [model]);
  if (row !== undefined) return checkModelRow(row ?? {});
  if ((await t.scan('records', [model], {limit: 1})).length) {
    throw new CatalogError('corrupt', 'Model entry is missing, run verify({repair: true})');
  }
  return null;
}

// All reads for one record, issued together to keep round trips few.
async function look(t, {row: {id, model, same}}) {
  const key = [model, id];
  const [revoked, old, matches] = await Promise.all([t.get('revoked', [id]), t.get('records', key),
    same ? t.scan('identities', [model, ...same]) : []]);
  return {revoked: revoked !== undefined, old, matches,
    stored: old === undefined ? undefined : await t.get('vectors', key)};
}

// Decides and queues the writes for one record without waiting. entries holds
// the model rows and fresh the identities queued earlier in this transaction.
function settle(t, {row, vector, sum, details}, {revoked, old, matches, stored}, {entries, fresh, allowDuplicate}) {
  const {id, model, same} = row;
  const key = [model, id];
  if (revoked) return {status: 'revoked', id, model};
  const entry = entries.get(model);
  if (entry && entry.dimension !== vector.length) throw new TypeError('Vector does not match the model dimension');
  const exists = old !== undefined;
  const identity = same && JSON.stringify([model, ...same]);
  if (!exists && same && !allowDuplicate) {
    const candidates = matches.map(({key, value}) => [key.at(-1), value.duration]).concat(fresh.get(identity) ?? []);
    const match = candidates.find(([, duration]) => Math.abs(duration - row.duration) <= durationTolerance);
    if (match) return {status: 'duplicate', id, model, duplicateOf: match[0]};
  }
  // One immutable version has one vector per model. A damaged stored vector may
  // be replaced by analyzing again.
  if (exists && !rowFault(key, old) && old.version === row.version &&
      !vectorFault(stored, old.dimension) && !stored.data.every((x, i) => x === vector[i])) {
    throw new CatalogError('conflict', 'This recording version already has a different vector. ' +
      'Delete it first or use a new version');
  }
  if (Array.isArray(old?.same)) t.delete('identities', [model, ...old.same, id]);
  if (same) {
    t.put('identities', [model, ...same, id], {duration: row.duration});
    fresh.set(identity, [...fresh.get(identity) ?? [], [id, row.duration]]);
  }
  t.put('records', key, {...row, addedAt: old?.addedAt ?? row.addedAt});
  t.put('vectors', key, {data: vector, sum});
  if (details) t.put('details', key, details); else if (exists) t.delete('details', key);
  entries.set(model, {dimension: vector.length, count: (entry?.count ?? 0) + (exists ? 0 : 1), token: newToken()});
  return {status: exists ? 'updated' : 'added', id, model};
}

async function remove(t, model, id) {
  const key = [model, id];
  const [row, entry] = await Promise.all([t.get('records', key), t.get('models', [model])]);
  // Deletion has to work on damaged rows too.
  for (const store of ['records', 'vectors', 'details']) t.delete(store, key);
  if (Array.isArray(row?.same)) t.delete('identities', [model, ...row.same, id]);
  if (row === undefined) return null;
  const token = newToken();
  if (entry?.count > 1) t.put('models', [model], {...entry, count: entry.count - 1, token});
  else if ((await t.scan('records', [model], {limit: 1})).length === 0) t.delete('models', [model]);
  return {prior: entry?.token, token};
}

// Packed Float32 rows for one model. token identifies the stored state.
function createMatrix(dimension, capacity, token) {
  let data = new Float32Array(capacity * dimension);
  let norms = new Float64Array(capacity);
  const ids = [];
  const slots = new Map();
  return {
    dimension, token,
    get bytes() { return data.byteLength + norms.byteLength; },
    set(id, vector) {
      let slot = slots.get(id);
      if (slot === undefined) {
        slot = ids.length;
        if (slot === norms.length) {
          const grown = Math.ceil(slot * 1.25) + 64;
          const [oldData, oldNorms] = [data, norms];
          (data = new Float32Array(grown * dimension)).set(oldData);
          (norms = new Float64Array(grown)).set(oldNorms);
        }
        ids.push(id);
        slots.set(id, slot);
      }
      data.set(vector, slot * dimension);
      norms[slot] = norm(vector);
    },
    delete(id) {
      const slot = slots.get(id);
      if (slot === undefined) return;
      const last = ids.length - 1;
      data.copyWithin(slot * dimension, last * dimension, (last + 1) * dimension);
      norms[slot] = norms[last];
      ids[slot] = ids[last];
      slots.set(ids[slot], slot);
      ids.pop();
      slots.delete(id);
    },
    search(scorer) {
      for (let slot = 0; slot < ids.length; slot++) scorer.score(ids[slot], data, slot * dimension, norms[slot]);
    }
  };
}

// Equal scores order by recording ID, independent of insertion or storage order.
function createScorer(query, k, exclude) {
  const heap = [];
  return {
    score(id, data, offset, length) {
      let dot = 0;
      for (let i = 0; i < query.length; i++) dot += data[offset + i] * query[i];
      const score = Math.max(-1, Math.min(1, dot / length));
      if ((heap.length === k && score < heap[0].score) || exclude.has(id)) return;
      retain(heap, {id, score, order: id}, k);
    },
    results: () => heap.sort((a, b) => b.score - a.score || (a.order < b.order ? -1 : 1))
      .map(({id, score}) => ({id, score}))
  };
}

// cacheBytes bounds the vectors kept in memory. Larger models are read from
// disk in chunks of about 2 MiB for every search instead.
export async function openStore({backend, name = defaultName, cacheBytes = 64 * 2 ** 20} = {}) {
  checkName(name);
  if (!Number.isFinite(cacheBytes) || cacheBytes < 0) throw new RangeError('Invalid cacheBytes');
  const connection = await (backend ?? indexedDBBackend()).open(name);
  const matrices = new Map();
  const loading = new Map();
  const read = work => connection.transaction('readonly', work);
  const change = (work, options) => connection.transaction('readwrite', work, options);

  // Follow our own committed write only if no other tab wrote in between.
  // Any mismatch is caught by the token comparison in search.
  function follow(model, {prior, token}, apply) {
    const matrix = matrices.get(model);
    if (!matrix || matrix.token !== prior) return;
    apply(matrix);
    matrix.token = token;
    if (matrix.bytes > cacheBytes) matrices.delete(model);
  }

  function keep(model, matrix) {
    matrices.delete(model);
    matrices.set(model, matrix);
    let total = 0;
    for (const {bytes} of matrices.values()) total += bytes;
    for (const [other, {bytes}] of matrices) {
      if (total <= cacheBytes || other === model) break;
      matrices.delete(other);
      total -= bytes;
    }
  }

  async function load(model) {
    const matrix = await read(async t => {
      const entry = await readModel(t, model);
      if (!entry) return null;
      const matrix = createMatrix(entry.dimension, entry.count, entry.token);
      await eachVector(t, [model], rowsPerChunk(entry.dimension), rows => {
        for (const {key, stored, row, fault} of rows) {
          if (!fault && row.dimension === entry.dimension) matrix.set(key[1], stored.data);
        }
      });
      return matrix;
    });
    if (matrix && matrix.bytes <= cacheBytes) keep(model, matrix);
    return matrix;
  }

  async function withdraw(id, block) {
    const removed = await change(async t => {
      const models = [];
      // Walk stored rows, not model entries, so damaged entries hide nothing.
      for (const [model, rowId] of await t.keys('records', [])) {
        if (rowId === id) models.push([model, await remove(t, model, id)]);
      }
      if (block) t.put('revoked', [id], {at: Date.now()});
      return models;
    }, {strict: true});
    for (const [model, result] of removed) follow(model, result, matrix => matrix.delete(id));
    return removed.length;
  }

  return {
    // Resolves to {status, id, model}: added, updated or duplicate. A likely
    // copy under another ID is not stored unless allowDuplicate is true.
    async add(record, {allowDuplicate = false} = {}) {
      let prepared;
      try { prepared = prepare(record); } catch (error) {
        // An explicit refusal withdraws what is already stored under this ID,
        // in every model, before the refusal is reported.
        const id = refusedId(record);
        if (id !== null) error.removed = await withdraw(id, false);
        throw error;
      }
      const {model} = prepared.row;
      let steps;
      const result = await change(async t => {
        const [entry, found] = await Promise.all([readModel(t, model), look(t, prepared)]);
        const entries = new Map(entry ? [[model, entry]] : []);
        const result = settle(t, withSum(prepared), found, {entries, fresh: new Map(), allowDuplicate});
        const next = entries.get(model);
        if (next !== (entry ?? undefined)) t.put('models', [model], next);
        steps = {prior: entry?.token, token: next?.token};
        return result;
      });
      if (result.status === 'revoked') throw new CatalogError('revoked', 'Recording permission was revoked');
      if (result.status !== 'duplicate') {
        follow(model, steps, matrix => matrix.set(result.id, prepared.vector));
      }
      return result;
    },

    async get({id, model}) {
      const key = [identifier(model, 'versioned model key'), identifier(id, 'recording ID')];
      const [row, stored, details] = await read(t =>
        Promise.all([t.get('records', key), t.get('vectors', key), t.get('details', key)]));
      if (row === undefined) return null;
      const fault = rowFault(key, row) ?? vectorFault(stored, row.dimension);
      if (fault) throw new CatalogError('corrupt', 'Stored recording has damaged ' + fault);
      return {...publicRow(row), vector: stored.data,
        sections: details?.sections ?? null, descriptors: details?.descriptors ?? null};
    },

    async delete({id, model}) {
      identifier(model, 'versioned model key');
      identifier(id, 'recording ID');
      const removed = await change(t => remove(t, model, id), {strict: true});
      if (removed) follow(model, removed, matrix => matrix.delete(id));
      return removed !== null;
    },

    // Withdraws a recording from every model and remembers only its ID, so an
    // old backup or a late analysis result cannot bring it back.
    async revoke({id}) {
      identifier(id, 'recording ID');
      return {removed: await withdraw(id, true)};
    },

    // Forget a withdrawal after a new grant. Does not restore any data.
    async allow({id}) {
      identifier(id, 'recording ID');
      return change(async t => {
        const known = await t.get('revoked', [id]) !== undefined;
        t.delete('revoked', [id]);
        return known;
      });
    },

    // Drop every row of an obsolete model.
    async retire({model}) {
      identifier(model, 'versioned model key');
      const count = await change(async t => {
        const count = (await t.keys('records', [model])).length;
        for (const store of ['records', 'vectors', 'details', 'identities', 'models']) t.deleteAll(store, [model]);
        return count;
      }, {strict: true});
      matrices.delete(model);
      return count;
    },

    async search({model, vector, k = 10, exclude = [], signal}) {
      checkModel(model);
      if (!Number.isSafeInteger(k) || k < 0) throw new RangeError('Invalid k');
      if (!Array.isArray(exclude)) throw new TypeError('Expected an array of excluded IDs');
      signal?.throwIfAborted();
      const query = unit(vector);
      const scorer = createScorer(query, k, new Set(exclude));
      const entry = await read(t => readModel(t, model));
      signal?.throwIfAborted();
      if (!entry) return [];
      if (entry.dimension !== query.length) throw new TypeError('Expected a nonempty vector of the model dimension');
      if (!k) return [];
      let matrix = matrices.get(model);
      if (matrix?.token !== entry.token) {
        matrices.delete(model);
        matrix = null;
        if (entry.count * (4 * entry.dimension + 8) <= cacheBytes) {
          // Searches that start together share one load of the same state.
          const pending = loading.get(model);
          if (pending?.token === entry.token) matrix = await pending.promise;
          else {
            const job = {token: entry.token, promise: load(model)};
            loading.set(model, job);
            try { matrix = await job.promise; } finally { if (loading.get(model) === job) loading.delete(model); }
          }
          signal?.throwIfAborted();
          if (!matrix) return [];
          if (matrix.dimension !== query.length) throw new TypeError('Model changed during search');
        }
      }
      if (matrix) matrix.search(scorer);
      else {
        await read(t => eachVector(t, [model], rowsPerChunk(entry.dimension), rows => {
          for (const {key, row, stored, fault} of rows) {
            if (!fault && row.dimension === query.length) scorer.score(key[1], stored.data, 0, norm(stored.data));
          }
        }, signal));
      }
      return scorer.results();
    },

    // Metadata only, ordered by model then ID. after continues from an ID.
    async list({model, after, limit} = {}) {
      if (model !== undefined) identifier(model, 'versioned model key');
      if (after !== undefined && model === undefined) throw new TypeError('after needs a model');
      if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)) throw new RangeError('Invalid limit');
      const rows = await read(t => t.scan('records', model === undefined ? [] : [model],
        {after: after === undefined ? undefined : [model, after], limit}));
      return rows.filter(({key, value}) => !rowFault(key, value)).map(({value}) => publicRow(value));
    },

    // Counts what is stored here, never what exists elsewhere.
    async coverage() {
      return read(async t => {
        const vectors = new Set((await t.keys('vectors', [])).map(key => JSON.stringify(key)));
        const ids = new Set();
        const models = new Map();
        const sources = new Map();
        const total = {recordings: 0, rows: 0, playable: 0, withSections: 0, withDescriptors: 0,
          withoutLicense: 0, damaged: 0, vectorBytes: 0};
        await each(t, 'records', [], metadataChunk, rows => {
          for (const {key, value: row} of rows) {
            if (rowFault(key, row) || !vectors.has(JSON.stringify(key))) { total.damaged++; continue; }
            total.rows++;
            total.playable += row.permissions.play;
            total.withSections += row.sectionCount > 0;
            total.withDescriptors += row.hasDescriptors;
            total.withoutLicense += !row.license;
            total.vectorBytes += 4 * row.dimension;
            ids.add(row.id);
            models.set(row.model, (models.get(row.model) ?? 0) + 1);
            sources.set(row.source, (sources.get(row.source) ?? 0) + 1);
          }
        });
        return {...total, recordings: ids.size, byModel: Object.fromEntries(models), bySource: Object.fromEntries(sources),
          revoked: (await t.keys('revoked', [])).length};
      });
    },

    // Reads and checks every vector. repair deletes damaged rows, which then
    // need analyzing again, and rebuilds the derived tables.
    async verify({repair = false} = {}) {
      const report = await connection.transaction(repair ? 'readwrite' : 'readonly', async t => {
        const damaged = [];
        const good = new Map();
        let checked = 0;
        const known = new Map((await t.scan('models', [])).map(({key, value}) => [key[0], value]));
        await eachVector(t, [], 256, rows => {
          for (const {key, row, fault} of rows) {
            const [model, id] = key;
            checked++;
            if (fault) { damaged.push({id, model, reason: fault}); continue; }
            if (!good.has(model)) good.set(model, []);
            good.get(model).push({id, dimension: row.dimension, same: row.same, duration: row.duration});
          }
        });
        // The most common dimension wins, so one bad model entry cannot
        // condemn every row it describes.
        for (const [model, rows] of good) {
          const sizes = new Map();
          for (const {dimension} of rows) sizes.set(dimension, (sizes.get(dimension) ?? 0) + 1);
          const [dimension] = [...sizes].reduce((best, item) => item[1] > best[1] ? item : best);
          for (const row of rows) if (row.dimension !== dimension) damaged.push({id: row.id, model, reason: 'vector'});
          good.set(model, {dimension, rows: rows.filter(row => row.dimension === dimension)});
        }
        const valid = new Set([...good].flatMap(([model, {rows}]) => rows.map(({id}) => JSON.stringify([model, id]))));
        let orphans = 0;
        for (const store of ['records', 'vectors', 'details']) {
          for (const key of await t.keys(store, [])) {
            if (valid.has(JSON.stringify(key))) continue;
            if (store === 'vectors' && !damaged.some(({id, model}) => model === key[0] && id === key[1])) orphans++;
            if (repair) t.delete(store, key);
          }
        }
        const counts = [...known].every(([model, entry]) => entry?.count === good.get(model)?.rows.length &&
          entry.dimension === good.get(model).dimension) &&
          [...good.keys()].every(model => known.has(model));
        if (repair) {
          t.deleteAll('identities', []);
          t.deleteAll('models', []);
          for (const [model, {dimension, rows}] of good) {
            t.put('models', [model], {dimension, count: rows.length, token: newToken()});
            for (const {id, same, duration} of rows) {
              if (Array.isArray(same)) t.put('identities', [model, ...same, id], {duration});
            }
          }
        }
        return {checked, damaged, orphans, ok: !damaged.length && !orphans && counts, repaired: repair};
      });
      if (repair) matrices.clear();
      return report;
    },

    // Removes every row, including the list of withdrawn IDs.
    async clear() {
      await change(async t => { for (const store of stores) t.deleteAll(store, []); }, {strict: true});
      matrices.clear();
    },

    // JSON-safe snapshot. Damaged rows are left out and counted.
    async exportData() {
      const records = [];
      let skipped = 0;
      await read(t => eachVector(t, [], 256, async rows => {
        const details = await Promise.all(rows.map(({key, fault}) => fault ? null : t.get('details', key)));
        rows.forEach(({row, stored, fault}, i) => {
          if (fault) { skipped++; return; }
          const {sections, descriptors} = details[i] ?? {};
          records.push({...publicRow(row), vector: encode(stored.data),
            sections: sections?.map(section => ({...section, vector: encode(section.vector)})) ?? null,
            descriptors: descriptors ?? null});
        });
      }));
      return {format, version: 1, exportedAt: Date.now(), skipped, records};
    },

    // Validates everything first, then writes one transaction. Any failure
    // leaves the catalog as it was. replace drops existing rows but keeps
    // withdrawals. A file can only repeat grants, it cannot prove them.
    async importData(data, {replace = false, signal} = {}) {
      if (data?.format !== format || data.version !== 1 || !Array.isArray(data.records)) {
        throw new CatalogError('unsupported', 'Not a Crate 2 catalog export');
      }
      const seen = new Set();
      const prepared = Array.from(data.records, record => {
        signal?.throwIfAborted();
        if (!record || typeof record !== 'object') throw new TypeError('Invalid catalog record');
        const sections = Array.isArray(record.sections)
          ? record.sections.map(section => ({...section, vector: decode(section?.vector)})) : record.sections;
        // Read grants from the original before copying it.
        const item = withSum(prepare({...record, permissions: Object.getOwnPropertyDescriptor(record, 'permissions')?.value,
          vector: decode(record.vector), sections}));
        const key = JSON.stringify([item.row.model, item.row.id]);
        if (seen.has(key)) throw new TypeError('Repeated recording in import');
        seen.add(key);
        return item;
      });
      const result = {added: 0, updated: 0, duplicates: [], revoked: []};
      await change(async t => {
        if (replace) for (const store of stores) if (store !== 'revoked') t.deleteAll(store, []);
        const entries = new Map();
        for (const {row: {model}} of prepared) {
          if (entries.has(model)) continue;
          entries.set(model, await readModel(t, model) ?? undefined);
        }
        const before = new Map(entries);
        const context = {entries, fresh: new Map(), allowDuplicate: false};
        // IDs are unique here, so reads for a group cannot go stale except for
        // identities, which fresh covers.
        for (let i = 0; i < prepared.length; i += 200) {
          signal?.throwIfAborted();
          const group = prepared.slice(i, i + 200);
          const found = await Promise.all(group.map(item => look(t, item)));
          group.forEach((item, j) => {
            const {status, id, model, duplicateOf} = settle(t, item, found[j], context);
            if (status === 'duplicate') result.duplicates.push({id, model, duplicateOf});
            else if (status === 'revoked') result.revoked.push({id, model});
            else result[status]++;
          });
        }
        for (const [model, entry] of entries) if (entry !== before.get(model)) t.put('models', [model], entry);
      });
      matrices.clear();
      return result;
    },

    // Deletes the database itself. Other open handles are closed by it.
    async destroy() {
      matrices.clear();
      await connection.destroy();
    },
    async close() {
      matrices.clear();
      connection.close();
    }
  };
}

// Deletes the database without opening it, for when openStore fails.
export async function destroyStore({backend, name = defaultName} = {}) {
  await (backend ?? indexedDBBackend()).destroy(checkName(name));
}

function withSum(prepared) {
  return {...prepared, sum: checksum(prepared.vector)};
}

// Adds independently committed records, a few at a time. Works with openStore
// and openWorkerStore. One bad record does not undo others; a full, closed or
// failing store stops the batch.
export async function addAll(store, records, {signal, onProgress, parallel = 16} = {}) {
  const results = new Array(records.length);
  let next = 0, done = 0, fatal = null;
  await Promise.all(Array.from({length: Math.min(parallel, records.length)}, async () => {
    while (!fatal && !signal?.aborted && next < records.length) {
      const i = next++;
      try { results[i] = await store.add(records[i]); } catch (error) {
        results[i] = {status: 'failed', id: records[i]?.id, model: records[i]?.model, error};
        if (['quota', 'closed', 'storage', 'corrupt', 'unsupported'].includes(error?.code)) fatal = error;
      }
      onProgress?.({done: ++done, total: records.length});
    }
  }));
  for (let i = 0; i < results.length; i++) {
    results[i] ??= {status: 'skipped', id: records[i]?.id, model: records[i]?.model};
  }
  return {results, stopped: fatal ?? (signal?.aborted ? signal.reason : null)};
}
