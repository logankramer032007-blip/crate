# Task queue

## Integration lead

Start now. Check open reviews and refresh the dashboard. Own shared interfaces, app wiring, release flags, cache versions and coordination documents. Review each diff against its starting SHA. Run combined tests in a temporary checkout before accepting changes. Keep v2 off by default. Verify legacy worker responses, cancellation, data migration, mobile fallback and rollback before enabling anything.

## Audio intelligence

Starter module landed. Build the worker adapter next. Trace worker.js and js/sound.js. Extend summarizeSections with a pure adapter from timestamped worker outputs. Keep the original aggregate path available. Preserve independent windows, suppress silence and map offsets to seconds. Test short clips, overlapping windows, invalid vectors and cancellation. Provide the lead with a proposed worker change.

## Catalog and retrieval

Exact in-memory baseline landed. Add persistence next. Trace js/library.js and js/sound.js. Add a versioned local persistence adapter around createIndex for authorized vectors. Preserve the existing IndexedDB schema and support rollback. Verify model isolation, deletes, deduplication, reindexing and exact top-k recall against brute force. Report memory cost.

## Knowledge graph

Start offline with fixtures. Wait for ranking before evaluating real gains. Inspect the existing knowledge-graph branch including graph/results.json and kg/ before writing anything. Compare with main and preserve prior experiments. Implement a sparse bounded neighborhood index with evidence, confidence and versioned edges. Cap hub influence. Test disconnected tracks, cycles and a popular unrelated artist. Report graph-on vs graph-off outcomes.

## Ranking

Start with audio and catalog baselines. Integrate graph and taste after review. Trace js/finding.js, js/ranking.js, js/search.js and js/playlists.js. Build a deterministic ranker over global and section matches. Test multi-seed weights, unavailable features, duplicate artists and a single misleading section. Enforce an acoustic floor before graph or taste adjustments. Compare exact retrieval alone against each added signal.

## Personalization

Start on fixtures. Coordinate score ranges with ranking. Read learning.js, dna.js, js/history.js and js/taste.js. Implement a bounded contextual adjustment using explicit feedback. Test cold start, undo, pause, reset, conflicting tastes and failed playback. Keep history local. Show that removing a rating restores baseline and a weak acoustic match cannot win through preference alone.

## Performance

Benchmark starter modules now. Repeat after integration. Profile the existing worker and v2 retrieval separately. Build a seeded benchmark comparing exact search against a full sort. Test memory, cold and warm runs, cancellation and phone fallback. Record hardware and sample sizes. Report latency percentiles and recall before proposing optimizations.

## Interface

Prototype on fixtures. Wait for reviewed ranked results before wiring. Inspect the live Discover, Playlists, New releases and Library views plus js/results.js and js/extras.js. Prototype an accessible isolated result component with section choice, evidence and clear fallback. Preserve simple search and existing controls. Test keyboard, narrow screens, missing audio and reduced motion. Supply integration instructions.

## Music integrations

Start with metadata fixtures. Report rights gaps to catalog. Audit js/catalog.js, js/player.js and js/playlists.js. Document provider permissions with official sources. Build a pure metadata resolver separating recording versions and playback, analysis and storage permissions. Default unknown permissions to disabled. Test remixes, unavailable providers and ambiguous IDs. Do not download music.

## Independent QA

Pipeline smoke tests landed. Review every proposed integration. Review source and diffs independently. Keep v2/qa tests independent of implementation internals. Add regression cases for unknown models, stale requests, duplicate versions, graph bias and taste undo. Compare the legacy pipeline with v2 under identical conditions. Keep synthetic checks separate from blind human listening results. Return failures with reproducible steps and retest fixes.