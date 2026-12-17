# How Crate learns

Start in Discover with one to five songs. You can choose up to three qualities or leave all unselected. Rate individual results, ideally including songs you would pass on. The model changes the next ranking. It leaves an active list in place. Playlists use the same learner.

## Your controls

Under Library → Taste DNA, review or remove feedback, pause new learning and personalized scoring, download your profile, or reset it. Pausing keeps explicit exclusions and ordinary search history. Resetting a profile is separate from clearing the audio library, recent recommendations and playlist sessions. Reset does not erase saved playlists or their own refinements.

Behavioral learning starts off. If enabled, manually replaying a completed preview, opening More by, and Dig from here supply weak positive evidence. Switching this off removes those observations. Skips, autoplay, playback failures, outbound links, and inactivity do not count as votes. No profile is uploaded by this code. Existing music searches still contact external music services.

The browser retains up to 240 latest distinct recording observations for the adaptive model, in addition to the existing ratings. They contain recording metadata, time, position, session, source, score features and a numeric representation of the search sound. Downloads include that private information. Keep them local.

## How rankings change

A bounded online logistic model learns an adjustment to the audio and description score. Similar queries share evidence, with short and long decay periods. The learner compares liked and rejected songs within the same list and limits repeated artist influence. Interaction terms such as vocals with production need more evidence. Ranking remains anchored to the current search. Producer, audience and genre boosts share a cap.

A rolling comparison checks prediction loss before updating on each eligible session. Persistent deterioration disables the adaptive bonus for that neighborhood. Consistently well-ordered base results also reduce its influence. The fallback retains the base ranker's existing relevant-rating and explicit feedback logic.

Only a close alternative can replace the last candidate for variety. Size-constrained and Around each song searches skip that swap. Source allocation shifts by at most one artist between producer and audience searches after sufficient distinct explicit votes. First-source attribution is imperfect when providers overlap.

## Verification

- Run `python tests/browser.py` with Playwright, Chromium and Node installed.
- Run `python tests/ranking_benchmark.py 6e05a87` with that commit available for the synthetic scoring comparison.
- Run `node tests/evaluate.cjs` for deterministic synthetic trials including the control.
- Run `node tests/evaluate.cjs /path/to/crate-profile.json` for a local chronological replay. The script compares scores only on explicitly rated candidates in mixed-feedback sessions. No file is uploaded.

Replay cannot establish how someone would have rated songs they never saw. It cannot measure catalog coverage or causal preference lift. Model constants and exploration limits are engineering defaults. Validate with independent listening trials before drawing conclusions about real-world satisfaction.
