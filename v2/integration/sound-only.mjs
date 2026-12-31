// Orders songs the live app has already heard by audio fingerprint alone.
// Listener overlap, producers, genre tags, popularity and ratings are not accepted here,
// so they cannot influence the order. The caller removes blocked and recently shown songs.
import {rankDetailed} from '../ranking/index.mjs'

const usable = (vector, length) => vector?.length === length && vector.some(x => x !== 0) && vector.every(Number.isFinite)

// seeds: [{id?, emb, weight?}]. songs: [{id, emb, artistKey}]. perSeed shares the list between seeds.
export function soundOnly({model, seeds, songs, limit=15, perSeed=false}) {
  const length = seeds[0]?.emb?.length
  if (!length || !seeds.every(s => usable(s.emb, length))) throw new TypeError('Seeds need fingerprints from one model')
  const originals = new Map()
  const candidates = []
  for (const s of songs) {
    // One damaged fingerprint must not stop the comparison.
    if (!usable(s.emb, length)) continue
    const id = String(s.id)
    originals.set(id, s.id)
    candidates.push({id, model, vector:s.emb, artistId:s.artistKey})
  }
  return rankDetailed({
    query:{model, seeds:seeds.map((s, i) => ({id:String(s.id ?? 'seed:' + i), model, vector:s.emb, weight:s.weight ?? 1}))},
    candidates,
    preferences:{mode:'closest', strategy:perSeed && seeds.length > 1 ? 'individual' : 'blend', onePerArtist:true, limit},
  }).map(({id, evidence}) => ({id:originals.get(id), similarity:evidence.acoustic}))
}
