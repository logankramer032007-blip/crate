# Crate 2 development

Start from main b90959d042151090125a7ab5063c836ac21c48c6. The integration branch contains isolated prototypes. No production rollout. The goal is to find unfamiliar recordings by sound even when listeners, producers and genres differ.

1. Preserve current behavior and capture reference searches. Read the code before relying on any proposed behavior. Document mobile memory limits, permission boundaries and catalog coverage.
2. Build independent audio, catalog and provider adapters. Prototype graph, taste and UI with deterministic fixtures. Benchmark early.
3. Compare audio alone, section retrieval, graph and personalization on identical candidate pools. Test playlist and multi-seed searches. Keep changes that improve measured outcomes within device budgets.
4. Lead wires accepted modules behind a disabled flag. Verify Song, Upload, Description, blends, playlist imports, Deep Cuts, Flow, new releases, library, Taste DNA, history, preview fallback, sharing, install and lite mode. Test keyboard and mobile. Require independent QA and a reversible migration before release.

## Handoff

GitHub is the shared record. Sessions run only while active. At start, handoff and review, read the latest branch statuses. Use [dashboard](AGENT_STATUS.md). Only the lead changes shared files. For integration, fetch both tips, inspect each diff, merge into a disposable checkout and run checks. Obtain QA review against the exact candidate SHA. Fix and rerun on failure. Fast-forward integration only after review and a fresh tip check. Sync each specialist branch with accepted changes before dependent work. No automatic publishing.