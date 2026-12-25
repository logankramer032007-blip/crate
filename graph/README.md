# Crate's knowledge graph

`build.py` turns two public-domain datasets into small files that `graph.js` reads in the browser.

| Source | Gives | License |
| --- | --- | --- |
| MusicBrainz core data | Bandmates, collaborations, producers, labels | CC0 |
| Discogs monthly dump | Styles | CC0 |

MusicBrainz's genres and tags are for non-commercial use only, so the graph never includes them. The rest of
Crate still looks some of those tags up live. That needs sorting out before Crate charges anyone.

## How it's used

- **Finding:** up to 6 of the closest linked artists join each search, and Crate listens to them like any other.
- **Ranking:** a link adds a small boost under the same cap as producers, listeners and genre. Sound stays in charge.
- **Speed:** clearly linked artists skip the MusicBrainz check, which is limited to about one a second.
- **Missing artists:** no boost and no penalty. With no `kg/` folder at all, Crate works as it did before.

## Build

Needs Python with numpy and scipy, and the two downloads.

    python graph/build.py extract --mbdump mbdump.tar.bz2 --discogs discogs_releases.xml.gz --work work/
    python graph/build.py build --work work/ --out kg/ --seeds graph/seeds.txt --max-artists 20000

## Test

`python graph/evaluate.py` is the hidden-song test: does the graph bring back more of the artists
people put in the same playlist? Publish `kg/` only if it says "better", or "no clear difference" with faster searches.
It also needs ffmpeg, onnxruntime, torch, transformers and huggingface_hub.

`.github/workflows/graph.yml` does all of this on GitHub, on the `knowledge-graph` branch only.

`tests/graph_test.py` and `tests/graph_browser.py` check the code on invented data. They say nothing about quality.
