import { inRange, checkId, centroid, matches } from './helpers.mjs'
import { createIndex } from '../catalog/index.mjs'

// Offline only. Callers must supply authorized candidates and canonical IDs.
// Optional graph and taste Maps hold already resolved signals by recording ID.
// Scores include additive bonuses and may exceed 1.
export function rank({query, candidates, preferences = {}}) {
  const {model, seeds} = query
  const {floor = 0.5, graph, taste, onePerArtist = false, useSections = false} = preferences
  if (!inRange(floor, -1, 1)) throw new RangeError('Invalid acoustic floor')
  for (const seed of seeds) if (Object.hasOwn(seed, 'id')) checkId(seed.id)
  for (const candidate of candidates) checkId(candidate.id)
  const vector = centroid(model, seeds)
  const excluded = new Set(seeds.map(seed => seed.id))
  const pool = candidates.filter(row => row.model === model && row.vector != null &&
    (row.eligible === undefined || row.eligible === true) && !excluded.has(row.id))
  const byId = new Map(pool.map(row => [row.id, row]))
  const hits = createIndex(pool).search({model, vector, k: pool.length})
  const results = []
  for (const {id, score: acoustic} of hits) {
    if (acoustic < floor) break
    const row = byId.get(id)
    const evidence = {acoustic}
    const sections = useSections ? matches(row.sections ?? [], model, vector) : []
    // Require corroboration from a second, non-overlapping window.
    const support = sections.find(s => s.start >= sections[0].end || s.end <= sections[0].start)
    let score = acoustic
    if (support && support.score > acoustic) {
      evidence.section = 0.2 * (support.score - acoustic)
      score += evidence.section
    }
    const edge = graph?.get(id)
    if (inRange(edge?.strength, 0, 1) && inRange(edge.confidence, 0, 1)) {
      evidence.graph = 0.05 * edge.strength * edge.confidence
      score += evidence.graph
    }
    const adjustment = taste?.get(id)
    if (inRange(adjustment, -0.05, 0.05)) {
      evidence.taste = adjustment
      score += adjustment
    }
    results.push({id, score, evidence, sections})
  }
  results.sort((a,b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  if (!onePerArtist) return results
  const seen = new Set()
  return results.filter(({id}) => {
    const key = byId.get(id).artistId
    if (key == null || key === '') return true
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

export { clusterPlaylist, orderPlaylist } from './playlist.mjs'
export { rankDetailed } from './detailed.mjs'
export { calibrator, calibrateSignals } from './helpers.mjs'
