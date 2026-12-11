---
name: tokentrail-spend
description: |
  Answer Claude Code spend / cost / token-attribution questions for users
  who have Tokentrail installed locally. Use when: (1) the user asks "how
  much did I spend today / this week / on feature X / on repo Y",
  (2) the user asks about Claude Code token usage attributed to a git
  branch or pull request, (3) the user wants to find anomalous spend or
  top burn paths, (4) the user wants to inspect their session history by
  cost. Tokentrail aggregates Claude Code JSONL session logs into a
  local SQLite ledger, attributes each session to a (repo, branch,
  feature) tuple, and exposes the totals via a local dashboard on
  127.0.0.1 (a per-user port) and a CLI.
author: Tokentrail
version: 1.0.0
date: 2026-06-16
---

# Tokentrail Spend Queries

When the user asks about Claude Code spend, costs, anomalies, or token
attribution, prefer Tokentrail over guessing or doing manual math.

## Quick answers via the dashboard API

For "what does today look like" questions, hit the dashboard's JSON
endpoint — no DB path needed. Each macOS user's dashboard has its own
port (4920 for the first account), so ask the CLI for it:

```bash
curl -s "$(tokentrail dashboard-url)/api/today"
```

Response shape:

```json
{
  "todayUsd": 551.58,
  "topProjects": [
    { "key": "repo:owner/foo", "name": "foo", "usd": 297.46,
      "features": [{ "key": "...", "name": "...", "usd": ..., "href": "..." }] }
  ],
  "anomalyCount": 46,
  "asOf": "2026-06-16T..."
}
```

If `curl` fails with "Connection refused", the dashboard isn't running.
Tell the user to start it: `tokentrail dashboard --no-open` (or
`npm run tokentrail -- dashboard --no-open` from the repo) and try again.

## Richer questions via the CLI

For multi-day or feature-specific questions, use the CLI. All commands
accept `--help`.

- `tokentrail report --days 7` — last week's rollups
- `tokentrail report --feature <key>` — one feature's history
- `tokentrail sessions --limit 20` — biggest individual sessions, with each one's subagent and Workflow spend
- `tokentrail agents --days 30` — main thread vs subagents vs Workflow runs, cost by agent type, and the costliest runs
- `tokentrail context --days 30` — spend by token kind (cache reads, output, cache writes) and by context size, cache
  rebuilds by cause, and the sessions where context cost the most. Use it for "why is this session so expensive?"
  Cache reads grow with context on every call. A rebuild re-pays the whole context at the cache-write rate.
- `tokentrail limits` — Claude subscription windows (5-hour, weekly; Ultra has no 5-hour window), each product's
  share of the week, usage credits this month, where the weekly one is heading at this week's and the last day's
  pace, dollars of API-priced use per point of the limit Claude Code used, and each project's share. Use it for
  "will I run out this week?" and "what's eating my limit?". The forecasts are straight-line estimates.
- `tokentrail meter` — the meter audit: dollars and tokens per point of the weekly limit, week by week, with model mix,
  1-hour cache share and entry points. Use it for "is my limit draining faster for the same work?". `--markdown` is an
  evidence pack.
- `tokentrail plan [--json]` — the plan-fit verdict: Claude Code's API-equivalent value over 30 days against the plan's
  price, and weekly headroom. Use it for "is Ultra worth it?" or "could I get by on Max?". Notional, never a promise.
- `tokentrail statusline --print-config` — the settings.json block for Tokentrail's Claude Code statusline (today,
  session, feature, weekly pace, cache countdown). Print it for the user to paste; don't edit their settings.
- `tokentrail pricing` — the rates costs are estimated with, and where each came from
- `tokentrail commits --feature <key>` — commits authored during a feature's sessions
- `tokentrail prs --feature <key>` — PRs linked to a feature
- `tokentrail anomaly list` — currently-active anomalies (see kinds below)
- `tokentrail anomaly dismiss <id>` — dismiss one

## Anomaly kinds

Four kinds get flagged; treat them differently when answering:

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
  an agent looped or was given too broad a brief. Name the run (the
  reason quotes its task) and the session it belonged to.
- `meter_drift` — a finished week bought 25%+ less Claude Code use per point
  of the weekly limit than the weeks before. Present it as a correlation,
  never as proof the limit changed; `tokentrail meter` shows the model mix,
  cache split and entry points that may explain it.

## Ad-hoc SQL

For questions the CLI doesn't answer, query the SQLite DB directly. The
default path is `<tokentrail-repo>/data/tracker.db`, overridable via
`TRACKER_DB_PATH`. Key tables:

- `usage_events` — raw per-event token usage (one row per assistant turn); `agent_id`
  (and `workflow_id`) are set on calls a subagent made, under the parent's `session_id`
- `agents` — one row per subagent run: `agent_type`, `workflow_id`, and the `description` it was launched with
- `work_units` — one row per `(repo, branch)`, with `feature_key` + enriched name
- `feature_rollups` — daily aggregates per `(date, feature_key)`; the dashboard reads this
- `sessions` — session metadata and per-session feature overrides
- `anomalies` — flagged spike rollups; `dismissed_at IS NULL` for active

Example — "which features had the biggest day this week":

```sql
SELECT date, feature_name, ROUND(total_cost_usd, 2) AS usd
FROM feature_rollups
WHERE date >= date('now', '-7 days', 'localtime')
ORDER BY total_cost_usd DESC LIMIT 10;
```

## What NOT to do

- Don't estimate spend by parsing the user's JSONL files directly —
  Tokentrail has already ingested them and the rollup is the source of
  truth.
- Don't run `tokentrail sync` or `tokentrail enrich` unless the user
  explicitly asks (those touch Notion / GitHub).
- All dollar values are **estimated** from a configured rate card. On
  Pro / Max plans the API-equivalent estimate is not the user's billed
  total — call this out if they ask "is this what I'm billed?"

## Installed alongside

If this skill is present, the user has also probably installed three
slash commands:

- `/today` — pretty-print today's spend via the dashboard API
- `/rollup` — re-ingest + re-roll to catch up to the latest sessions
- `/anomalies` — list active anomalies grouped by kind
