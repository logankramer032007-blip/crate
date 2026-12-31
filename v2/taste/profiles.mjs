// Several taste clusters and contexts for one listener. The journal of ratings is
// the only stored state. Clusters and scores are rebuilt from it, so a removed
// rating leaves nothing behind. No storage, network or clock use beyond now().
import { createTaste, eventWeight, isPlayback } from './index.mjs';
import { CAPACITY, VERSION, validKey, validContext, validTraits, validWeight, unit, readSnapshot, writeEntry } from './snapshot.mjs';

const LIMIT = .05;            // Contract with v2/ranking.
const SPAN = .1;              // Taste lifts nothing this far behind the best sound match.
const DAY = 86400000, MINUTE = 60000;
const UNDATED = .5;           // Fixed strength when the time of a rating is unknown.
const GENERAL = .5;           // General taste inside a named context.
const RELATED = .5;            // The same seeds searched with other settings.
const PLAYBACK_CAP = .3;      // All listening signals together stay weaker than one thumb.
const MAX_CLUSTERS = 24;      // Per direction. The newest evidence claims places first.
const UNDO_STEPS = 20;

const clamp = (lo, hi, x) => Math.max(lo, Math.min(hi, x));
const dot = (a, b) => {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += a[i] * b[i];
  return sum;
};
const comparable = (a, b) => !!a && !!b && a.model === b.model && a.vector.length === b.vector.length;
const strength = mass => mass / (mass + 1);
const newest = (a, b) => (b.at ?? -1) - (a.at ?? -1) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

// Context for a seeded search. Seed order and overall weight scale do not matter.
// The part before the line break names the seed set, the rest its settings.
// focus: string, number or a flat list of them, such as [mode, strategy].
export function contextOf({ seeds, focus = null, section = null } = {}) {
  const ids = seeds?.map?.(s => s?.id);
  if (!ids?.length || !ids.every(validKey) || new Set(ids).size !== ids.length) throw new TypeError('Expected unique seed IDs');
  const simple = v => v === null || typeof v === 'string' || Number.isFinite(v);
  const weights = seeds.map(s => s.weight ?? 1);
  const peak = Math.max(...weights);
  if (!weights.every(w => Number.isFinite(w) && w >= 0) || !peak ||
      ![section, ...seeds.map(s => s.section ?? null), ...(Array.isArray(focus) ? focus : [focus])].every(simple)) {
    throw new TypeError('Invalid search settings');
  }
  const rows = seeds.map((s, i) => [s.id, Math.round(weights[i] / peak * 1e4) / 1e4, s.section ?? null])
    .sort((a, b) => a[0] < b[0] ? -1 : 1);
  const context = PREFIX + JSON.stringify(rows.map(x => x[0])) + '\n' + JSON.stringify([rows.map(x => x.slice(1)), focus, section]);
  if (!validContext(context)) throw new RangeError('Seed IDs are too long');
  return context;
}
const PREFIX = 'seeds-v1:';
const seedSet = context => context.startsWith(PREFIX) ? context.split('\n', 1)[0] : null;

function readSound(value) {
  const vector = validKey(value?.model) ? unit(value.vector) : null;
  return vector && { model: value.model, vector };
}

