import { summarizeSections } from '../audio/index.mjs'

export function normalized(rows, model) {
  if (typeof model !== 'string' || !model.trim()) throw new TypeError('Missing model')
  const units = rows.map(row => {
    if (row.model !== model) throw new TypeError('Mixed models')
    return {...row, vector:summarizeSections([{start:0,end:1,vector:row.vector}]).vector}
  })
  if (units.some(row => row.vector.length !== units[0].vector.length))
    throw new RangeError('Dimension mismatch')
  return units
}

export function similarity(a,b) {
  return Math.max(-1, Math.min(1, a.vector.reduce((s,x,i) => s + x*b.vector[i],0)))
}

function unique(rows) {
  const seen = new Set()
  return rows.filter(({id}) => {
    if (typeof id !== 'string' || !id.trim() || id !== id.trim()) throw new TypeError('Invalid ID')
    if (seen.has(id)) return false
    seen.add(id)
    return true
  })
}

// Greedy leader clustering with deterministic anchors. Use only on playlist-sized inputs.
export function clusterPlaylist(rows, threshold = 0.7) {
  if (!Number.isFinite(threshold) || threshold < 0 || threshold > 1) throw new RangeError('Invalid threshold')
  if (!rows.length) return []
  const groups = []
  for (const row of unique(normalized(rows,rows[0].model)).sort((a,b) => a.id < b.id ? -1 : 1)) {
    let best, high = threshold
    for (const group of groups) {
      const score = similarity(group[0],row)
      if (score >= high) { best = group; high = score }
    }
    if (best) best.push(row)
    else groups.push([row])
  }
  return groups.map(group => {
    const {vector} = summarizeSections(group.map(({vector},start) => ({vector,start,end:start+1})))
    group.sort((a,b) => similarity(b,{vector}) - similarity(a,{vector}))
    return {ids:group.map(r=>r.id), representative:group[0].id, vector, model:group[0].model,
      isolated:group.length === 1 && groups.length > 1}
  })
}

// Rising energy, scaled within this playlist because raw loudness has no fixed range.
// Similar songs are kept together only among energies within 5% of the playlist's range,
// so any dip is at most that large. Songs without energy follow their closest match.
export function orderPlaylist(rows) {
  if (!rows.length) return []
  const pool = unique(normalized(rows,rows[0].model))
  const known = pool.filter(row=>Number.isFinite(row.energy) && row.energy >= 0)
    .sort((a,b)=>a.energy-b.energy)
  const range = known.length ? known.at(-1).energy-known[0].energy : 0
  const nearest = (row,list) => {
    let best = 0
    for (let i=1;i<list.length;i++) if (similarity(row,list[i]) > similarity(row,list[best])) best = i
    return best
  }
  const chain = (list,window) => {
    const order = [], left = [...list]
    while (left.length) {
      const near = window ? left.filter(row=>row.energy <= left[0].energy+0.05*range) : left
      order.push(left.splice(order.length ? nearest(order.at(-1),near) : 0,1)[0])
    }
    return order
  }
  const order = chain(known,true)
  const unknown = pool.filter(row=>!known.includes(row))
  if (!order.length) return chain(unknown,false).map(row=>row.id)
  for (const row of unknown) order.splice(nearest(row,order)+1,0,row)
  return order.map(row=>row.id)
}
