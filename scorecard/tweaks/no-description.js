// The written description of the song isn't matched against candidates.
(() => { const make = makeScorer; makeScorer = (t, e, d, ts) => make(t, e, d && {...d, textEmb:null, weights:[]}, ts); })()
