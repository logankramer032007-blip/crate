# Crate redesign review

The baseline is `df7ce93` on `backup/pre-redesign-df7ce93`. The redesign includes the Audius changes from `ba65e3b`. All original HTML IDs and named JavaScript functions remain. This inventory confirms that the entry points are present. The test coverage below describes which behaviors were actually exercised.

## Before and after

| Desktop | Mobile |
| --- | --- |
| [Original](before-desktop.png) · [Redesign](after-desktop.png) | [Original](before-mobile.png) · [Redesign](after-mobile.png) |

Chromium full-page captures used the same fresh browser settings at 1366 × 900 and 390 × 844. External requests were blocked to isolate layout, so the original uses fallback fonts. First-use model downloads and third-party network timing vary.

## What changed

The original layout put tuning, library maintenance and discovery on one long page. A first search could trigger an AI download before the user took any action. The primary action was below the viewport on both test screens. The new navigation keeps all four sections mounted, preserves drafts and playback, and puts the five full-width controls in a disclosure with a preference summary. Library adds a searchable saved-song list. Results keep service links under Open in. The player adds a selectable queue and volume where the platform permits it.

The model now loads on demand, moving download time to first use. Crate reports downloaded bytes and real stage counts. Indeterminate work no longer shows invented completion percentages. Suggestions can arrive while a slower catalog is pending. Successful queries are cached in memory for one minute, capped at 32 entries. Crate requests audio and metadata from outside providers. Local storage and the IndexedDB schema are unchanged. Machine learning workers, playlist helper and scoring weights are unchanged.

Song and audio-file searches may now enter the existing discovery pipeline with an empty library. Description search still compares against saved songs. The player prefers the actual Audius stream for Audius entries. Reset now clears the fan limit along with sound preferences.

## Measurements

| Metric | Original | Redesign |
| --- | ---: | ---: |
| Find button top, desktop | 1,130 px | 649 px |
| Find button top, phone | 1,476 px | 560 px |
| Initial phone page height | 2,556 px | 844 px |
| First suggestion with a slow catalog | 3.83 s | 1.54 s |
| Repeated suggestion | 3.42 s | 0.36 s |
| Catalog calls on repeat | 2 | 0 |

The latency comparison was one controlled Chromium run per version. Apple returned a fixture immediately, Deezer failed after three seconds and Audius was unavailable. Timings include typing debounce and browser automation. This measures time to the first visible suggestion, not full recommendations or typical provider latency.

## Feature preservation and checks

| Area | Evidence | Remaining checks |
| --- | --- | --- |
| Song, multi-song, upload, description | Real Apple and Audius suggestions, file selection, live description ranking against three Audius tracks | Five simultaneous picks, local file analysis across codecs |
| CLAP and breakdowns | Real worker downloaded the audio model and processed Audius audio. A description returned Vincent, omgkirby and Sico Vox | Detailed trait accuracy, Qwen review and explanation generation |
| Tuning | Both panels checked at four widths. Four axes at −100, 0 and +100 across all 16 disabled masks, exact 12k fan input, reload and reset | Real Deezer size data, artist era coverage |
| Ranking, feedback and deep cuts | Ten ranked artists with fixture vectors, persisted likes, feedback controls retained | Live producer, ListenBrainz and MusicBrainz enrichment, deep cuts, exclusions, regeneration and additional batches |
| Playlists | CSV, TXT, XML and M3U parsing, three-track CSV matching with stored songs, all three flow algorithms | Spotify, Apple and Deezer public links, track-link lookup, large playlists and copy permissions |
| Player and links | Real Audius playback plus fixture play, pause, queue selection and continued playback across sections | Hardware media keys, mobile volume, every service destination |
| New releases | Offline completion and empty-state path, cancellation control added | Successful live Deezer release retrieval |
| Library and personalization | Imported fixture data, filtered saved songs, exported JSON, verified reload, retained taste and settings keys | Large user backups, private browsing and low storage |
| Accessibility and resilience | Keyboard tab navigation, 320/390/768/1280 px section checks, failed providers, no uncaught errors in offline suite. Automated axe checks on four initial views with tuning open reported no violations for selected WCAG A/AA rules | VoiceOver, TalkBack, physical touch devices and zoom. Automated checks cannot certify WCAG compliance |

Run `python tests/browser.py` with Python Playwright and Chromium installed. It serves local fixtures through browser routing and does not require production credentials. Live checks were separate. Deezer was unreachable from the test network and some Audius cover hosts returned 503. A local cover now replaces unavailable art.

## Before release

1. Retry live playlist imports, deep cuts, feedback regeneration and release checks on an unrestricted connection.
2. Test first-use downloads, cancellation, playback and the explanation model on a lower-memory phone.
3. Compare recommendation quality against a familiar playlist. Check that a new visitor can start a search unaided within ten seconds.
