import { rankDetailed } from './index.mjs'
import { inRange } from './helpers.mjs'

const actions = ['closer','more','less','artists','explore']
const maxReferences = 5

// Re-rank an existing shortlist from its stored fingerprints and similarities. Nothing is analyzed.
// request: {query,candidates,preferences}. Returns a new request, so keep the old one to undo.
// more and less need the id of a candidate. limits explains, in plain words, what could not be done.
export function refine(request, {type,id} = {}) {
  if (!actions.includes(type)) throw new RangeError('Unknown refinement')
  const {query,candidates} = request
  const preferences = {...request.preferences}
  const baseFloor = request.baseFloor ?? preferences.floor ?? 0.5
  const limits = []

  if (type === 'closer') {
    // Keep the closer half of what is shown now. The floor only ever rises here.
    const scores = rankDetailed(request).map(r=>r.evidence.acoustic).sort((a,b)=>a-b)
    const next = scores[scores.length >> 1]
    if (scores.length && next > scores[0]) preferences.floor = Math.max(preferences.floor ?? baseFloor,next)
    else limits.push('There is nothing closer in this list.')
    if ([undefined,'balanced','underground','cross-genre','deep'].includes(preferences.mode))
      preferences.mode = 'closest'
    preferences.diversity = false
  }

  if (type === 'more' || type === 'less') {
    const reference = candidates.find(row=>row.id === id && row.model === query.model && row.vector != null)
    if (!reference) throw new RangeError('Choose a song from this list')
    // The original songs stay the query, so the floor still protects the first request.
    preferences.steer = [...(preferences.steer ?? []).filter(s=>s.id !== id),
      {id,vector:reference.vector,direction:type === 'more' ? 1 : -1}].slice(-maxReferences)
  }

  if (type === 'artists') {
    preferences.artistFilter = 'new'
    preferences.onePerArtist = true
    if (query.seeds.some(s=>!s.artistId))
      limits.push('The artist of a chosen song is unknown, so that artist may still appear.')
    if (candidates.some(row=>!row.artistId)) limits.push('Songs with an unknown artist were left out.')
  }

  if (type === 'explore') {
    const lambda = preferences.diversity?.method === 'mmr' ? preferences.diversity.lambda ?? 0.7 : 0.7
    if (!inRange(lambda,0,1)) throw new RangeError('Invalid diversity options')
    // Undo any earlier tightening, but never go below the floor of the first request.
    preferences.floor = baseFloor
    preferences.diversity = {method:'mmr',lambda:Math.min(lambda,Math.max(0.5,Math.round(lambda*10-1)/10))}
    if ([undefined,'balanced','closest'].includes(preferences.mode)) preferences.mode = 'deep'
  }

  const next = {...request,query,candidates,preferences,baseFloor}
  return {request:next,results:rankDetailed(next),limits}
}
