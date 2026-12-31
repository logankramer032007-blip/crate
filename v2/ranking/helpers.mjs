import { summarizeSections } from '../audio/index.mjs'
import { similarity } from './playlist.mjs'
const inRange = (x, min, max) => Number.isFinite(x) && x >= min && x <= max

function checkId(id) {
  if (typeof id !== 'string' || !id.trim() || id !== id.trim())
    throw new TypeError('Expected canonical recording ID')
}

// A seed votes like a normalized audio window. Scale relative weights to [0,1].
function centroid(model, seeds) {
  let peak = 0
  for (const {model: key = model, weight = 1} of seeds) {
    if (key !== model || !Number.isFinite(weight) || weight < 0)
      throw new RangeError('Invalid seed model or weight')
    peak = Math.max(peak, weight)
  }
  if (!peak) throw new RangeError('Expected positive seed weight')
  return summarizeSections(seeds.map(({vector, weight = 1}, start) =>
    ({start, end: start + 1, vector, quality: weight / peak}))).vector
}

function matches(windows, model, target, quality = false) {
  const sections = []
  for (const window of windows) {
    if (window.model !== undefined && window.model !== model) continue
    if (window.quality === 0) continue
    const {vector} = summarizeSections([window])
    if (vector.length !== target.length) throw new RangeError('Section dimension mismatch')
    const score = vector.reduce((sum, x, i) => sum + x * target[i], 0)
    sections.push({...(quality ? {quality:window.quality ?? 1} : {}), start: window.start, end: window.end, score: Math.min(1, Math.max(-1, score))})
  }
  return sections.sort((a,b) => b.score - a.score || a.start - b.start || a.end - b.end)
}

// Put one signal's scores for one query on a shared scale. The pool median maps to 0.5.
// The spread has a lower limit so tiny differences are not magnified into strong evidence.
function calibrator(values) {
  if (!values.length || !values.every(Number.isFinite)) throw new RangeError('Expected finite scores')
  const median = list => {
    const sorted = [...list].sort((a,b)=>a-b), half = sorted.length >> 1
    return sorted.length % 2 ? sorted[half] : (sorted[half-1]+sorted[half])/2
  }
  const middle = median(values)
  const spread = Math.max(0.05, 1.4826*median(values.map(x=>Math.abs(x-middle))))
  return x => 1/(1+Math.exp(-(x-middle)/spread))
}

// observations: one {signal: score} object per candidate. Missing signals stay missing.
function calibrateSignals(observations) {
  const values = new Map()
  for (const row of observations) for (const [name,score] of Object.entries(row)) {
    if (!values.has(name)) values.set(name,[])
    values.get(name).push(score)
  }
  return new Map(Array.from(values,([name,scores])=>[name,calibrator(scores)]))
}

function repeated(a,b) {
  const same = key => a[key] && a[key] === b[key]
  return Math.max(same('artistId') ? 0.09 : 0, same('albumId') ? 0.08 : 0, same('producerId') ? 0.04 : 0)
}

// Maximal marginal relevance over {row,bucket,result}. Order changes, scores do not.
// The floor is checked here too, so diversity alone can never admit a weak acoustic match.
function diversify(items, {floor,lambda=0.7,limit=items.length,onePerArtist=false}) {
  if (!inRange(floor,-1,1) || !inRange(lambda,0,1)) throw new RangeError('Invalid diversity options')
  let pool = items.filter(({result})=>result.evidence.acoustic >= floor)
    .map(item=>({item,redundancy:0,repeat:0}))
  const chosen = [], counts = new Map()
  const value = ({item,redundancy,repeat}) => lambda*item.result.score-(1-lambda)*redundancy-repeat
  // Songs without a requested focus signal come after those with it, whatever variety they add.
  const tier = ({item}) => item.result.focus?.measured === false ? 1 : 0
  const used = ({item}) => counts.get(item.bucket) ?? 0
  while (pool.length && chosen.length < limit) {
    let best = pool[0]
    for (const next of pool) {
      const order = tier(best)-tier(next) || used(best)-used(next) || value(next)-value(best)
      if (order > 0 || (order === 0 && next.item.row.id < best.item.row.id)) best = next
    }
    const {item,redundancy} = best
    chosen.push({...item.result,evidence:{...item.result.evidence,redundancy}})
    counts.set(item.bucket,used(best)+1)
    pool = pool.filter(next=>{
      if (next === best || (onePerArtist && item.row.artistId && item.row.artistId === next.item.row.artistId)) return false
      next.redundancy = Math.max(next.redundancy,similarity(item.row,next.item.row))
      next.repeat = Math.max(next.repeat,repeated(item.row,next.item.row))
      return true
    })
  }
  return chosen
}

export { calibrator, calibrateSignals, diversify, repeated, inRange, checkId, centroid, matches }
