import {summarizeSections} from '../audio/index.mjs'
import {createIndex} from '../catalog/index.mjs'

// Build once per authorized library snapshot. Only accept known model versions.
// Crate's legacy song objects store embeddings in emb.
export function librarySearch(songs, model) {
  if (typeof model !== 'string' || !model.trim()) throw new TypeError('Specify model version')
  const records = []
  for (const s of songs) {
    if (s.model !== model || !s.emb) continue
    records.push({id:s.id, model, vector:s.emb})
  }
  const index = createIndex(records)
  return {
    size: records.length,
    search(seed, {section, k=15, exclude=[]}={}) {
      if (seed.model !== model) throw new TypeError('Incompatible seed model')
      if (!Array.isArray(exclude)) throw new TypeError('Expected excluded IDs')
      let vector = seed.emb
      if (section !== undefined) {
        const window = seed.sections?.[section]
        if (!Number.isSafeInteger(section) || section < 0 || !window)
          throw new RangeError('Unknown section')
        vector = summarizeSections([window]).vector
      } else if (seed.sections?.length) {
        vector = summarizeSections(seed.sections).vector
      }
      return index.search({model, vector, k, exclude:[...exclude, seed.id]})
    }
  }
}
