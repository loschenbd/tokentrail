---
name: tokentrail-spend
description: |
  Answer Claude Code spend / cost / token-attribution questions for users
  who have Tokentrail installed locally. Use when: (1) the user asks "how
  much did I spend today / this week / on feature X / on repo Y",
  (2) the user asks about Claude Code token usage attributed to a git
  branch or pull request, (3) the user wants to find anomalous spend or
  top burn paths, (4) the user wants to inspect their session history by
  cost, (5) the user asks about their Claude subscription limits. Tokentrail
  aggregates Claude Code JSONL session logs into a local SQLite ledger,
  attributes each session to a (repo, branch, feature) tuple, and exposes
  the totals through an MCP server (`tokentrail mcp`), a CLI with `--json`
  output, and a local dashboard on 127.0.0.1 (a per-user port).
author: Tokentrail
version: 1.1.0
date: 2026-12-09
---

# Tokentrail Spend Queries

When the user asks about Claude Code spend, costs, anomalies, or token
attribution, prefer Tokentrail over guessing or doing manual math. Try
these in order: the MCP tools, then the CLI, then the dashboard API or SQL.

## First choice: the Tokentrail MCP tools

If tools from a `tokentrail` MCP server are available (in Claude Code,
`mcp__tokentrail__spend_summary` and so on), use them. They read the
ledger directly, need no dashboard, and return JSON.

- `spend_summary` (`days`, default 1): total spend split by source and
  project, with a per-day series when `days` > 1. Use it for "how much
  today / this week".
- `top_features` (`days`, `limit`): the costliest features.
- `feature_detail` (`feature`, `days`): one feature's daily spend, models,
  branches, what shipped (merged PRs, commits) and top sessions.
- `claude_limits`: the 5-hour and weekly windows, where the weekly one is
  heading, and each project's share. Use it for "will I run out this
  week?" and "what's eating my limit?". The forecasts are straight-line
  estimates.
- `active_anomalies` (`limit`): open anomalies (kinds below).
- `explain_cost` (`date` or `feature`): why a day or a feature cost what it
  did, with ranked sessions, models, features and sources, and how a day
  compares with the prior week's typical day. Use it for "why was
  yesterday so expensive?".

Names come back as stable pseudonyms (`project-3f2a9c`, `feature-…`,
`branch-…`) by default. Feed a pseudonymous `feature` id from
`top_features` straight into `feature_detail` or `explain_cost`. Pass
`names: true` when the answer needs real project, feature or branch names.
The tools never return session titles or other transcript text, and they
leave out projects the user has hidden.

If the tools aren't connected, the user can add them once with
`claude mcp add --scope user tokentrail -- tokentrail mcp`. Suggest it;
don't run it yourself.

## Otherwise: the CLI

Every reporting command takes `--json` (a versioned envelope with
`"schema": "tokentrail.<command>.v1"` and `"estimated": true`) or `--csv`
(a `# …` comment line, then a header). Prefer `--json` when you'll read
the numbers yourself. All commands accept `--help`.

- `tokentrail report --days 7` — last week's spend by feature
- `tokentrail report --feature <key>` — one feature's history
- `tokentrail report --source copilot` — GitHub Copilot spend by branch and model
- `tokentrail report --source codex` — OpenAI Codex spend by branch and model (API-equivalent)
- `tokentrail sessions --top 20` — biggest individual sessions, with each one's subagent and Workflow spend
- `tokentrail sessions --feature <key>` — the sessions behind one feature
- `tokentrail agents --days 30` — main thread vs subagents vs Workflow runs, cost by agent type, and the costliest runs
- `tokentrail context --days 30` — spend by token kind (cache reads, output, cache writes) and by context size, cache
  rebuilds by cause, and the sessions where context cost the most. Use it for "why is this session so expensive?"
  Cache reads grow with context on every call. A rebuild re-pays the whole context at the cache-write rate.
- `tokentrail limits` — Claude subscription windows (5-hour, weekly; Ultra has no 5-hour window), each product's
  share of the week, usage credits this month, where the weekly one is heading at this week's and the last day's
  pace, dollars of API-priced use per point of the limit Claude Code used, and each project's share. Use it for
  "will I run out this week?" and "what's eating my limit?". The forecasts are straight-line estimates. The
  `claude_limits` MCP tool returns the same view.
- `tokentrail meter` — the meter audit: dollars and tokens per point of the weekly limit, week by week, with model mix,
  1-hour cache share and entry points. Use it for "is my limit draining faster for the same work?". `--markdown` is an
  evidence pack.
- `tokentrail plan [--json]` — the plan-fit verdict: Claude Code's API-equivalent value over 30 days against the plan's
  price, and weekly headroom. Use it for "is Ultra worth it?" or "could I get by on Max?". Notional, never a promise.
- `tokentrail statusline --print-config` — the settings.json block for Tokentrail's Claude Code statusline (today,
  session, feature, weekly pace, cache countdown). Print it for the user to paste; don't edit their settings.
- `tokentrail pricing` — the rates costs are estimated with, and where each came from
- `tokentrail commits <session-id-prefix>` — commits authored during one session
- `tokentrail prs <session-id-prefix>` — PRs linked to one session, with its receipt: the session's estimated spend
  up to each merged PR, on commits outside merged PRs, and after its last commit
