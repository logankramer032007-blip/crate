// Genre tags and starting years never move or drop anyone.
(() => {
  const look = mbArtist;
  mbArtist = async (...a) => ({...await look(...a), begin:null, found:true});
  genreSim = () => 0.3; // the neutral point: no push up or down, and never a clash
})()
