// Module worker that owns one catalog store. The page never holds the vectors.
import {openStore, indexedDBBackend} from './store.mjs';

const methods = new Set(['add', 'get', 'delete', 'revoke', 'allow', 'retire', 'search', 'list', 'coverage',
  'verify', 'clear', 'exportData', 'importData', 'destroy', 'close']);
const running = new Map();
let opening;

self.onmessage = async ({data: {call, method, args, cancel}}) => {
  if (cancel) return running.get(call)?.abort();
  const controller = new AbortController();
  running.set(call, controller);
  try {
    let value;
    if (method === 'open') {
      opening = openStore({...args[0], backend: indexedDBBackend()});
      await opening;
    } else {
      if (!methods.has(method)) throw new TypeError('Unknown catalog method');
      const store = await opening;
      if (method === 'search') args[0] = {...args[0], signal: controller.signal};
      if (method === 'importData') args[1] = {...args[1], signal: controller.signal};
      value = await store[method](...args);
    }
    self.postMessage({call, value});
  } catch (error) {
    self.postMessage({call, error: {name: error.name, code: error.code, message: error.message, removed: error.removed}});
  } finally { running.delete(call); }
};
