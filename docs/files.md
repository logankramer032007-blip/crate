# Where everything is

No build step: `index.html` loads these files in order, and they all share one set of names.

| File | Job |
| --- | --- |
| `js/tools.js` | Small helpers and settings every other file uses |
| `js/library.js` | Saved songs: storing, adding, importing, exporting |
| `js/sound.js` | The AI sound model, decoding audio, listening to previews |
| `js/catalog.js` | Lookups on Apple, Deezer, Audius and MusicBrainz |
| `js/breakdowns.js` | Describing how a song sounds |
| `js/taste.js` | Ratings, tuning sliders, feedback |
| `js/history.js` | What was already shown, and blocked artists |
| `js/ranking.js` | Scoring candidates and choosing the final list |
| `js/finding.js` | Finding candidates: related artists, producers, shared listeners |
| `js/search.js` | The Discover search |
| `js/results.js` | Showing Discover results and explaining picks |
| `js/player.js` | Playing previews |
| `js/playlists.js` | Importing a playlist and finding songs that fit |
| `js/extras.js` | Deep cuts, new releases, flowing playlist |
| `js/crate2.js` | Crate 2 trial: a sound-only list to compare with the usual one. Does nothing unless the address has `?crate2` |
| `app.js` | Starts Crate, after everything above |

When changing any of them, raise the `?v=` number on all of them in `index.html`. A new file also goes in
`index.html` and `sw.js`; `tests/files.py` checks both.
