# Crate's scorecard

Code tests say whether Crate is broken. The scorecard says whether its picks are good.

It opens the real site in a real browser, searches from one song of a playlist somebody made, and checks how
many of that playlist's other artists come back. Any commit or branch can be scored, so there's no second copy
of the ranking to keep in step.

## Using it

1. List the versions to compare in `plan.json`. `ref` is a branch or commit. `tweak` is a small file in
   `tweaks/` that changes one thing. The first version is what the others are compared with.
2. Push to the `scorecard` branch. GitHub runs it and saves `results/open.md`.

## Rules that keep it honest

- **A quarter of the playlists are locked.** Try ideas on the open ones as often as you like. Run `--locked` once,
  at the end, to check that a gain is real. Tuning against the locked ones ruins them.
- "Better" or "worse" means chance alone is unlikely to explain the gap. Try ten ideas and one may still get
  lucky, which is what the locked playlists are for.
- Test playlists are hidden from Crate, or its playlist search could read out the answers.

## What the columns mean

- **Matches in top 15:** hidden artists in the final list. The main score.
- **Found at all:** hidden artists Crate listened to, listed or not. A big gap to the first number means ranking
  is losing good picks.
- **Variety:** how different the picks sound from each other. Higher is more varied.
- **Smaller artists:** share of picks with under 100,000 Deezer fans.
- **Different artists:** low means the same names keep turning up in every search.
- **Songs heard** and **Slow lookups** (MusicBrainz, about a second each) are what make a search slow.

## What it can't tell you

A great pick that wasn't in the playlist counts as a miss, so compare versions rather than reading the score as a
grade. Apple Music and Audius are switched off here, so songs come from Deezer, and every search starts with no
taste history. `taste.html` covers the first gap: it plays two unlabeled lists and asks which is better.
