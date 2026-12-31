// Sound search engine for v2/ui/sound.mjs (contract sound-ui-v1, documented there).
// Everything stays on this device: no network, no legacy databases, no listener data.
import {pcmModel, compareFeatures} from '../audio/pcm.mjs'
import {compareDescriptors, DESCRIPTOR_VERSION} from '../audio/descriptors.mjs'
import {openStore, memoryBackend} from '../catalog/store.mjs'
import {openWorkerStore} from '../catalog/store-client.mjs'
import {decode as decodeVector} from '../catalog/record.mjs'
import {rankDetailed} from '../ranking/index.mjs'
import {refine as adjust} from '../ranking/refine.mjs'
import {explain} from '../ranking/explain.mjs'
import {createProfiles, contextOf} from '../taste/profiles.mjs'

const rate = 24000
const maxBytes = 64*1024*1024, maxSeconds = 900, minSeconds = 3
const shortlist = 300            // Closest songs by fingerprint that get the detailed comparison.
const partShortlist = 2000       // A part can hide inside a song that differs overall, so look much further.
const keptTokens = 8
// 'balanced' weighs the fingerprint with every clear measurement. On synthetic music with known answers it
// beat fingerprint order on each seed tried (see benchmark.mjs). Real songs and listeners may disagree.
const modes = {closest:'balanced', rhythm:'beat', harmony:'harmony', energy:'energy'}
const asked = {rhythm:'a clear beat', harmony:'clear notes', energy:'clear energy changes'}
const measurable = ['tempo','harmony','dynamics']

const dot = (a, b) => { let sum = 0; for (let i = 0; i < a.length; i++) sum += a[i]*b[i]; return sum }
function unitVector(vectors) {
  const sum = Float64Array.from({length:vectors[0].length}, (_, i) => vectors.reduce((total, v) => total + v[i], 0))
  const length = Math.sqrt(dot(sum, sum)) || 1
  return sum.map(x => x/length)
}
const fail = (code, message = code) => Object.assign(new Error(message), {code})
const storageCodes = {quota:'storage-full', closed:'storage-unavailable', storage:'storage-unavailable',
  corrupt:'storage-unavailable', unsupported:'storage-unavailable'}
async function stored(work) {
  try { return await work } catch (error) {
    if (error?.name === 'CatalogError' && Object.hasOwn(storageCodes, error.code)) throw Object.assign(fail(storageCodes[error.code], error.message), {cause:error.cause})
    throw error
  }
}

// Read the length first, so a very long file is refused before it is unpacked into memory.
function readDuration(file, signal) {
  return new Promise((resolve, reject) => {
    const audio = new Audio(), url = URL.createObjectURL(file)
    const done = (settle, value) => { URL.revokeObjectURL(url); audio.removeAttribute('src'); clearTimeout(timer); settle(value) }
    const timer = setTimeout(() => done(resolve, null), 10000)
    signal?.addEventListener('abort', () => done(reject, signal.reason), {once:true})
    audio.preload = 'metadata'
    audio.onloadedmetadata = () => done(resolve, Number.isFinite(audio.duration) ? audio.duration : null)
    audio.onerror = () => done(resolve, null)
    audio.src = url
  })
}
async function decodeFile(file, bytes, signal) {
  const duration = await readDuration(file, signal)
  if (duration > maxSeconds) throw fail('too-long')
  signal?.throwIfAborted()
  let audio
  try { audio = await new OfflineAudioContext(1, 1, rate).decodeAudioData(bytes) } catch { throw fail('unsupported') }
  if (audio.duration > maxSeconds) throw fail('too-long')
  return Array.from({length:audio.numberOfChannels}, (_, c) => audio.getChannelData(c).slice())
}
function measureInWorker(channels, signal, onProgress) {
  signal?.throwIfAborted()
  const worker = new Worker(new URL('./sound-worker.mjs', import.meta.url), {type:'module'})
  return new Promise((resolve, reject) => {
    signal?.addEventListener('abort', () => reject(signal.reason), {once:true})
    worker.onerror = event => { event.preventDefault?.(); reject(fail('worker')) }
    worker.onmessage = ({data}) => {
      if (data.error) reject(fail(data.silent ? 'silent' : 'unsupported', data.error))
      else if (data.result) resolve(data.result)
      else onProgress?.(data.progress)
    }
    worker.postMessage({channels, rate}, channels.map(c => c.buffer))
  }).finally(() => worker.terminate())
}

