# Start the local Crate team

Use Git and Node.js 22+ with npm. From a fresh clone on crate2/integration run `node coordination/local.mjs`. The launcher runs checks and uses npx to obtain the latest official @openai/codex package in the npm cache. No global install is required. Use ChatGPT sign-in, confirm project trust after reviewing the checkout and watch actual subagents in Codex. The ten-agent ceiling is a request, subject to client and service limits. Parallel usage can consume your allowance quickly.

For checks alone run `node coordination/local.mjs --check`. To resume in this directory use `npx --yes @openai/codex@latest resume --last`. Do not launch a second team on the same checkout. Review [local assignments](LOCAL.md). Separate-chat branch prompts remain available in [START.md](START.md).