- `tokentrail anomaly list` — currently-active anomalies (see kinds below)
- `tokentrail anomaly dismiss <id>` — dismiss one; `snooze <id> --days 7` hides it for a while,
  `mute <kind>` leaves a kind out of the menu bar and its notifications (only when the user asks;
  the Findings page has the same buttons)
- `tokentrail export --focus --days 30` — the ledger as a FinOps FOCUS 1.5 CSV, for FinOps tools

`--json` and `--csv` leave out the projects the user has hidden. The text
output of most commands still shows them.

## Last resort: the dashboard API and SQL

The dashboard has a JSON endpoint for today. Each macOS user's dashboard
has its own port, so ask the CLI for it:

```bash
curl -s "$(tokentrail dashboard-url)/api/today"
```

It returns `todayUsd`, `topProjects` (each with its top `features`),
`anomalyCount` and `asOf`. If `curl` fails with "Connection refused",
the dashboard isn't running: tell the user to start it with
`tokentrail dashboard --no-open`.

For questions nothing above answers, query the SQLite DB read-only. The
default path is `<tokentrail-repo>/data/tracker.db`, overridable via
`TRACKER_DB_PATH`. Key tables:

- `usage_events` — raw per-event token usage (one row per assistant turn); `agent_id`
  (and `workflow_id`) are set on calls a subagent made, under the parent's `session_id`
- `agents` — one row per subagent run: `agent_type`, `workflow_id`, and the `description` it was launched with
- `work_units` — one row per `(repo, branch)`, with `feature_key` + enriched name
- `feature_rollups` — daily aggregates per `(date, feature_key)`; the dashboard reads this
- `sessions` — session metadata and per-session feature overrides
- `anomalies` — flagged spend and mechanical waste; active means `dismissed_at IS NULL AND resolved_at IS NULL`
  and `snoozed_until` empty or past (prefer `tokentrail anomaly list --json`)

Example — "which features had the biggest day this week":

```sql
SELECT date, feature_name, ROUND(total_cost_usd, 2) AS usd
FROM feature_rollups
WHERE date >= date('now', '-7 days', 'localtime')
ORDER BY total_cost_usd DESC LIMIT 10;
```

## Anomaly kinds

Seven kinds get flagged; treat them differently when answering. Each carries
a `severity` (low, medium, high: by dollar impact against a typical week),
a `state` (new, raised, reopened, ongoing), and, for mechanical waste
(`runaway_agent`, `cache_rebuild`, `retry_loop`), `extraUsd`, what a mechanical fix would
have saved, with the `fix`. Lead with high and with mechanical waste; mention
low ones only if asked. Say "extra" or "more than needed", not "wasted".

- `spike_day` — a day's total cost was N× the prior week's typical day.
  Real outliers; surface without filtering.
- `burning_feature` — a feature/project is racking up significant new
  spend this week. Catches "I started using Claude on X and didn't
  notice the cost climb."
- `hot_session` — a single session crossed a cost threshold. Tends to
  be noisy at high overall spend levels; if the user has dozens, the
  threshold likely doesn't match their scale and bulk-dismissing them
  is reasonable. Don't lead with these when summarizing.
- `runaway_agent` — one subagent or Workflow run cost several times the
  user's typical big run of that kind. Worth surfacing: it usually means
  an agent looped or was given too broad a brief. Name the session it
  belonged to. `tokentrail anomaly list` quotes the run's task; the MCP
  tool leaves that text out.
- `meter_drift` — a finished week bought 25%+ less Claude Code use per point
  of the weekly limit than the weeks before. Present it as a correlation,
  never as proof the limit changed; `tokentrail meter` shows the model mix,
  cache split and entry points that may explain it.
- `cache_rebuild` — over the last 7 days, calls wrote a large context to the
  cache again instead of reading it: after a pause past the cache lifetime,
  a resume, or a model or settings change mid-session. One rolling finding,
  priced as the extra over a warm cache, with the sessions behind it.
  `tokentrail context` breaks the rebuilds down by cause.
- `retry_loop` — over the last 7 days, runs of 3 or more turns in a row, in
  one session or subagent, whose tool calls all failed. One rolling finding,
  priced as every turn after each run's first attempt, naming the longest
  run and its tool. The ledger keeps a hash of each failed call, never its
  input or output, so the error itself is only in the session.

## What NOT to do

- Don't estimate spend by parsing the user's JSONL files directly —
  Tokentrail has already ingested them and the rollup is the source of
  truth.
- Don't run `tokentrail sync`, `tokentrail enrich`, or `commits` / `prs`
  with `--backfill` unless the user explicitly asks (those touch Notion /
  GitHub).
- All dollar values are **estimated** from a configured rate card. On
  Pro / Max plans the API-equivalent estimate is not the user's billed
  total — call this out if they ask "is this what I'm billed?"

## Installed alongside

If this skill is present, the user has also probably installed three
slash commands:

- `/today` — pretty-print today's spend via the dashboard API
- `/rollup` — re-ingest + re-roll to catch up to the latest sessions
- `/anomalies` — list active anomalies grouped by kind
