// Half or double time scores up to 0.85 in v2/audio/descriptors.mjs, so that range cannot say the speed is the same.
const halfTime = 0.86
// Fixed wording for signals that a measurement can support. Song names never enter the text.
// Cut-offs are uncalibrated. Rhythm and production compare non-negative profiles, whose
// scores bunch near 1, so they need a higher score before being called similar.
const traits = {
  tempo: {name:'speed', high:0.8, low:0.4, same:'The speed is close.', other:'The speed is different.'},
  rhythm: {name:'beat pattern', high:0.8, low:0.5, same:'The beat repeats in a similar pattern.', other:'The beat repeats in a different pattern.'},
  timbre: {name:'tone', high:0.8, low:0.4, same:'The balance of low and high sound is similar.', other:'The balance of low and high sound is different.'},
  production: {name:'tone', high:0.95, low:0.8, same:'The balance of low and high sound is similar.', other:'The balance of low and high sound is different.'},
  harmony: {name:'notes', high:0.8, low:0.4, same:'It uses a similar mix of notes, though maybe in another key.', other:'It uses a different mix of notes.'},
  dynamics: {name:'loud and quiet range', high:0.8, low:0.4, same:'The gap between quiet and loud moments is similar.', other:'The gap between quiet and loud moments is different.'},
  structure: {name:'energy over time', high:0.8, low:0.4, same:'The energy follows a similar path.', other:'The energy follows a different path.'},
}
const unmeasured = {vocals:'vocals', instrumentation:'instruments', melody:'melody', atmosphere:'atmosphere'}
const wanted = {beat:['rhythm','tempo'], production:['production','timbre'], energy:['dynamics','structure'],
  harmony:['harmony'], vocals:[], atmosphere:[], section:['section']}
const labels = {beat:'the beat', production:'the production', energy:'energy', harmony:'harmony',
  vocals:'vocals', atmosphere:'atmosphere', section:'a part of the song'}
const leads = {beat:'beat', production:'tone', energy:'energy', harmony:'notes', section:'closest part'}
const inRange = x => Number.isFinite(x) && x >= 0 && x <= 1
const join = list => list.length < 2 ? list.join('') : list.slice(0,-1).join(', ') + ' and ' + list.at(-1)
const clock = seconds => Math.floor(Math.floor(seconds)/60) + ':' + String(Math.floor(seconds)%60).padStart(2,'0')

// Accepts one rankDetailed result. mode defaults to the focus on the result and only adds
// a limit when that focus had no usable measurement. Same input, same text.
export function explain(result, {mode = result?.focus?.mode} = {}) {
  if (!result?.evidence || !Number.isFinite(result.evidence.acoustic)) throw new TypeError('Expected a ranking result')
  const dimensions = result.evidence.dimensions ?? {}
  const has = name => Object.hasOwn(dimensions,name) && inRange(dimensions[name]?.score) && inRange(dimensions[name]?.confidence)
  const similar = [], different = [], limits = [], uncertain = []
  const names = {similar:[],different:[]}
  const verdicts = new Map()
  for (const [key,trait] of Object.entries(traits)) {
    if (!has(key) || dimensions[key].source !== 'measured') continue
    const {score,confidence} = dimensions[key]
    if (confidence < 0.6) { uncertain.push(trait.name); continue }
    const verdict = score >= trait.high ? 'similar' : score < trait.low ? 'different' : 'between'
    if (!verdicts.has(trait.name)) verdicts.set(trait.name,[])
    const octave = key === 'tempo' && verdict === 'similar' && score < halfTime
    verdicts.get(trait.name).push({verdict,trait:octave
      ? {...trait,same:'The beats line up, though one may count about twice as fast.'} : trait})
  }
  for (const [name,found] of verdicts) {
    // Two measurements of one trait count once, and only when they do not contradict each other.
    const clear = [...new Set(found.map(f=>f.verdict).filter(v=>v !== 'between'))]
    if (clear.length > 1) limits.push('Two measurements of ' + name + ' disagree, so it is left out.')
    if (clear.length !== 1) continue
    const {trait} = found.find(f=>f.verdict === clear[0])
    names[clear[0]].push(name)
    if (clear[0] === 'similar') similar.push(trait.same)
    else different.push(trait.other)
  }

  // Only name the focus when this song really has it. Otherwise overall sound decided.
  const lead = result.focus?.measured ? leads[result.focus.mode] : undefined
  let summary = lead ? `Picked for its ${lead}, along with overall sound.` : 'Picked by overall sound.'
  if (names.similar.length) summary += ' Similar in ' + join(names.similar) + '.'
  if (names.different.length) summary += ' Different in ' + join(names.different) + '.'
  const part = has('section') && result.sections?.[0]
  if (part && Number.isFinite(part.start) && Number.isFinite(part.end) && part.start >= 0 && part.end > part.start)
    summary += ' The closest part is ' + clock(part.start) + ' to ' + clock(part.end) + '.'

  const doubtful = [...new Set(uncertain)].filter(name=>!verdicts.has(name))
  if (doubtful.length) limits.push('Not sure enough to compare ' + join(doubtful) + '.')
  const estimated = [...new Set([...Object.keys(unmeasured),...Object.keys(traits)]
    .filter(key=>has(key) && (Object.hasOwn(unmeasured,key) || dimensions[key].source !== 'measured'))
    .map(key=>unmeasured[key] ?? traits[key].name))]
  if (estimated.length) limits.push('Estimates of ' + join(estimated) + ' affected the order but were not measured directly.')
  if (!verdicts.size) limits.push(doubtful.length || estimated.length
    ? 'No single trait was measured clearly.' : 'Only overall sound could be compared.')
  else if (!(result.confidence >= 0.5)) limits.push('Only a few traits could be measured, so this is a loose guide.')
  if (Object.hasOwn(wanted,mode ?? '') && !wanted[mode].some(key=>has(key) && dimensions[key].confidence >= 0.6))
    limits.push('You asked for ' + labels[mode] + ', but it could not be measured well enough ' +
      (result.focus?.seed === false ? 'in the song you chose.' : 'here.'))
  if (result.evidence.taste) limits.push('Your ratings also moved it slightly.')
  if (result.evidence.graph) limits.push('Its links to other songs also moved it slightly.')
  if (result.evidence.steer) limits.push('Your more or less like this choices also moved it.')
  return {summary,similar,different,limits}
}
