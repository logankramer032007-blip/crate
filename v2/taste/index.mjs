// One local profile per instance. Callers supply opaque context and recording
// IDs and validated trait tokens, never transcripts, audio or raw player logs.
const capacity = 240;
const day = 86400000;
const validKey = value => typeof value === 'string' && value.length <= 512 && value.trim().length > 0;
// Five file hashes plus fractional weights, offsets and discovery settings.
const validContext = value => typeof value === 'string' && value.length <= 640 && value.trim().length > 0;
const key = (context, id, session = false) => JSON.stringify([context, id, session]);
const validTraits = traits => Array.isArray(traits) && traits.length <= 16 &&
  Array.from(traits).every(validKey) && new Set(traits).size === traits.length;
const implicit = new Map([['completed', .1], ['repeat', .15], ['replay', .2], ['skip', -.1]]);
const actions = new Map([['save', .6], ['playlist', .5], ['trait', .7],
  ['feedback', .8], ['refinement', .4], ['excludeArtist', -1]]);
// Signed strength of an observed event, or 0 when it must not count.
export function eventWeight(event, learnPlayback = false) {
  if (!event || event.failed || event.interrupted || event.background) return 0;
  if (implicit.has(event.type)) {
    return learnPlayback === true && event.played === true && event.foreground === true &&
      (event.type !== 'skip' || event.userInitiated === true) ? implicit.get(event.type) : 0;
  }
  if (!actions.has(event.type) || event.direction !== undefined &&
      event.direction !== 1 && event.direction !== -1) return 0;
  const signed = ['trait', 'feedback', 'refinement'].includes(event.type);
  return signed ? actions.get(event.type) * (event.direction ?? 0) : actions.get(event.type);
}
export const isPlayback = event => implicit.has(event?.type);
const weights = new Set([1, -1, ...implicit.values(), ...actions.values()]);

export function createTaste({ now = Date.now, learnPlayback = false } = {}) {
  let votes = new Map();
  let paused = false;

  function record(context, id, weight, { traits = [], session = false } = {}) {
    if (paused || !validContext(context) || !validKey(id) || !validTraits(traits) ||
        typeof session !== 'boolean') return false;
    const pair = key(context, id, session);
    const previous = votes.get(pair);
    // Don't evict other evidence or let a weak observation erase a thumb.
    if ((!previous && votes.size >= capacity) ||
        (previous && Math.abs(previous.weight) > Math.abs(weight))) return false;
    votes.set(pair, { context, id, weight, traits: [...traits], session, at: now() });
    return true;
  }

  function inspect(context, id, { traits = [], explore = false } = {}) {
    const neutral = { adjustment: 0, confidence: 0 };
    if (paused || explore || !validContext(context) || !validKey(id) || !validTraits(traits)) return neutral;
    const time = now();
    const tokens = new Set(traits);
    let sum = 0, matches = 0;
    const active = new Set();
    for (const vote of votes.values()) {
      if (vote.context === context && vote.session) active.add(vote.id);
    }
    for (const vote of votes.values()) {
      if (vote.context !== context || (!vote.session && active.has(vote.id))) continue;
      // Experimental half-lives in whole minutes or days keep scores stable
      // during a search. Direct votes take precedence over inferred affinity.
      const unit = vote.session ? 60000 : day;
      const age = Math.max(0, Math.floor((time - vote.at) / unit));
      const signal = vote.weight * 2 ** (-age / (vote.session ? 30 : 90));
      if (vote.id === id) return { adjustment: .05 * signal, confidence: Math.abs(signal) };
      const overlap = vote.traits.filter(token => tokens.has(token)).length;
      if (overlap) {
        sum += signal * overlap / Math.max(tokens.size, vote.traits.length);
        matches++;
      }
    }
    // Shrink sparse estimates toward zero. Confidence reflects agreement
    // and support, not a calibrated prediction of enjoyment.
    const affinity = sum / (matches + 1);
    return { adjustment: .05 * affinity, confidence: Math.abs(affinity) };
  }

  return {
    rate(context, id, vote, options) {
      return (vote === 1 || vote === -1) && record(context, id, vote, options);
    },
    observe(context, id, event) {
      if (!validContext(context) || !validKey(id)) return false;
      const weight = eventWeight(event, learnPlayback);
      if (!weight || isPlayback(event) && event.session && votes.has(key(context, id))) return false;
      return record(context, id, weight, event);
    },
    inspect,
    adjustment(context, id, options) {
      return inspect(context, id, options).adjustment;
    },
    remove(context, id) {
      if (!validContext(context) || !validKey(id)) return false;
      return votes.delete(key(context, id, true)) || votes.delete(key(context, id));
    },
    setPaused(value) {
      if (typeof value !== 'boolean') throw new TypeError('Expected boolean pause state');
      paused = value;
    },
    endSession() {
      for (const [pair, vote] of votes) if (vote.session) votes.delete(pair);
    },
    reset() {
      votes.clear();
    },
    exportData() {
      const entries = Array.from(votes.values()).filter(v => !v.session);
      return { version: 1, paused, entries: structuredClone(entries) };
    },
    // Explicit profile replacement. Validate everything before changing state.
    importData(snapshot) {
      if (snapshot?.version !== 1 || typeof snapshot.paused !== 'boolean' ||
          !Array.isArray(snapshot.entries) || snapshot.entries.length > capacity) return false;
      const pending = new Map();
      for (const row of snapshot.entries) {
        if (!row) return false;
        const { context, id, weight, traits, session, at } = row;
        if (!validContext(context) || !validKey(id) || !validTraits(traits) || session !== false ||
            !Number.isSafeInteger(at) || at < 0 || at > now() ||
            !(weights.has(weight) || [-.7, -.8, -.4].includes(weight))) return false;
        const pair = key(context, id, session);
        if (pending.has(pair)) return false;
        pending.set(pair, { context, id, weight, traits: [...traits], session, at });
      }
      votes = pending;
      paused = paused || snapshot.paused;
      return true;
    },
  };
}
