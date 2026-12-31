import { timeline, progression } from './progression.mjs'
import { inRange, checkId, centroid, matches, calibrator, calibrateSignals, diversify, repeated } from './helpers.mjs'
import { normalized, similarity, clusterPlaylist } from './playlist.mjs'

// Signals in one family overlap, so they share one budget instead of each adding weight.
const families = [{vocals:10}, {rhythm:10,tempo:5}, {production:10,timbre:10}, {instrumentation:8},
  {melody:5,harmony:5}, {atmosphere:5,dynamics:5,structure:4}]
const focus = {production:['production','timbre'], vocals:['vocals'], beat:['rhythm','tempo'],
  atmosphere:['atmosphere'], section:['section'], closest:[],
  energy:['dynamics','structure'], harmony:['harmony','melody']}
// Small families need a larger boost to reach the 30 units that a focused beat or production has.
const boosts = {energy:6, harmony:6}
const modes = ['balanced',...Object.keys(focus),'underground','cross-genre','deep']
const calibrationMinimum = 8
// Below this confidence a focus signal is treated as missing.
const focusMinimum = 0.2
const closestBonus = 0.05

function usable(signal) {
  return ['validated','measured'].includes(signal?.source) && inRange(signal.score,0,1) &&
    inRange(signal.confidence,0,1) && signal.confidence > 0
}

// Whether the chosen songs have the focus signal: true, false, or null when nothing shows it.
// A comparison can only exist if the seed was measured too.
function seedMeasured(names,seeds,candidates,model) {
  if (names.includes('section')) return true
  if (candidates.some(row=>row.model === model && names.some(n=>usable(row.similarities?.[n])))) return true
  let known = false
  for (const seed of seeds) {
    const descriptors = seed.descriptors ?? seed.source?.descriptors
    const parts = seed.source?.sections ?? (seed.source ? [seed.source] : [])
    for (const name of names) {
      const found = [...parts.map(p=>p.features?.[name]),descriptors?.[name]].filter(x=>x !== undefined)
      if (found.some(x=>Array.isArray(x) ? x.length : x)) return true
      if (found.length) known = true
    }
  }
  return known ? false : null
}
const strategies = ['blend','shared','individual','priority','bridge','exclude','clusters']

function prepare({model,seeds}, {strategy='blend',focusIndex=0}) {
  if (!strategies.includes(strategy)) throw new RangeError('Unknown strategy')
  if (!Number.isSafeInteger(focusIndex) || !seeds[focusIndex]) throw new RangeError('Invalid focus')
  const units = normalized(seeds.map((s,i) => {
    if (Object.hasOwn(s,'id')) checkId(s.id)
    if (s.weight !== undefined && (!Number.isFinite(s.weight) || s.weight < 0))
      throw new RangeError('Invalid weight')
    return {model,weight:1,...s,id:String(i)}
  }),model)
  const active = units.filter(s=>s.weight > 0)
  if (!active.length) throw new RangeError('No active seeds')
  const selected = units[focusIndex]
  if (strategy === 'clusters' || strategy === 'individual') {
    const groups = strategy === 'clusters' ? clusterPlaylist(active).map(group =>
      ({vector:centroid(model,group.ids.map(i=>units[i]))})) : active
    return row => {
      const scores = groups.map(s=>similarity(s,row))
      const acoustic = Math.max(...scores)
      const bucket = scores.indexOf(acoustic)
      return {acoustic,target:groups[bucket],bucket}
    }
  }
  const positive = strategy === 'exclude' ? active.filter(s=>s !== selected) : active
  const target = {vector:centroid(model,positive)}
  return row => {
    let acoustic = similarity(target,row)
    const scores = positive.map(s=>similarity(s,row))
    if (strategy === 'shared') acoustic = Math.min(...scores)
    if (strategy === 'bridge') acoustic = (acoustic + Math.min(...scores))/2
    if (strategy === 'priority') acoustic = 0.7*similarity(selected,row)+0.3*acoustic
    if (strategy === 'exclude') acoustic -= 0.25*Math.max(0,similarity(selected,row))
    return {acoustic,target:strategy === 'priority' ? selected : target}
  }
}