// Ratings live in their own small database because they can outgrow localStorage.
export function ratingStorage(name = 'crate-v2-ratings') {
  let open, failure
  const use = (mode, work) => {
    open ??= new Promise((resolve, reject) => {
      const request = indexedDB.open(name, 1)
      request.onupgradeneeded = () => request.result.createObjectStore('state')
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    }).catch(error => { open = undefined; throw error })
    return open.then(db => new Promise((resolve, reject) => {
      const tx = db.transaction('state', mode), request = work(tx.objectStore('state'))
      tx.oncomplete = () => resolve(request.result)
      tx.onabort = () => reject(tx.error)
    }))
  }
  return {read:() => use('readonly', s => s.get('profile')),
    // Read, change and write in one transaction, so two open tabs cannot undo each other.
    update:change => use('readwrite', s => {
      const request = s.get('profile')
      request.onsuccess = () => {
        try { s.put(change(request.result), 'profile') } catch (error) { failure = error; request.transaction.abort() }
      }
      return request
    }).catch(error => { const known = failure; failure = undefined; throw known ?? error }),
    clear:() => use('readwrite', s => s.clear())}
}

// Every option is a seam for tests or a future listening model. The page passes none.
export function createEngine({connect, ratings, decode = decodeFile, measure = measureInWorker, model = pcmModel(rate), dimension = 48, hash,
  channel = () => globalThis.BroadcastChannel ? new BroadcastChannel('crate-v2-sound') : null} = {}) {
  let store, profiles = createProfiles(), persistent = true, tabs, notify
  let session = new AbortController()
  const details = new Map()      // What the page lists about each song, so listing stays quick.
  const answers = new Map()
  const replaced = new Map()     // Ratings just changed, kept in memory so undo can restore them exactly.
  hash ??= async bytes => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), x => x.toString(16).padStart(2, '0')).join('')

  const artistKey = artist => artist?.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim() || undefined
  function describe(record) {
    return {id:record.id, title:record.title ?? '', artist:record.artist ?? '', duration:record.duration,
      permissions:{play:record.permissions.play},
      sections:(record.sections ?? []).map(({start, end, quality}) => ({start, end, quality})),
      measured:measurable.filter(name => record.descriptors?.[name]?.confidence >= 0.2)}
  }
  async function detailsOf(id) {
    if (!details.has(id)) {
      const record = await store.get({id, model})
      if (record) details.set(id, describe(record))
    }
    return details.get(id)
  }
  // The page has no pause control, so a paused backup must not silently switch ratings off.
  function profilesFrom(data) {
    const next = createProfiles()
    if (data) next.importData({...data, paused:false})
    next.setPaused(false)
    return next
  }
  // Every change starts from what is saved now, which another tab may have changed.
  async function changeRatings(change) {
    let next
    const apply = saved => { next = profilesFrom(saved); return change(next) ?? next.exportData() }
    try {
      if (ratings) await ratings.update(apply)
      else { const data = apply(profiles.exportData()); next = profilesFrom(data) }
    } catch (error) { throw error?.code ? error : fail('ratings') }
    profiles = next
  }
  const changed = () => { answers.clear(); tabs?.postMessage('changed') }
  // Everything the comparison code relies on. A file can hold anything.
  function usable(record) {
    try {
      const good = v => Array.isArray(v) || ArrayBuffer.isView(v) ? Array.from(v).every(Number.isFinite) : false
      const full = vector => { const v = decodeVector(vector); return v.length === dimension && good(v) }
      return record.model === model && full(record.vector) && Array.isArray(record.sections) && record.sections.length > 0 &&
        record.sections.every(({vector, quality, features}) => full(vector) && quality >= 0 && quality <= 1 && good(features.production) &&
          features.production.length === 7 && good(features.rhythm) && [0, 41].includes(features.rhythm.length)) &&
        (record.descriptors === null || typeof record.descriptors === 'object')
    } catch { return false }
  }
  // Ratings belong to the starting song, to one part of it (id#part), or to one exact blend.
  const contextFor = (chosen, strategy) => contextOf({seeds:chosen, focus:chosen.length > 1 ? strategy : null})
  const signOf = value => value > 0 ? 1 : -1

  // One set of comparisons per candidate. In a blend, each trait is averaged over the chosen songs that have it,
  // and is trusted only as far as those songs' share of the blend. 'each' uses the closest chosen song.
  function compareAll(chosen, row, scores, strategy, extras) {
    const sets = chosen.map(({source, seed}) => ({...compareFeatures(source, row), ...(extras ? compareDescriptors(seed.descriptors, row.descriptors) : {})}))
    if (sets.length === 1) return sets[0]
    if (strategy === 'each') return sets[scores.indexOf(Math.max(...scores))]
    const total = chosen.reduce((sum, c) => sum + c.weight, 0), result = {}
    for (const name of new Set(sets.flatMap(Object.keys))) {
      let mass = 0, score = 0, confidence = 0
      sets.forEach((set, i) => {
        if (!set[name]) return
        mass += chosen[i].weight
        score += chosen[i].weight*set[name].score
        confidence += chosen[i].weight*set[name].confidence
      })
      result[name] = {score:score/mass, confidence:confidence/total, source:'measured'}
    }
    return result
  }

  async function prepare({id, section, blend = [], strategy = 'blend'}) {
    if (!Array.isArray(blend) || blend.length > 4 || !['blend','each'].includes(strategy)) throw new RangeError('Invalid blend')
    if (blend.length && section !== undefined) throw new RangeError('A blend uses whole songs')
    const picks = [{id, weight:blend.length ? 1 : undefined}, ...blend]
    if (new Set(picks.map(p => p.id)).size !== picks.length || blend.some(b => ![1, 2].includes(b.weight ?? 1))) throw new RangeError('Invalid blend')
    const chosen = await Promise.all(picks.map(async pick => {
      const seed = await stored(store.get({id:pick.id, model}))
      if (!seed) throw fail('stale')
      if (section !== undefined && !seed.sections?.[section]) throw new RangeError('Unknown section')
      const part = section === undefined ? null : {...seed.sections[section], model}
      return {seed, part, source:part ?? seed, weight:pick.weight ?? 1}
    }))
    const total = chosen.reduce((sum, c) => sum + c.weight, 0)
    const centre = unitVector(chosen.map(({source, weight}) => unitVector([source.vector]).map(x => x*weight/total)))
    const inPart = section !== undefined, most = inPart ? partShortlist : shortlist
    const exclude = picks.map(p => p.id), queries = strategy === 'each' ? chosen.map(c => c.source.vector) : [centre]
    const near = await stored(Promise.all(queries.map(vector => store.search({model, vector, k:most, exclude}))))
    const ids = new Set()
    for (let i = 0; ids.size < most && i < most; i++) for (const hits of near) if (hits[i] && ids.size < most) ids.add(hits[i].id)
    const rows = await stored(Promise.all(Array.from(ids, async id => {
      try { return await store.get({id, model}) } catch (error) {
        if (error?.code === 'corrupt') return null // One damaged song must not hide the rest.
        throw error
      }
    })))
    const candidates = [], acoustic = new Map()
    for (const row of rows) {
      if (!row) continue
      // A chosen part is compared with each song's closest part, not with the song as a whole.
      let best
      if (inPart) for (const part of row.sections ?? []) {
        const score = part.quality === 0 ? -1 : dot(centre, unitVector([part.vector]))
        if (!best || score > best.score) best = {score, part}
      }
      if (inPart && !best) continue
      const vector = unitVector([best?.part.vector ?? row.vector])
      const scores = chosen.map(({source}) => dot(unitVector([source.vector]), vector))
      acoustic.set(row.id, strategy === 'each' ? Math.max(...scores) : dot(centre, vector))
      let similarities, whole = null
      try {
        similarities = compareAll(chosen, best ? {...best.part, model} : row, scores, strategy, !inPart)
        // Notes and energy are only measured for whole songs, so a part borrows them when asked.
        if (inPart) whole = compareDescriptors(chosen[0].seed.descriptors, row.descriptors)
      } catch { acoustic.delete(row.id); continue } // Unreadable measurements must not stop the search.
      candidates.push({id:row.id, model, vector:best?.part.vector ?? row.vector, part:best?.part, sections:best ? [] : row.sections ?? [], title:row.title ?? '', artist:row.artist ?? '',
        artistId:artistKey(row.artist), similarities, whole, descriptors:row.descriptors})
    }
    const searched = Math.max(0, ((await stored(store.coverage())).byModel[model] ?? 0) - picks.length)
    return {chosen, strategy, centre, candidates, acoustic, searched, most,
      context:contextFor(picks.map(({id, weight}) => ({id:inPart ? id + '#' + section : id, ...(blend.length ? {weight:weight ?? 1} : {})})), strategy)}
  }

  function answer(base, settings) {
    const {chosen, strategy, centre, context, acoustic} = base, {part} = chosen[0], many = chosen.length > 1
    if (!Object.hasOwn(modes, settings.focus)) throw new RangeError('Unknown focus')
    // A part has no measured key, tone or energy of its own, so fingerprint order does better there.
    // Synthetic check: the song holding the chosen style averaged 3rd of 15, against 5th for 'balanced'.
    const mode = part && settings.focus === 'closest' ? 'closest' : modes[settings.focus]
    const wholeSong = part && (settings.focus === 'harmony' || settings.focus === 'energy')
    const candidates = base.candidates.filter(row => !profiles.blocked(row, {context})).map(row => wholeSong
      ? {...row, similarities:{...row.similarities, ...row.whole}} : row)
    const taste = profiles.adjustments(candidates.map(row => ({id:row.id, model, vector:row.vector, acoustic:acoustic.get(row.id)})),
      {context, query:{model, vector:centre}})
    let request = {
      query:{model, seeds:chosen.map(({seed, part, source, weight}) => ({id:seed.id, model, vector:source.vector, weight,
        artistId:artistKey(seed.artist), source:part ? {sections:[part], model} : seed}))},
      candidates, preferences:{mode, taste, strategy:many && strategy === 'each' ? 'individual' : 'blend', useProgression:!part && !many},
    }
    const limits = []
    for (const [on, type] of [[settings.differentArtists, 'artists'], [settings.closer, 'closer']]) if (on) {
      const next = adjust(request, {type})
      // Closer only raises the minimum. The order stays the one the listener was looking at.
      request = {...next.request, preferences:{...next.request.preferences, mode}}
      limits.push(...next.limits)
    }
    const hits = rankDetailed(request)
    const notes = []
    if (hits.focus) {
      const want = asked[settings.focus]
      if (hits.focus.seed === false) notes.push(`Crate couldn’t find ${want} in ${many ? 'these songs' : 'this song'}, so these are matched by overall sound.`)
      else if (hits.focus.missing) notes.push(`${hits.focus.missing} ${hits.focus.missing === 1 ? 'song has' : 'songs have'} no measured ${settings.focus === 'rhythm' ? 'beat' : settings.focus === 'harmony' ? 'notes' : 'energy'} and ${hits.focus.missing === 1 ? 'comes' : 'come'} last.`)
      if (wholeSong) notes.push('Notes and energy are compared over whole songs, not just this part.')
    }
    if (many && settings.focus !== 'closest') {
      const need = {rhythm:'tempo', harmony:'harmony', energy:'dynamics'}[settings.focus]
      const without = chosen.filter(({seed}) => !describe(seed).measured.includes(need)).map(({seed}) => seed.title || 'Untitled song')
      if (without.length && without.length < chosen.length) notes.push(`Crate couldn’t find ${asked[settings.focus]} in ${new Intl.ListFormat('en').format(without)}, so the other songs decide that.`)
    }
    notes.push(...limits)
    if (base.searched > base.most) notes.push(`Compared by overall sound with every song, then in detail with the closest ${base.most.toLocaleString('en-US')}.`)
    const token = crypto.randomUUID()
    answers.set(token, base)
    if (answers.size > keptTokens) answers.delete(answers.keys().next().value)
    const rated = {}
    for (const entry of profiles.list()) if (entry.context === context) rated[entry.id] = signOf(entry.weight)
    const titles = new Map(candidates.map(row => [row.id, row]))
    return {token, notes, searched:base.searched, ratings:rated, more:hits.length > settings.limit,
      results:hits.slice(0, settings.limit).map(hit => {
        const {title, artist, part:own} = titles.get(hit.id), best = own ?? hit.sections?.[0]
        return {id:hit.id, title, artist, ...(best ? {section:{start:best.start, end:best.end}} : {}),
          explanation:explain({...hit, sections:[]})}
      })}
  }

  return {
    async init() {
      const inMemory = async () => { persistent = false; ratings = undefined; return openStore({backend:memoryBackend(), name:'crate-v2-session'}) }
      if (connect) store = await connect()
      else {
        // The worker may fail to load for a moment. The same library also opens without it.
        try { store = await openWorkerStore() } catch { try { store = await stored(openStore()) } catch (error) {
          // Only a browser that forbids saving gets a temporary library. Any other failure must be
          // shown, or a full library would look empty.
          const forbidden = !globalThis.indexedDB || ['SecurityError','InvalidStateError'].includes(error.cause?.name ?? error.name)
          if (!forbidden) throw error
          store = await inMemory()
        } }
        if (persistent) ratings ??= ratingStorage()
      }
      if (ratings) try { profiles = profilesFrom(await ratings.read()) } catch { throw fail('storage-unavailable') }
      if (persistent) tabs = channel()
      if (tabs) tabs.onmessage = async () => {
        answers.clear()
        details.clear()
        try { if (ratings) profiles = profilesFrom(await ratings.read()) } catch {}
        notify?.()
      }
      return {persistent}
    },
    subscribe(listener) { notify = listener },

    async addFile(file, {permissions, title, artist, signal, onProgress, expectId} = {}) {
      for (const grant of ['analyze','store'])
        if (!permissions || !Object.hasOwn(permissions, grant) || permissions[grant] !== true) throw fail('permission')
      if (!file?.size) throw fail('unsupported')
      if (file.size > maxBytes) throw fail('too-large')
      const job = signal ? AbortSignal.any([session.signal, signal]) : session.signal
      job.throwIfAborted()
      const bytes = await file.arrayBuffer()
      const id = await hash(bytes)
      job.throwIfAborted()
      if (expectId && expectId !== id) throw fail('mismatch')
      const known = await stored(store.get({id, model})).catch(error => { if (error.code === 'storage-unavailable') return null; throw error })
      // Songs measured by an older version are measured again.
      if (known?.descriptors?.version === DESCRIPTOR_VERSION) { details.set(id, describe(known)); return {status:'existing', song:describe(known)} }
      if (expectId && !known) throw fail('missing')
      const channels = await decode(file, bytes, job)
      const duration = channels[0].length/rate
      if (duration < minSeconds) throw fail('too-short')
      onProgress?.(0.1)
      const result = await measure(channels, job, n => onProgress?.(0.1 + n*0.85))
      job.throwIfAborted()
      if (result.model !== model) throw fail('worker', 'Unexpected analysis version')
      const record = {id, model, title:title || null, artist:artist || null, duration, version:'original', source:'listener file',
        license:null, permissions:{analyze:true, store:true, play:permissions.play === true},
        vector:result.vector, sections:result.sections, descriptors:result.descriptors, confidence:result.confidence}
      const saved = await stored(store.add(record)).catch(async error => {
        if (error?.code !== 'conflict') throw error
        await stored(store.delete({id, model}))
        return stored(store.add(record))
      })
      if (saved.status === 'duplicate') return {status:'existing', song:await detailsOf(saved.duplicateOf)}
      if (job.aborted) { await store.delete({id, model}); job.throwIfAborted() }
      changed()
      details.set(id, describe(record))
      onProgress?.(1)
      return {status:known ? 'existing' : 'added', song:details.get(id)}
    },

    async list() {
      const rows = await stored(store.list({model}))
      const ids = new Set(rows.map(row => row.id))
      for (const id of details.keys()) if (!ids.has(id)) details.delete(id)
      const songs = []
      for (const row of rows) {
        try { const song = await detailsOf(row.id); if (song) songs.push(song) }
        catch (error) { if (error?.code !== 'corrupt') throw error }
      }
      return songs
    },

    async search({settings, ...query}) { return answer(await prepare(query), settings) },
    async refine(token, settings) {
      const base = answers.get(token)
      if (!base) throw fail('stale')
      return answer(base, settings)
    },

    async rate({token, id, value, undo = false}) {
      const base = answers.get(token)
      if (!base) throw fail('stale')
      const {context, centre} = base, row = base.candidates.find(row => row.id === id)
      if (value && !row) throw new RangeError('Rate a song from these matches')
      // Another tab may have deleted either song since these matches were made.
      for (const needed of [id, ...base.chosen.map(c => c.seed.id)]) if (!details.has(needed) && !await stored(store.get({id:needed, model}))) throw fail('stale')
      const key = JSON.stringify([context, id]), previous = replaced.get(key)
      let before
      await changeRatings(next => {
        const data = next.exportData()
        before = data.entries.find(entry => entry.context === context && entry.id === id)
        next.remove({id}, {context})
        if (!value) return
        if (undo && previous && signOf(previous.weight) === value) {
          // Put the original back with its original date, so undo changes nothing else.
          const rest = next.exportData()
          return {...rest, entries:[...rest.entries, previous]}
        }
        if (!next.rate({id, model, vector:row.vector, title:row.title, artist:row.artist}, value,
          {context, query:{model, vector:centre}})) throw fail('ratings-full')
      })
      if (ratings) profiles = profilesFrom(await ratings.read())
      if (before) replaced.set(key, before)
      else replaced.delete(key)
      tabs?.postMessage('changed')
    },

    async remove(id) {
      // Ratings go first. If that fails the song stays, so nothing is ever half deleted.
      await changeRatings(next => {
        const data = next.exportData()
        const about = context => context.startsWith('seeds-v1:') ? JSON.parse(context.slice(9).split('\n', 1)[0]) : []
        return {...data, entries:data.entries.filter(entry => entry.id !== id && !about(entry.context).some(seed => seed.split('#')[0] === id))}
      })
      if (ratings) profiles = profilesFrom(await ratings.read())
      replaced.clear()
      await stored(store.delete({id, model}))
      details.delete(id)
      changed()
    },

    async clear() {
      session.abort(new DOMException('Cleared', 'AbortError'))
      session = new AbortController()
      if (ratings) try { await ratings.clear() } catch { throw fail('storage-unavailable') }
      profiles = createProfiles()
      replaced.clear()
      await stored(store.clear())
      details.clear()
      changed()
    },

    async exportLibrary() { return {catalog:await stored(store.exportData()), ratings:profiles.exportData()} },
    async importLibrary(data) {
      const catalog = data?.catalog
      if (!Array.isArray(catalog?.records)) throw fail('invalid')
      // Keep what is already here, and leave out anything this version could not compare.
      const records = [], seen = new Set()
      let existing = 0, rejected = Number.isSafeInteger(catalog.skipped) && catalog.skipped > 0 ? catalog.skipped : 0
      for (const record of catalog.records) {
        if (!usable(record) || seen.has(record.id)) { rejected++; continue }
        seen.add(record.id)
        if (await stored(store.get({id:record.id, model})).catch(() => null)) existing++
        else records.push(record)
      }
      if (!records.length && !existing && catalog.records.length) throw fail('invalid')
      let result
      try { result = await store.importData({...catalog, records}) } catch (error) {
        throw fail(['quota','closed','storage','corrupt'].includes(error?.code) ? storageCodes[error.code] : 'invalid', error.message)
      }
      details.clear()
      // Ratings are only restored into an empty profile, never mixed over newer ones.
      try {
        await changeRatings(next => { if (!next.list().length) { next.importData({...data.ratings, paused:false}); next.setPaused(false) } })
      } catch { /* The songs are restored. Ratings can be made again. */ }
      changed()
      return {added:result.added, existing:existing + result.updated + result.duplicates.length, rejected:rejected + result.revoked.length}
    },

    async coverage() {
      const songs = await this.list()
      return {songs:songs.length, measured:Object.fromEntries(measurable.map(name => [name, songs.filter(s => s.measured.includes(name)).length]))}
    },
    async close() { session.abort(); tabs?.close(); await store?.close() },
  }
}
