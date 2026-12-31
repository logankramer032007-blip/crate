// Transactional ordered key-value backends for store.mjs. Keys are arrays of
// strings. Both sort by UTF-16 code units, element by element.
import {CatalogError} from './record.mjs';

export const stores = ['records', 'vectors', 'details', 'identities', 'models', 'revoked'];
const schema = 1;

function compare(a, b) {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  }
  return a.length - b.length;
}

// Databases live as long as the backend object, so reopening one with the same
// backend behaves like a page reload. beforeWrite(store, key, value) may throw
// to exercise failure paths.
export function memoryBackend({beforeWrite} = {}) {
  const databases = new Map();
  const position = (keys, key, after = false) => {
    let low = 0, high = keys.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      const order = compare(keys[middle], key);
      if (order < 0 || (after && order === 0)) low = middle + 1; else high = middle;
    }
    return low;
  };
  return {
    async open(name) {
      if (!databases.has(name)) {
        databases.set(name, {queue: Promise.resolve(),
          stores: new Map(stores.map(store => [store, {keys: [], values: new Map()}]))});
      }
      const database = databases.get(name);
      let closed = false;

      function change(store, key, value, undo) {
        const {keys, values} = database.stores.get(store);
        const encoded = JSON.stringify(key);
        const had = values.has(encoded);
        undo?.push([store, key, had ? values.get(encoded) : undefined]);
        if (value === undefined) {
          if (had) keys.splice(position(keys, key), 1);
          values.delete(encoded);
        } else {
          if (!had) keys.splice(position(keys, key), 0, key);
          values.set(encoded, value);
        }
      }

      async function run(mode, work) {
        if (closed || databases.get(name) !== database) throw new CatalogError('closed', 'Catalog is closed');
        const undo = [];
        const range = (store, prefix, {after, upTo, limit = Infinity} = {}) => {
          const {keys} = database.stores.get(store);
          const found = [];
          for (let i = after ? position(keys, after, true) : position(keys, prefix);
            i < keys.length && found.length < limit; i++) {
            if (prefix.some((part, j) => keys[i][j] !== part) || (upTo && compare(keys[i], upTo) > 0)) break;
            found.push(keys[i]);
          }
          return found;
        };
        const read = (store, key) => structuredClone(database.stores.get(store).values.get(JSON.stringify(key)));
        const write = (store, key, value) => {
          if (mode !== 'readwrite') throw new Error('Read-only transaction');
          change(store, key, value, undo);
        };
        const t = {
          get: async (store, key) => read(store, key),
          keys: async (store, prefix) => range(store, prefix),
          scan: async (store, prefix, options) =>
            range(store, prefix, options).map(key => ({key, value: read(store, key)})),
          put(store, key, value) {
            beforeWrite?.(store, key, value);
            write(store, key, structuredClone(value));
          },
          delete: (store, key) => write(store, key, undefined),
          deleteAll: (store, prefix) => range(store, prefix).forEach(key => write(store, key, undefined))
        };
        try { return await work(t); } catch (error) {
          for (const entry of undo.reverse()) change(...entry);
          throw error;
        }
      }
      return {
        transaction(mode, work) {
          const result = database.queue.then(() => run(mode, work));
          database.queue = result.catch(() => {});
          return result;
        },
        close() { closed = true; },
        async destroy() { databases.delete(name); closed = true; }
      };
    },
    async destroy(name) { databases.delete(name); }
  };
}

const request = r => new Promise((resolve, reject) => {
  r.onsuccess = () => resolve(r.result);
  r.onerror = () => reject(r.error);
});

function translate(error) {
  if (error?.name === 'QuotaExceededError') {
    return new CatalogError('quota', 'Browser storage is full, nothing was changed', {cause: error});
  }
  if (error?.name === 'VersionError') {
    return new CatalogError('unsupported', 'Catalog was written by a newer version', {cause: error});
  }
  return error instanceof DOMException
    ? new CatalogError('storage', 'Browser storage failed: ' + error.name, {cause: error}) : error;
}

const span = (prefix, after, upTo) => IDBKeyRange.bound(
  // An array sorts after every string, so [...prefix, []] ends the prefix.
  after ?? prefix, upTo ?? [...prefix, []], after !== undefined, false);

export function indexedDBBackend({factory = globalThis.indexedDB} = {}) {
  if (!factory) throw new CatalogError('unsupported', 'IndexedDB is unavailable');
  async function destroy(name) {
    try { await request(factory.deleteDatabase(name)); } catch (error) { throw translate(error); }
  }
  return {
    async open(name) {
      const opening = factory.open(name, schema);
      opening.onupgradeneeded = () => {
        for (const store of stores) opening.result.createObjectStore(store);
      };
      let database;
      try { database = await request(opening); } catch (error) { throw translate(error); }
      let closed = false;
      const close = () => { closed = true; database.close(); };
      // Let another tab delete or upgrade the database instead of blocking it.
      database.onversionchange = close;
      database.onclose = () => { closed = true; };
      if (stores.some(store => !database.objectStoreNames.contains(store))) {
        close();
        throw new CatalogError('corrupt', 'Catalog database is missing a table');
      }

      return {
        async transaction(mode, work, {strict = false} = {}) {
          if (closed) throw new CatalogError('closed', 'Catalog is closed');
          let tx;
          try {
            tx = database.transaction(stores, mode, strict ? {durability: 'strict'} : undefined);
          } catch (error) { throw translate(error); }
          const finished = new Promise((resolve, reject) => {
            tx.oncomplete = resolve;
            tx.onabort = () => reject(tx.error ?? new DOMException('Transaction aborted', 'AbortError'));
          });
          finished.catch(() => {});
          const table = store => tx.objectStore(store);
          const t = {
            get: (store, key) => request(table(store).get(key)),
            keys: (store, prefix) => request(table(store).getAllKeys(span(prefix))),
            async scan(store, prefix, {after, upTo, limit} = {}) {
              const range = span(prefix, after, upTo);
              const [keys, values] = await Promise.all([
                request(table(store).getAllKeys(range, limit)), request(table(store).getAll(range, limit))]);
              return keys.map((key, i) => ({key, value: values[i]}));
            },
            // A failed write aborts the transaction, which rejects below.
            put(store, key, value) { table(store).put(value, key); },
            delete(store, key) { table(store).delete(key); },
            deleteAll(store, prefix) { table(store).delete(span(prefix)); }
          };
          try {
            const result = await work(t);
            await finished;
            return result;
          } catch (error) {
            try { tx.abort(); } catch { /* already finished */ }
            await finished.catch(() => {});
            throw translate(tx.error ?? error);
          }
        },
        close,
        async destroy() { close(); await destroy(name); }
      };
    },
    destroy
  };
}