// Everything measured for one candidate, before any weighting.
function collect(row, {target}, prefs) {
  const sections = prefs.useSections === false ? [] : matches(row.sections ?? [],row.model,target.vector,true)
  const support = sections.find(s=>s.start >= sections[0].end || s.end <= sections[0].start)
  const motion = support && prefs.sequence?.length >= 2
    ? progression(prefs.sequence,timeline(row.sections,row.model,target.vector.length)) : undefined
  const groups = []
  if (support) groups.push([{name:'section',score:support.score,
    confidence:Math.min(support.quality,sections[0].quality),weight:motion && prefs.mode !== 'closest' ? 10 : 15}])
  // In closest mode progression joins the section budget, so measuring it cannot take weight away.
  if (motion && prefs.mode === 'closest') groups[0].push({name:'progression',...motion,weight:5})
  else if (motion) groups.push([{name:'progression',...motion,weight:5}])
  for (const family of families) {
    const group = []
    for (const [name,weight] of Object.entries(family)) {
      const signal = row.similarities?.[name]
      if (!usable(signal)) continue
      group.push({name,score:signal.score,confidence:signal.confidence,weight,source:signal.source})
    }
    if (group.length) groups.push(group)
  }
  return {sections,groups}
}

const observed = ({match,groups}) => Object.fromEntries([['acoustic',match.acoustic],
  ...groups.flat().filter(s=>s.confidence).map(s=>[s.name,s.score])])

function scoreRow({row,match,sections,groups}, prefs, scale) {
  const {acoustic,bucket} = match
  const {mode,graph,taste} = prefs
  const onScale = (name,score) => scale?.get(name)?.(score) ?? score
  const dimensions = {}
  let mass = 30, support = 0
  let total = onScale('acoustic',acoustic)*mass
  let coverage = 30
  for (const group of groups) {
    let units = 0, best = 0, share = 0, mean = 0, covered = 0
    for (const {name,score,confidence,weight,source} of group) {
      const value = onScale(name,score)
      const effective = weight*confidence*(focus[mode]?.includes(name) ? boosts[mode] ?? 3 : 1)
      // The strongest signal sets the family's weight. The others only move its average.
      units = Math.max(units,effective)
      share += effective
      if (effective) mean += (value-mean)*effective/share
      covered = Math.max(covered,weight*confidence)
      best = Math.max(best,weight*confidence*Math.max(0,2*value-1))
      dimensions[name] = {score,confidence}
      if (source) dimensions[name].source = source
      if (scale?.has(name)) dimensions[name].calibrated = value
    }
    total += units*mean
    mass += units
    support += best
    coverage += covered
  }
  const evidence = {acoustic,dimensions}
  if (scale) evidence.calibrated = onScale('acoustic',acoustic)
  // Closest follows overall sound. Good measurements separate near ties. Missing or poor
  // ones count as neutral, so measuring more never lowers a score.
  let score = mode === 'closest' ? onScale('acoustic',acoustic)+closestBonus*support/63 : total/mass
  const edge = graph?.get(row.id)
  if (inRange(edge?.strength,0,1) && inRange(edge.confidence,0,1)) {
    evidence.graph = 0.04*edge.strength*edge.confidence
    score += evidence.graph
  }
  const adjustment = taste?.get(row.id)
  if (inRange(adjustment,-0.05,0.05)) {
    evidence.taste = 0.6*adjustment
    score += evidence.taste
  }
  if (mode === 'underground' && inRange(row.popularity,0,1)) score += 0.04*(1-row.popularity)
  if (mode === 'cross-genre' && row.genre && prefs.genres.size && !prefs.genres.has(row.genre)) score += 0.04
  if (mode === 'deep' && row.unfamiliar === true) score += 0.04
  const clear = Object.keys(dimensions).filter(k=>dimensions[k].confidence >= 0.6)
  const similar = clear.filter(k=>dimensions[k].score >= 0.75)
  const different = clear.filter(k=>dimensions[k].score < 0.4)
  let explanation = 'Compared by overall sound.'
  if (similar.length) explanation += ' Similar signals in ' + similar.join(', ') + '.'
  if (different.length) explanation += ' Different signals in ' + different.join(', ') + '.'
  return {row,bucket,result:{id:row.id,score,evidence,sections,explanation,confidence:coverage/93}}
}

// Songs without the requested focus signal always follow those with it.
const tier = item => item.result.focus?.measured === false ? 1 : 0

