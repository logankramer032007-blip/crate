# Crate 2 responsibilities

[Master specification](MASTER.md) defines product scope. Every role reads the introduction and sections **1-3, 17-18, 20-24**, plus its row below. The lead owns coverage of all 24 sections. Each row links to the role's starting task.

| Role | Additional sections or full review |
|---|---|
| [lead](prompts/lead.md) | 1-24 |
| [audio](prompts/audio.md) | 4-6, 10-11, 13, 16 |
| [catalog](prompts/catalog.md) | 4, 8-11, 14-15 |
| [graph](prompts/graph.md) | 6-8, 11-16 |
| [ranking](prompts/ranking.md) | 4-8, 10-16 |
| [taste](prompts/taste.md) | 6-7, 11-16 |
| [performance](prompts/performance.md) | 4-11, 15, 19 |
| [ui](prompts/ui.md) | 5, 9-16, 19 |
| [providers](prompts/providers.md) | 4-5, 8-11, 15 |
| [qa](prompts/qa.md) | 1-24 |
| [review](prompts/review.md) | 1-24 |

## How to assess progress

- Start by comparing the current checkout and prior results against the specification. Reuse completed increments. For every missing requirement name the owner and next test.
- Use section 22 for integration order. Independent research, tests and prototypes can run concurrently. The lead routes cross-module changes and maintains one record per section in coordination/status/lead.md with state, evidence, outstanding gaps and owner. Continue after initial tasks.
- At each phase, run checks, ask QA to verify behavior and have the read-only reviewer challenge the evidence. Resolve failures and repeat affected checks. Use authorized data for listening evaluations. Report missing access or data as a gap.
- Before declaring completion, account for all 16 items in section 23 individually with paths or explicit limitations. Never treat passing preflight as product completion.
