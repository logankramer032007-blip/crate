// Same methods as openStore, run in a module worker. IndexedDB only.
import {CatalogError, prepare, refusedId} from './record.mjs';
import {checkName, defaultName} from './store.mjs';

const kinds = {TypeError, RangeError};

export async function openWorkerStore({name = defaultName, cacheBytes} = {}) {
  checkName(name);
  const worker = new Worker(new URL('./store-worker.mjs', import.meta.url), {type: 'module'});
  const pending = new Map();
  let calls = 0;
  let closed = null;

  function stop(error) {
    closed ??= error;
    worker.terminate();
    for (const {reject} of pending.values()) reject(error);
    pending.clear();
  }
  worker.onmessage = ({data: {call, value, error}}) => {
    const waiting = pending.get(call);
    if (!waiting) return;
    pending.delete(call);
    if (!error) return waiting.resolve(value);
    const failure = error.name === 'CatalogError' ? new CatalogError(error.code, error.message)
      : new (kinds[error.name] ?? Error)(error.message);
    if (error.removed !== undefined) failure.removed = error.removed;
    waiting.reject(failure);
  };
  worker.onerror = event => {
    event.preventDefault();
    stop(new CatalogError('closed', 'Catalog worker failed: ' + (event.message || 'could not load')));
  };

  function send(method, args, signal) {
    if (closed) return Promise.reject(closed);
    if (signal?.aborted) return Promise.reject(signal.reason);
    const call = ++calls;
    const {promise, resolve, reject} = Promise.withResolvers?.() ?? deferred();
    const cancel = () => {
      if (!pending.delete(call)) return;
      worker.postMessage({call, cancel: true});
      reject(signal.reason);
    };
    const finish = settle => value => { signal?.removeEventListener('abort', cancel); settle(value); };
    pending.set(call, {resolve: finish(resolve), reject: finish(reject)});
    signal?.addEventListener('abort', cancel, {once: true});
    try { worker.postMessage({call, method, args}); } catch (error) {
      pending.delete(call);
      finish(reject)(error);
    }
    return promise;
  }

  try { await send('open', [{name, ...(cacheBytes === undefined ? {} : {cacheBytes})}]); } catch (error) {
    stop(error);
    throw error;
  }
  const store = Object.fromEntries(['get', 'delete', 'revoke', 'allow', 'retire', 'list', 'coverage', 'verify',
    'clear', 'exportData'].map(method => [method, (...args) => send(method, args)]));
  return {
    ...store,
    // Cloning would turn a getter into a plain true, so check grants here too.
    async add(record, options = {}) {
      const refused = refusedId(record);
      if (refused !== null) return send('add', [{id: refused, permissions: {analyze: false, store: false}}]);
      const {row: {dimension, same, sectionCount, hasDescriptors, ...fields}, vector, details} = prepare(record);
      return send('add', [{...fields, vector, ...details}, options]);
    },
    async search({signal, ...query}) { return send('search', [query], signal); },
    // Cancelling before the commit leaves the catalog unchanged.
    async importData(data, {signal, replace = false} = {}) { return send('importData', [data, {replace}], signal); },
    async destroy() {
      await send('destroy', []);
      stop(new CatalogError('closed', 'Catalog is closed'));
    },
    async close() {
      if (closed) return;
      await send('close', []);
      stop(new CatalogError('closed', 'Catalog is closed'));
    }
  };
}

function deferred() {
  let resolve, reject;
  const promise = new Promise((a, b) => { resolve = a; reject = b; });
  return {promise, resolve, reject};
}
