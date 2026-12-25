// Candidates are found the same way, then ranked by sound alone.
(() => {
  const make = makeScorer, look = mbArtist;
  makeScorer = (t, e, d, ts) => make(t, e, null, ts);
  mbArtist = async (...a) => ({...await look(...a), begin:null, found:true});
  genreSim = () => 0.3;
  rankOf = g => g.score;
})()
