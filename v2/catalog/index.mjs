// Exact cosine baseline. Model keys must include the embedding version.
export function unit(vector, dimension) {
  if (!(Array.isArray(vector) || ArrayBuffer.isView(vector)) ||
      !vector.length || (dimension !== undefined && vector.length !== dimension)) {
    throw new TypeError('Expected a nonempty vector of the model dimension');
  }
  // Scale before squaring to handle very large and very small finite inputs.
  const values = new Float64Array(vector.length);
  let scale = 0;
  for (let i = 0; i < vector.length; i++) {
    if (!Number.isFinite(vector[i])) throw new TypeError('Expected finite vector values');
    values[i] = vector[i];
    scale = Math.max(scale, Math.abs(values[i]));
  }
  if (!scale) throw new RangeError('Zero vectors have no direction');
  let squared = 0;
  for (let i = 0; i < values.length; i++) {
    values[i] /= scale;
    squared += values[i] ** 2;
  }
  const norm = Math.sqrt(squared);
  for (let i = 0; i < values.length; i++) values[i] /= norm;
  return values;
}

export function checkModel(model) {
  if (typeof model !== 'string' || !model.trim()) throw new TypeError('Missing model key');
}

// Keep the weakest match at the root. Earlier input wins an exact tie.
const weaker = (a, b) => a.score < b.score || (a.score === b.score && a.order > b.order);

export function retain(heap, match, k) {
  if (heap.length < k) {
    let i = heap.length;
    while (i > 0) {
      const parent = Math.floor((i - 1) / 2);
      if (!weaker(match, heap[parent])) break;
      heap[i] = heap[parent];
      i = parent;
    }
    heap[i] = match;
  } else if (weaker(heap[0], match)) {
    let i = 0;
    while (2 * i + 1 < heap.length) {
      let child = 2 * i + 1;
      if (child + 1 < heap.length && weaker(heap[child + 1], heap[child])) child++;
      if (!weaker(heap[child], match)) break;
      heap[i] = heap[child];
      i = child;
    }
    heap[i] = match;
  }
}

export function createIndex(records) {
  const models = new Map();
  for (const {id, model, vector} of records) {
    checkModel(model);
    if (!(typeof id === 'string' && id.trim()) && !Number.isSafeInteger(id)) {
      throw new TypeError('Expected a recording ID');
    }
    if (!models.has(model)) models.set(model, {rows: new Map()});
    const group = models.get(model);
    if (group.rows.has(id)) throw new Error('Duplicate recording ID within model');
    const normalized = unit(vector, group.dimension);
    group.dimension = normalized.length;
    group.rows.set(id, normalized);
  }
  return {
    search({model, vector, k = 10, exclude = []}) {
      checkModel(model);
      if (!Number.isSafeInteger(k) || k < 0) throw new RangeError('Invalid k');
      if (!Array.isArray(exclude)) throw new TypeError('Expected an array of excluded IDs');
      const group = models.get(model);
      const query = unit(vector, group?.dimension);
      if (!group || !k) return [];
      const skipped = new Set(exclude);
      const heap = [];
      let order = 0;
      for (const [id, row] of group.rows) {
        if (skipped.has(id)) continue;
        let dot = 0;
        for (let i = 0; i < query.length; i++) dot += row[i] * query[i];
        retain(heap, {id, score: Math.max(-1, Math.min(1, dot)), order: order++}, k);
      }
      return heap.sort((a, b) => b.score - a.score || a.order - b.order)
        .map(({id, score}) => ({id, score}));
    }
  };
}