export function createProfiles({ now = Date.now, learnPlayback = false, join = .8, reach = .4 } = {}) {
  if (!(join > 0 && join <= 1) || !(reach >= 0 && reach < 1)) throw new RangeError('Invalid similarity settings');
  let entries = [];           // Immutable records, so undo can keep plain references.
  let artists = new Set();
  let paused = false;
  let undoStack = [];
  let resolved = new Map();
  const near = similarity => clamp(0, 1, (similarity - reach) / (1 - reach)) ** 2;

  function change(nextEntries, nextArtists = artists) {
    undoStack = [...undoStack, { entries, artists }].slice(-UNDO_STEPS);
    entries = nextEntries;
    artists = nextArtists;
    resolved = new Map();
  }

  const same = (entry, item) => entry.id === item.id || !!entry.key && entry.key === item.key;

  // One deciding record per recording. These exact settings beat the same seeds
  // under other settings, which beat general taste. Within each, a session vote
  // beats a lasting one. Unrelated named contexts never leak in.
  function active(context) {
    if (resolved.has(context)) return resolved.get(context);
    const seeds = seedSet(context);
    const tier = e => e.context === context ? 3 : seeds && seedSet(e.context) === seeds ? 2 : e.context === '' ? 1 : 0;
    const ranks = new Map(entries.map(e => [e, tier(e) * 2 + (e.session ? 1 : 0)]));
    const rank = e => ranks.get(e);
    const list = [], ids = new Map(), keys = new Map();
    for (const e of entries.filter(e => rank(e) >= 2)
      .sort((a, b) => rank(b) - rank(a) || newest(a, b))) {
      if (ids.has(e.id) || e.key && keys.has(e.key)) continue;
      ids.set(e.id, e);
      if (e.key) keys.set(e.key, e);
      list.push(e);
    }
    const view = { list: list.sort(newest), find: item => ids.get(item.id) ?? (item.key ? keys.get(item.key) : undefined) };
    if (resolved.size >= 64) resolved.clear();
    resolved.set(context, view);
    return view;
  }

  function record(item, weight, { context = '', session = false, query } = {}) {
    if (paused || !validKey(item?.id) || !validContext(context) || typeof session !== 'boolean' || !validWeight(weight)) return false;
    const traits = item.traits ?? [];
    if (!validTraits(traits)) return false;
    const at = now();
    if (!Number.isSafeInteger(at) || at < 0) return false;
    const entry = { id: item.id, context, weight, at, traits: [...traits], session };
    for (const name of ['key', 'title', 'artist']) {
      if (item[name] === undefined || item[name] === '') continue;
      if (!validKey(item[name])) return false;
      entry[name] = item[name];
    }
    if (item.vector != null && !(entry.sound = readSound(item))) return false;
    if (query != null && !(entry.query = readSound(query))) return false;
    const replaced = entries.filter(e => e.context === context && e.session === session && same(e, item));
    if (replaced.some(e => Math.abs(e.weight) > Math.abs(weight))) return false;
    // Refuse rather than silently forget something the listener told us.
    if (entries.length - replaced.length >= CAPACITY) return false;
    change([...entries.filter(e => !replaced.includes(e)), entry]);
    return true;
  }

  // A fixed view for one search. Reuse it for every candidate in that search.
  function lens({ context = '', query } = {}) {
    const target = query == null ? null : readSound(query);
    if (!validContext(context) || query != null && !target) return null;
    const time = now(), view = active(context), cache = new Map(), effects = new Map();
    for (const e of view.list) {
      // Feedback given while looking for one kind of sound fades for unlike searches.
      const gate = (e.context === context ? 1 : e.context === '' ? GENERAL : RELATED) *
        (comparable(e.query, target) ? near(dot(e.query.vector, target.vector)) : 1);
      const age = Math.max(0, time - (e.at ?? time));
      const days = Math.floor(age / DAY);
      const recent = e.session ? 2 ** (-Math.floor(age / MINUTE) / 30) : e.at === null ? 0 : .35 * 2 ** (-days / 21);
      const lasting = e.session ? 0 : e.at === null ? UNDATED : .65 * 2 ** (-days / 180);
      const scale = gate * Math.abs(e.weight);
      if (scale) effects.set(e, { recent: recent * scale, total: (recent + lasting) * scale, playback: Math.abs(e.weight) <= .2 });
    }

    // Newest first, join the closest cluster of the same direction or start one.
    function clusters(sound) {
      const id = sound.model + '\n' + sound.vector.length;
      if (cache.has(id)) return cache.get(id);
      const groups = { 1: [], '-1': [] };
      for (const [e, effect] of effects) {
        if (!comparable(e.sound, sound)) continue;
        const group = groups[Math.sign(e.weight)];
        let best = null, score = join;
        for (const c of group) {
          const s = dot(c.sum, e.sound.vector) / c.length;
          if (s >= score) { best = c; score = s; }
        }
        if (!best) {
          if (group.length >= MAX_CLUSTERS) continue;
          best = { sum: new Float64Array(e.sound.vector.length), length: 1, members: [], explicit: 0, playback: 0, recent: 0 };
          group.push(best);
        }
        for (let i = 0; i < best.sum.length; i++) best.sum[i] += e.sound.vector[i];
        best.length = Math.sqrt(dot(best.sum, best.sum)) || 1;
        best.members.push(e);
        best[effect.playback ? 'playback' : 'explicit'] += effect.total;
        best.recent += effect.recent;
      }
      for (const c of [...groups[1], ...groups[-1]]) {
        c.strength = strength(c.explicit + Math.min(PLAYBACK_CAP, c.playback));
        c.recency = c.recent / (c.explicit + c.playback || 1);
      }
      cache.set(id, groups);
      return groups;
    }

    function bySound(item) {
      const sound = item.vector == null ? null : readSound(item);
      if (!sound) return null;
      const groups = clusters(sound);
      // The nearest group decides in each direction. Unlike groups are never averaged.
      const best = group => group.reduce((top, c) => {
        const value = near(dot(c.sum, sound.vector) / c.length) * c.strength;
        return value > top.value ? { value, recency: c.recency } : top;
      }, { value: 0, recency: 0 });
      return pair(best(groups[1]), best(groups[-1]));
    }

    function byTraits(item) {
      if (!item.traits?.length) return null;
      const tokens = new Set(item.traits);
      const sides = { 1: { explicit: 0, playback: 0, recent: 0 }, '-1': { explicit: 0, playback: 0, recent: 0 } };
      for (const [e, effect] of effects) {
        const shared = e.traits.filter(t => tokens.has(t)).length;
        if (!shared) continue;
        const overlap = shared / Math.max(tokens.size, e.traits.length), side = sides[Math.sign(e.weight)];
        side[effect.playback ? 'playback' : 'explicit'] += effect.total * overlap;
        side.recent += effect.recent * overlap;
      }
      const best = s => ({ value: strength(s.explicit + Math.min(PLAYBACK_CAP, s.playback)),
        recency: s.recent / (s.explicit + s.playback || 1) });
      return pair(best(sides[1]), best(sides[-1]));
    }

    function pair(liked, disliked) {
      const support = Math.max(liked.value, disliked.value);
      return support ? { signal: liked.value - disliked.value, support,
        recency: liked.value >= disliked.value ? liked.recency : disliked.recency } : null;
    }

    function inspect(item) {
      const none = { adjustment: 0, confidence: 0, support: 0, recency: 0, basis: 'none' };
      if (!validKey(item?.id) || item.traits !== undefined && !validTraits(item.traits)) return none;
      const vote = view.find(item);
      if (vote) {
        // A rating of this very recording beats anything inferred from others.
        const effect = effects.get(vote);
        if (!effect) return none;
        return { adjustment: LIMIT * Math.sign(vote.weight) * effect.total, confidence: effect.total,
          support: effect.total, recency: effect.recent / effect.total, basis: 'direct' };
      }
      // Sound and traits describe the same ratings, so average them, never add.
      const found = [bySound(item), byTraits(item)];
      const used = found.filter(Boolean);
      if (!used.length) return none;
      const mean = name => used.reduce((sum, x) => sum + x[name], 0) / used.length;
      const signal = clamp(-1, 1, mean('signal'));
      return { adjustment: LIMIT * signal, confidence: Math.abs(signal), support: mean('support'), recency: mean('recency'),
        basis: used.length === 2 ? 'sound and traits' : found[0] ? 'sound' : 'traits' };
    }
    return { inspect, clusters, view };
  }

  const neutral = () => ({ adjustment: 0, confidence: 0, support: 0, recency: 0, basis: 'none' });

  function blocked(item, { context = '' } = {}) {
    if (!item) return false;
    if (item.artistKey && artists.has(item.artistKey)) return true;
    const vote = active(context).find(item);
    // A dislike under other settings lowers a song but does not hide it.
    return vote?.weight === -1 && (vote.context === context || vote.context === '');
  }

  const api = {
    // item: {id, key?, model?, vector?, traits?, title?, artist?}
    rate(item, vote, options) {
      return (vote === 1 || vote === -1) && record(item, vote, options);
    },
    observe(item, event, options = {}) {
      if (paused) return false;
      const weight = eventWeight(event, learnPlayback);
      if (!weight) return false;
      if (event.type === 'excludeArtist') return api.excludeArtist(item?.artistKey);
      if (isPlayback(event) && options.session && item &&
          entries.some(e => !e.session && e.context === (options.context ?? '') && same(e, item))) return false;
      return record(item, weight, options);
    },
    // Without a context, removes every rating of the recording. With one, removes
    // the rating made there. related:true adds the same seeds under other settings.
    remove(item, { context, related = false } = {}) {
      const target = typeof item === 'string' ? { id: item } : item;
      if (!validKey(target?.id)) return false;
      // Another release rated under the same recording key goes with it.
      const keys = new Set(entries.filter(e => e.id === target.id && e.key).map(e => e.key));
      if (target.key) keys.add(target.key);
      const seeds = related && typeof context === 'string' ? seedSet(context) : null;
      const covers = e => context === undefined || e.context === context || !!seeds && seedSet(e.context) === seeds;
      const kept = entries.filter(e => !covers(e) ||
        e.id !== target.id && !keys.has(e.key));
      if (kept.length === entries.length) return false;
      change(kept);
      return true;
    },
    undo() {
      const previous = undoStack.at(-1);
      if (!previous) return false;
      undoStack = undoStack.slice(0, -1);
      ({ entries, artists } = previous);
      resolved = new Map();
      return true;
    },
    excludeArtist(key) {
      if (paused || !validKey(key) || artists.has(key) || artists.size >= CAPACITY) return false;
      change(entries, new Set([...artists, key]));
      return true;
    },
    restoreArtist(key) {
      if (!artists.has(key)) return false;
      change(entries, new Set([...artists].filter(k => k !== key)));
      return true;
    },
    // Exclusion is eligibility, not a score, and stays on while learning is paused.
    blocked,
    inspect(item, { explore = false, ...options } = {}) {
      return paused || explore ? neutral() : lens(options)?.inspect(item) ?? neutral();
    },
    adjustment(item, options) {
      return api.inspect(item, options).adjustment;
    },
    // Map for rank and rankDetailed. With each item's acoustic score, a positive
    // adjustment fades to nothing as the item falls behind the best sound match.
    adjustments(items, { explore = false, ...options } = {}) {
      const result = new Map();
      const view = paused || explore ? null : lens(options);
      if (!view) return result;
      const best = items.reduce((top, item) => Number.isFinite(item?.acoustic) ? Math.max(top, item.acoustic) : top, -Infinity);
      for (const item of items) {
        let { adjustment } = view.inspect(item);
        if (adjustment > 0 && best > -Infinity) {
          adjustment *= Number.isFinite(item.acoustic) ? clamp(0, 1, 1 - (best - item.acoustic) / SPAN) : 0;
        }
        if (adjustment) result.set(item.id, adjustment);
      }
      return result;
    },
    // Near misses that taste knows least about, all almost as close in sound as
    // the last song that made the list. The caller decides whether to show them.
    explore(items, { limit = 10, slots = 2, window = .05, ...options } = {}) {
      if (!Number.isSafeInteger(limit) || limit < 1 || !Number.isSafeInteger(slots) || slots < 0 ||
          !(window >= 0 && window <= LIMIT)) throw new RangeError('Invalid exploration options');
      const view = paused ? null : lens(options);
      if (!view) return [];
      const ranked = items.filter(item => validKey(item?.id) && Number.isFinite(item.acoustic) && !blocked(item, options))
        .sort((a, b) => b.acoustic - a.acoustic || (a.id < b.id ? -1 : 1));
      if (ranked.length <= limit) return [];
      const floor = ranked[limit - 1].acoustic - window;
      return ranked.slice(limit).filter(item => item.acoustic >= floor && !view.view.find(item))
        .map(item => ({ id: item.id, acoustic: item.acoustic, support: view.inspect(item).support }))
        .sort((a, b) => a.support - b.support || b.acoustic - a.acoustic || (a.id < b.id ? -1 : 1))
        .slice(0, slots).map(x => x.id);
    },
    // Groups by sound for one model. They have members, not invented names.
    clusters({ model, dimensions, ...options } = {}) {
      const view = lens(options);
      if (!view || !validKey(model) || !Number.isSafeInteger(dimensions) || dimensions < 1) return [];
      const groups = view.clusters({ model, vector: { length: dimensions } });
      return [1, -1].flatMap(direction => groups[direction].map(c => ({ direction, strength: c.strength, recency: c.recency,
        members: c.members.map(({ id, title, artist }) => ({ id, title, artist })) })));
    },
    list() {
      return [...entries].sort(newest).map(({ sound, query, traits, ...e }) =>
        ({ ...e, traits: [...traits], hasSound: !!sound }));
    },
    get paused() { return paused; },
    setPaused(value) {
      if (typeof value !== 'boolean') throw new TypeError('Expected boolean pause state');
      paused = value;
    },
    endSession() {
      entries = entries.filter(e => !e.session);
      undoStack = [];
      resolved = new Map();
    },
    // Final: also forgets undo history. Pause is left as the listener set it.
    reset() {
      entries = [];
      artists = new Set();
      undoStack = [];
      resolved = new Map();
    },
    exportData() {
      return { version: VERSION, paused, artists: [...artists].sort(),
        entries: entries.filter(e => !e.session).sort(newest).map(writeEntry) };
    },
    // Replaces the profile, or changes nothing and returns false. Also reads
    // createTaste() exports. Never turns playback learning on or lifts a pause.
    importData(data) {
      let source = data;
      if (data?.version === 1) {
        const check = createTaste({ now });
        if (!check.importData(data)) return false;
        const { paused: stopped, entries: rows } = check.exportData();
        source = { version: VERSION, paused: stopped, artists: [], entries: rows };
      }
      const next = readSnapshot(source);
      if (!next) return false;
      change(next.entries, new Set(next.artists));
      paused = paused || next.paused;
      return true;
    },
  };
  return api;
}