// Greedy diversity penalty relative to each previously selected recording.
function select(pool,{limit,floor,diversity,onePerArtist}) {
  if (diversity?.method === 'mmr') return diversify(pool,{...diversity,floor,limit,onePerArtist})
  if (!diversity && !onePerArtist && pool.every(item=>item.bucket === undefined))
    return pool.sort((x,y)=>tier(x)-tier(y) || y.result.score-x.result.score || (x.row.id < y.row.id ? -1 : 1))
      .map(item=>item.result).slice(0,limit)
  const results = [], counts = new Map()
  while (pool.length && results.length < limit) {
    let best = 0
    const priority = item => (counts.get(item.bucket) ?? 0) - item.result.score/10
    for (let i=1;i<pool.length;i++) {
      const diff = tier(pool[i])-tier(pool[best]) || priority(pool[i])-priority(pool[best])
      if (diff < 0 || (diff === 0 && pool[i].row.id < pool[best].row.id)) best = i
    }
    const {row,bucket,result} = pool.splice(best,1)[0]
    results.push(result)
    counts.set(bucket,(counts.get(bucket) ?? 0)+1)
    pool = pool.filter(item=>{
      if (onePerArtist && row.artistId && row.artistId === item.row.artistId) return false
      if (diversity) {
        const penalty = Math.max(repeated(row,item.row), similarity(row,item.row)>0.995 ? 0.05 : 0)
        const previous = item.penalty ?? 0
        item.penalty = Math.max(previous,penalty)
        item.result.score -= item.penalty-previous
      }
      return true
    })
  }
  return results
}

// "More like this" and "less like this". Each reference is centred on the pool, so it
// separates candidates even when every fingerprint is close. Bounded at 0.1 in total.
function steering(pool,steer,model) {
  if (!steer?.length || !pool.length) return
  const references = normalized(steer.map(s=>{
    if (s.direction !== 1 && s.direction !== -1) throw new RangeError('Invalid steering direction')
    return {model,...s}
  }),model)
  if (references[0].vector.length !== pool[0].row.vector.length) throw new RangeError('Dimension mismatch')
  const shifts = pool.map(()=>0)
  for (const reference of references) {
    const scores = pool.map(({row})=>similarity(reference,row))
    const scale = calibrator(scores)
    scores.forEach((x,i)=>{ shifts[i] += 0.1*reference.direction*(2*scale(x)-1)/references.length })
  }
  return shifts
}

// Experimental, for a preauthorized shortlist. Confidence denotes feature coverage,
// not a calibrated prediction. Similarities must refer to this specific query.
export function rankDetailed({query,candidates,preferences={}}) {
  const {model,seeds} = query
  const {floor=0.5,limit=candidates.length,mode='balanced',artistFilter='all'} = preferences
  if (!modes.includes(mode) || !inRange(floor,-1,1) || !Number.isSafeInteger(limit) || limit<0)
    throw new RangeError('Invalid ranking options')
  const evaluate = prepare(query,preferences)
  const source = seeds[0].source
  const sequence = preferences.useProgression === true && preferences.useSections !== false &&
    seeds.length === 1 && source?.sections && (source.model === undefined || source.model === model)
    ? timeline(source.sections,model,seeds[0].vector.length) : undefined
  const ids = new Set([...seeds,...(preferences.steer ?? [])].map(s=>s.id))
  const artists = new Set(seeds.map(s=>s.artistId).filter(Boolean))
  const genres = new Set(seeds.map(s=>s.genre).filter(Boolean))
  const seen = new Set()
  const pool = []
  for (const row of normalized(candidates.filter(r=>r.model === model && r.vector != null &&
    (r.eligible === undefined || r.eligible === true) && !r.rejected && r.available !== false),model)) {
    checkId(row.id)
    if (ids.has(row.id) || seen.has(row.id)) continue
    if (artistFilter === 'new' && (!row.artistId || artists.has(row.artistId))) continue
    if (artistFilter === 'existing' && !artists.has(row.artistId)) continue
    if (row.vector.length !== seeds[0].vector.length) throw new RangeError('Dimension mismatch')
    const match = evaluate(row)
    if (match.acoustic < floor) continue
    seen.add(row.id)
    pool.push({row,match,...collect(row,match,{...preferences,mode,sequence})})
  }
  // Too few candidates cannot define a scale, so small pools keep their raw scores.
  const scale = preferences.calibrate === true && pool.length >= calibrationMinimum
    ? calibrateSignals(pool.map(observed)) : undefined
  const shifts = steering(pool,preferences.steer,model)
  const names = mode === 'closest' ? undefined : focus[mode]
  const seed = names && seedMeasured(names,seeds,candidates,model)
  const items = pool.map((entry,i)=>{
    const item = scoreRow(entry,{...preferences,mode,genres},scale)
    if (names) item.result.focus = {mode,seed,
      measured:names.some(n=>item.result.evidence.dimensions[n]?.confidence >= focusMinimum)}
    if (shifts) {
      item.result.evidence.steer = shifts[i]
      item.result.score += shifts[i]
    }
    if (entry.row.recent === true) item.result.score -= 0.06
    return item
  })
  const missing = items.filter(tier).length, measured = items.length-missing
  const results = select(items,{...preferences,limit,floor})
  // Overall status for the caller. Not enumerable, so the return value is still a plain list.
  if (names) Object.defineProperty(results,'focus',{value:{mode,seed,measured,missing}})
  return results
}
