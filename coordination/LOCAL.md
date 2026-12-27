# Crate local team

Run only in a dedicated checkout of crate2/integration. This is the local shared-checkout protocol. The branch-specific commit and status instructions in coordination/prompts are for separate chats only. For this run use their Assignment sections and the rules here instead.

## Specification

Read [MASTER.md](MASTER.md) in full and [SECTIONS.md](SECTIONS.md). Give every worker its mapped sections and shared requirements explicitly, including on resume. Ask workers to identify their sections and remaining gaps. Preserve existing assignments and completed work. The table defines first increments only. Continue against the master specification in section 22 order until all feasible work is verified. Follow the reporting rules in SECTIONS.md.

## Lead

Read coordination/PROJECT_PLAN.md, INTERFACES.md, ISSUES.md and current source. Preserve the completed audio, catalog, QA and integration baseline. Check existing status and code before scheduling. Never reset or discard work. Keep main, deployment, production data and paid services untouched. No external music downloads or new credentials.

For a new run start ten subagents in parallel in the same workspace, one per row below. On resume reuse existing workers and fill only missing roles. Give each its role, exclusive path, the Assignment from coordination/prompts/<role>.md where available, and these constraints. Run independent tasks on synthetic fixtures immediately. Do not wait for a previous role before issuing the other assignments. Report which agents actually started and any capacity limit. Queue any refused launches without duplicating active work.

|Role|Exclusive writable path|First increment|
|---|---|---|
|audio|v2/audio/|Adapt timestamped worker results without changing the legacy worker.|
|catalog|v2/catalog/|Versioned persistence adapter with rollback tests.|
|graph|v2/graph/|Inspect origin/knowledge-graph via git show. Build bounded sparse expansion on fixtures.|
|ranking|v2/ranking/|Deterministic ranking with an acoustic floor and optional graph and taste inputs.|
|taste|v2/taste/|Bounded reversible feedback with neutral cold start.|
|performance|v2/performance/|Seeded exact-search benchmark against a full sort.|
|ui|v2/ui/|Accessible standalone section picker with keyboard and empty states.|
|providers|v2/providers/|Recording identity and permission checks with metadata fixtures only.|
|qa|v2/qa/|Independent regression tests on existing integration and proposed contracts.|
|review|none|Read-only engineering review of the baseline and later combined changes. Report reproducible findings with file locations.|

## Worker rules

Use the existing checkout. No checkout switching, staging, commits, pushes, shared file edits, additional agents, external downloads or production changes. Read other modules only. Maintain existing public APIs. Add focused Node tests inside your owned directory and run them. Return changed paths, evidence, unresolved dependencies and a specific next step. If your increment is already complete, test it and tackle the next documented gap. Use the lead for interface changes.

## Integration

Only the lead edits shared files and uses Git writes. Track actual starts, completions and blockers in the conversation. After workers finish, inspect diffs including new files. Run node coordination/check.mjs, resolve failures with the owners and request a second review of the combined diff. Keep experimental paths opt-in. Preserve local data and legacy defaults. Record observed results in coordination/status/lead.md. Stage only reviewed paths explicitly, commit locally on crate2/integration when tests pass and identity is configured. Never force push or publish. Report the local commit or remaining uncommitted changes. Separate synthetic evidence from listening tests. Local progress is visible in Codex. The GitHub branch dashboard updates only when branch changes are pushed.
