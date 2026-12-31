# Codex as a usage source

Status: built on `feat/codex-source`, December 2026. Format read from
openai/codex at `cfbdbdc` (28 December 2026, after rust-v0.180.0); rates from
[OpenAI's pricing page](https://developers.openai.com/api/docs/pricing) on
30 December 2026.

## Shape

The Copilot pattern: a read-only reader, one command, rows in `usage_events`
with `source = 'codex'`. Attribution, rollups, budgets and pages then work as
they do for the other sources. The `Source` interface refactor isn't needed
for a fourth source and is left alone.

## What Codex writes

`$CODEX_HOME/sessions/YYYY/MM/DD/rollout-*.jsonl` and
`$CODEX_HOME/archived_sessions/` (default `~/.codex`). Files idle for a week
may be compressed to `.jsonl.zst`. Lines used:

| Line | For |
|---|---|
| `session_meta` | thread, session, parent, folder, branch, commit, CLI version |
| `turn_context` | model and folder from here on |
| `event_msg` / `thread_settings_applied` | service tier (Fast, Flex, Ultrafast) |
| `token_usage_record` (0.153.0 on) | one API response: id, model, tokens |
| `event_msg` / `raw_response_completed` with `guardian` | a reviewer's response, billed to the turn that asked |
| `event_msg` / `token_count` (before 0.153.0) | running totals |

Prompts, replies and tool output are never kept.

## Not counting twice

- `input_tokens` includes cached and cache-write tokens, and `output_tokens`
  includes reasoning. Rows store uncached input, cache reads and cache writes
  apart, as Claude's do.
- 0.153.0 on: the event id is the response id. Forks, reverts, archiving and
  compression copy lines with their response ids, so copies are ignored.
  `token_count` is ignored in these files: subagent forks copy the parent's
  counts without its records.
- Before: each `token_count` is billed as the change in the running total.
  Repeats have the same total. A fork's copied prefix is skipped when the
  parent's row with that total is in the ledger, so files are read oldest
  first.
- `ingest_file_state` skips unchanged files.

## Prices

`config/pricing-openai.ts` holds OpenAI's list prices, including the
long-context tier (prompts over 272,000 tokens) and service-tier multipliers.
They are API-equivalent estimates: a ChatGPT plan isn't billed per token.
Stored Codex rows are repriced when the card changes, under their own
fingerprint. A model with no listed price borrows the nearest one and shows
up in trail health, as an unpriced Claude model does.

## Not in scope

OpenAI API account spend (organization costs API, admin key), Codex limits,
session titles, and commit linking for Codex sessions.
