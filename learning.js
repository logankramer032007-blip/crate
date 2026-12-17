// Local reranker. Refit from the bounded event history so removing a rating
// removes its influence, including pairs, context matches and fallback checks.
(() => {
  "use strict";
  // Input order: audio, mood, energy, style, vocals, instruments, production,
  // setting, novelty, trait match, text match. No inferred labels for unplayed songs.
  const N = 11;
  const combos = [[1,6], [4,5], [4,6], [2,5], [1,2], [3,8]];
  const clamp = (a, b, x) => Math.max(a, Math.min(b, x));
  const vector = v => Array.isArray(v) || (ArrayBuffer.isView(v) && v.length > 0);
  const valid = x => vector(x) && x.length === N && x.every(Number.isFinite);
  const dot = (a,b) => {
    let d = 0;
    for (let i = 0; i < a.length; i++) d += a[i] * b[i];
    return d;
  };
  const features = x => {
    const f = Array.from(x, v => clamp(-2, 2, v));
    for (const [i,j] of combos) f.push(f[i] * f[j] / 2);
    return f;
  };

  function train(events, target, now = Date.now()) {
    const records = new Map();
    if (Array.isArray(events) && vector(target) && target.length && target.every(Number.isFinite)) {
      for (const e of events.slice(-600)) {
        if (!e || e.id == null || e.session == null || !valid(e.x) ||
            !Number.isFinite(e.at) || !Number.isFinite(e.y) || !e.y || Math.abs(e.y) > 1 ||
            !Number.isFinite(e.base) || !vector(e.target) || e.target.length !== target.length ||
            !e.target.every(Number.isFinite)) continue;
        const explicit = Math.abs(e.y) >= 0.75;
        const previous = records.get(e.id);
        // A replay cannot overrule an explicit vote. Repeats never stack.
        if (!previous || (explicit && !previous.explicit) ||
            (previous.explicit === explicit && e.at >= previous.e.at)) {
          records.set(e.id, {e, explicit});
        }
      }
    }

    const sessions = new Map(), artistCount = new Map();
    let count = 0, mass = 0, pairs = 0, explicitMass = 0;
    for (const {e,explicit} of [...records.values()].sort((a,b) => a.e.at - b.e.at)) {
      // A query defines its own neighborhood. Blend recent and long-term evidence.
      const similarity = dot(target, e.target);
      if (!Number.isFinite(similarity)) continue;
      const proximity = clamp(0,1,(similarity - 0.4) / 0.6) ** 2;
      const days = Math.max(0, (now - e.at) / 86400000);
      const relevance = proximity * (0.65 * 2 ** (-days/180) + 0.35 * 2 ** (-days/21));
      if (!(relevance >= 0.035)) continue;
      const artist = e.artist || e.id;
      const repeats = artistCount.get(artist) || 0;
      artistCount.set(artist, repeats + 1);
      const session = sessions.get(e.session) || [];
      const implicit = Math.min(0.2, Math.abs(e.y)) / Math.sqrt(Math.max(1, Number(e.position) || 1));
      const weight = relevance * (explicit ? 1 : implicit) / Math.sqrt(1 + repeats);
      session.push({f:features(e.x), base:clamp(-3,3,e.base), sign:Math.sign(e.y), explicit, weight,
        position:Number.isFinite(e.position) ? e.position : 1, at:e.at});
      sessions.set(e.session, session);
      count++;
    }

    const w = Array(N + combos.length).fill(0);
    const history = [], ordering = [];
    const strength = () => mass / (mass + 7);
    const bonus = (f, scale) => 0.45 * scale * Math.tanh(dot(w,f) / 0.45);
    // Logistic residual updates around the fixed base ranker. L2 shrinkage,
    // capped steps and delayed interaction terms protect sparse profiles.
    function learn(f, margin, weight) {
      const rate = 0.14 * weight / (1 + dot(f,f) / 6);
      const error = 1 / (1 + Math.exp(margin));
      const gate = clamp(0,1,(explicitMass - 12) / 24);
      for (let i = 0; i < w.length; i++) {
        const step = i < N ? rate : rate * gate * 0.5;
        w[i] = clamp(-0.22,0.22,w[i] + step * (f[i] * error - 0.35 * w[i]));
      }
    }

    // Complete sessions in time order. Only compare ratings within one list.
    // Score the whole session before updating, and skip overlapping sessions
    // in evaluation to avoid training on future feedback.
    let last = -Infinity;
    const ordered = [...sessions.values()].sort((a,b) => a.at(-1).at - b.at(-1).at);
    for (const batch of ordered) {
      const scale = strength();
      const positive = [], negative = [];
      let baseline = 0, adaptive = 0, votes = 0;
      for (const r of batch) {
        if (!r.explicit) continue;
        (r.sign > 0 ? positive : negative).push(r);
        baseline += Math.log1p(Math.exp(-r.sign * r.base));
        adaptive += Math.log1p(Math.exp(-r.sign * (r.base + bonus(r.f, scale))));
        votes++;
      }
      // Reduce the adjustment if the base order already separates likes from
      // dislikes. Count one comparison rate per list, independent of list size.
      if (positive.length && negative.length && batch[0].at > last) {
        let inversions = 0;
        for (const p of positive) for (const n of negative) {
          inversions += p.base < n.base ? 1 : p.base === n.base ? 0.5 : 0;
        }
        ordering.push(inversions / (positive.length * negative.length));
      }
      if (votes && batch[0].at > last && mass > 0) {
        history.push([baseline / votes, adaptive / votes]);
      }
      last = batch.at(-1).at;
      const discount = Math.min(1, 5 / batch.length);
      for (const r of batch) {
        const weight = r.weight * discount;
        learn(r.f.map(x => x*r.sign), r.sign * (r.base + dot(w,r.f)), weight * (votes && positive.length && negative.length ? 0.4 : 1));
        mass += weight;
        if (r.explicit) explicitMass += weight;
      }
      if (!negative.length) continue;
      // Bounded matching avoids quadratic work and overcounting long lists.
      for (const [i,p] of positive.entries()) {
        const n = negative[i % negative.length];
        const difference = p.f.map((x,k) => x - n.f[k]);
        const exposure = 1 / Math.sqrt(1 + Math.abs(p.position - n.position)/5);
        const weight = Math.min(p.weight,n.weight) * exposure * discount / Math.ceil(positive.length / negative.length);
        learn(difference, p.base - n.base + dot(w,difference), weight);
        pairs++;
      }
    }

    // This diagnostic compares rating prediction on observed items, not a
    // causal experiment. Fall back if recent losses deteriorate consistently.
    const recent = history.slice(-24), n = recent.length;
    const mean = i => n ? recent.reduce((s,h) => s + h[i], 0) / n : null;
    const baselineLoss = mean(0), adaptiveLoss = mean(1);
    const rollback = n >= 8 && adaptiveLoss > baselineLoss + 0.01 &&
      recent.filter(([b,a]) => a > b).length >= 0.7 * n;
    const comparisons = ordering.slice(-16);
    const inversionRate = comparisons.reduce((a,b) => a+b,0) / (comparisons.length || 1);
    const headroom = comparisons.length < 5 ? 1 : clamp(0,1,inversionRate / 0.20);
    const confidence = rollback ? 0 : strength() * headroom;
    return {
      count, rollback, confidence,
      weights:w.slice(0,N).map(v => confidence*v),
      interactions:combos.map(([i,j],k) => ({i,j,weight:w[N+k]*confidence})),
      metrics:{sessions:n,pairs,baselineLoss,adaptiveLoss},
      score:x => confidence && valid(x) ? bonus(features(x),confidence) : 0
    };
  }
  globalThis.CrateLearning = Object.freeze({train});
})();
