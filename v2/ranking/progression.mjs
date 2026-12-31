import { summarizeSections } from '../audio/index.mjs'
import { similarity } from './playlist.mjs'

// Keep independent windows. Compare by relative sequence position, allowing
// different window counts without repeating a single clip as multiple votes.
export function timeline(windows,model,dimension) {
  const result = []
  const ordered = windows.filter(w => w.quality !== 0 && (w.model === undefined || w.model === model))
    .sort((a,b)=>a.start-b.start || a.end-b.end)
  for (const w of ordered) {
    if (result.length && w.start < result.at(-1).end) continue
    const {vector} = summarizeSections([w])
    if (vector.length !== dimension) throw new RangeError('Section dimension mismatch')
    result.push({vector,end:w.end,quality:w.quality ?? 1})
  }
  return result
}

export function progression(a,b) {
  const count = Math.min(a.length,b.length)
  if (count < 2) return
  const pairs = []
  for (let i=0;i<count;i++) {
    const at = rows => rows[Math.round(i*(rows.length-1)/(count-1))]
    const left = at(a), right = at(b)
    pairs.push({score:similarity(left,right),quality:Math.min(left.quality,right.quality)})
  }
  // Discard the strongest pair so an isolated coincidence cannot lift the score.
  pairs.sort((x,y)=>y.score-x.score)
  const support = pairs.slice(1)
  const mass = support.reduce((sum,p)=>sum+p.quality,0)
  const score = support.reduce((sum,p)=>sum+p.score*p.quality,0)/mass
  return {score,confidence:Math.min(pairs[0].quality,mass/support.length)}
}
