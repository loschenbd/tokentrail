# What to borrow from AI-DLC Command Center

Research note, 2026-12-09. Source: `aws-samples/sample-aidlc-command-center` at
`767fd43` (2026-11-25), cloned read-only outside this repo. Status: **shortlist,
nothing picked yet.**

## What the sample is

A local, read-only web dashboard for AWS's **AI-DLC** workflow, a spec-driven
agent process (intents → phases → stages → units, with gates, reviews and audit
logs) that runs inside Claude Code, Kiro, Codex or Cursor. It rebuilds
everything from the files AI-DLC writes, and it makes no AI calls.

- **Engineering view**: live local folders. Home ("Needs you" strip of open
  gates and questions, intent cards with Active/Idle/Ended liveness), and a
  per-intent page with lenses: Story (event narrative with a replay scrubber),
  Decisions, Artifacts (tree + provenance), Reviews, Units matrix, Learnings,
  Timeline (Gantt over compressed active time), Tokens (by phase, stage, model
  and agent), Issues. A **Health** page is an issue log: hard stops, failures,
  refusals and bypasses, each with the cause *as recorded*, a labelled remedy, and
  the source lines. Its hooks table can read hook failures from Claude Code
  transcripts (opt-in).
- **Portfolio view**: reads *committed* audits across repositories (GitHub,
  GitLab, Bitbucket adapters), stores them in SQLite, and can be hosted for a team
  with per-user tokens. It has delivery charts, "Needs attention" with evidence
  files, a token summary with a workspace × phase heatmap and time ranges,
  **Initiatives** (cross-repo groupings), Learnings with a heatmap and export, and
  CSV exports.
- **Stack**: Bun + TypeScript server, React + Vite UI, `bun test` against real
  temporary Git repos, Playwright and Chrome DevTools-protocol scripts for browser
  checks and screenshots.
- **Stance**: token *counts* only, with no dollars, estimates or projections.
  "Honesty over estimation" is a written design rule (see below).

## How it differs from Tokentrail

The two barely overlap. The sample reads **workflow records**; Tokentrail reads
**raw transcripts and git** and prices them. The sample refuses to show dollars;
Tokentrail is a cost ledger. Most of its surface (decisions, reviews, units,
learnings, gates) has no counterpart in Tokentrail's data and shouldn't be
forced in.

The parts worth borrowing:

1. **Its evidence discipline.** Every number can open the records it came from,
   and "unknown", "zero" and "inferred" never look alike.
2. **A handful of UI patterns**: compressed-idle-gap timelines, liveness, an
   issue log, keyboard navigation, export and copy actions.
3. **One data source we ignore.** Claude Code transcripts record every hook run,
   and Tokentrail already streams those files at ingest. Checked on a local
   machine: `attachment` records of type `hook_success`,
   `hook_non_blocking_error` and `hook_additional_context` carry `hookName`,
   `hookEvent`, `durationMs`, `exitCode` and the injected `content`, and
   `system`/`stop_hook_summary` records carry `hookErrors`. `jsonl-reader.ts`
   skips all of them today.

## License and reuse

**MIT-0** (MIT No Attribution): copying and modifying are allowed with no
attribution required. Keeping the file's SPDX line is a courtesy, not a duty.

Most of the code won't port anyway. Its UI is React; ours is server-rendered
HTML with vanilla JS and uPlot. Its runtime is Bun; ours is Node with
`node:test`. Code that could be lifted directly:

- `shared/redaction.ts` (16 lines): secret, token, AWS key and email
  redaction.
- The hook-record shapes and crash-text heuristics in
  `engineering/server/transcripts.ts`. Use it as a reference: half of it is
  AI-DLC-specific (re-prompt detection).
- The idle-gap compression math in `engineering/ui/src/lenses/Timeline.tsx` and
  `intent/Scrubber.tsx`: gaps over 2 h collapse to a fixed slot, with a
  wall-clock toggle.

Don't copy its screenshots, names or AWS/AI-DLC branding.

## Ranked shortlist

Ranked by value to Tokentrail users ÷ size, weighted toward the open problem from
the 2026-12-07 audit: screens don't yet show *where the money went and what it
built*.

### 1. Receipts: open the calls behind any number. Size **M**

- **In the sample:** "View evidence" / "Read audit evidence" on every count and
  issue. It opens the original record with its real line numbers, plus the
  supporting files written with it.
- **In Tokentrail:** every cost figure on session, feature, project and PR rows
  links to a receipt. The receipt lists the calls (time, model, the four token
  kinds, cost, the rate-book entry used, agent/Workflow) and how the session was
  attributed (which step of the attribution chain matched, and the inputs it
  saw). Each call links back to its transcript line, found at view time by
  event id, so no schema change is needed. This is also the natural home for
  the per-PR receipt proposed on 2026-12-07: slice a session's calls at each
  commit or merge, and label the remainder "not shipped".
- **Why:** "estimated" is easier to trust when you can trace the estimate. It
  answers "why is this feature $X?" without SQL, and it makes attribution bugs
  visible instead of silent.
- **Concerns:** transcripts older than Claude Code's 30-day retention can't be
  opened, so the receipt must say "transcript gone" for them, not error out.
  Receipts show session titles, so they stay local and never go into Notion
  bodies by default.

### 2. Honest states: unknown ≠ zero ≠ inferred. Size **S–M**

- **In the sample:** a written rule that five states never look alike: a value,
  a real `0`, `—` *not recorded* (with the reason on hover), ~~skipped~~, and
  *inferred* (dotted underline, with how it was worked out on hover). Health
  marks an item resolved only on evidence in a later record.
- **In Tokentrail:**
  - Separate "0 PRs" from "PRs not fetched" (no `GITHUB_TOKEN`, enrichment
    stale, or the session's commits were made in worktrees that aren't linked).
  - Mark inferred attribution (branch-slug fallback, mainline bucket, LLM topic
    on `main`) with a dotted underline and a hover that names the chain step.
  - Show "priced as nearest model" on calls the rate book didn't recognise.
- **Why:** this is the cheapest fix for the contradictions the 2026-12-07 audit
  found, such as a header saying "N PRs shipped" while What shipped says "no
  PR". The data is there; the UI flattens it.
- **Concerns:** none; it needs a small `fmt` helper and CSS class shared across
  render files.

### 3. Hook ledger: what your hooks cost, and whether they ran. Size **M**

- **In the sample:** a Hooks table (event, last run, state, drops) and an opt-in
  read of hook failures from Claude Code transcripts.
- **In Tokentrail:** ingest also captures `hook_*` records (name, event,
  duration, exit code, and the *length* of injected context, never its text).
  A Hooks section would show, per hook: runs, failures, time spent, and context
  injected. That context is converted to tokens and costed: each injected token
  is written to cache once, then re-read on every later call in the session.
  Tokentrail's own Stop hook gets a check too: sessions per repo with no
  matching snapshot in `session-hooks.jsonl` mean the hook isn't installed or
  isn't firing.
- **Why:** this is new ground. SessionStart and UserPromptSubmit hooks that
  inject a few KB of skill text are common, and their carry cost is invisible
  today. It fits the v0.22 context lens: "carrying context costs" now covers
  context you didn't type.
- **Concerns:** the injected-context cost is an estimate (chars → tokens), so
  label it that way. The record shapes are undocumented, so treat unknown shapes
  as "not recognised" the way the sample does.

### 4. Session trail page with compressed idle gaps. Size **M**

- **In the sample:** a Timeline and replay Scrubber over *compressed active
  time*. Idle gaps over 2 h collapse to a `┆┆` mark that shows the real length
  on hover, a wall-clock toggle restores real time, and marker lanes show gates,
  parks and failures.
- **In Tokentrail:** a new `/session/:id` page (none exists). It would show cost
  per call over compressed time, with each idle gap marked. Cache rebuilds from
  `context-costs.ts` sit right after the gap that caused them ("idle 9 min → 5-min
  cache expired → rebuild $X"). Lanes for subagent and Workflow runs, commits and
  PRs. The receipt (#1) lives at the bottom.
- **Why:** it makes `tokentrail context` visible, and it's the page that
  answers "what happened in this $Y session". Session rows in project and
  feature pages finally get somewhere to link to.
- **Concerns:** long sessions have thousands of calls, so bucket them by minute
  before rendering. Reuse uPlot rather than adding a chart library.

### 5. Live sessions and a cache countdown. Size **M**

- **In the sample:** liveness (Active if the last event was ≤ 2 min ago, then
  Idle, then Ended), a live activity rail, an SSE stream, a freshness label
  (`● LIVE · 2s ago` / `◌ IDLE · last event 3h ago` / `OFFLINE`), and the
  needs-you count in the tab title.
- **In Tokentrail:** a "Running now" list in the menu bar and on Overview. For
  each active session: its feature, cost so far, last-hour burn, and **time left
  on its prompt cache** (5-min or 1-h TTL from the last call), with the rebuild
  cost if it lapses.
- **Why:** it turns the context lens from a post-mortem into an in-the-moment
  nudge. "Answer that prompt in the next 2 minutes or pay $X to rebuild" is a
  cost signal nobody else gives.
- **Concerns:** it needs per-minute ingest for the active transcripts only, not
  a full `freshenIfStale`. Check daemon CPU, given the perf-investigation history.
  The TTL is inferred from the cache-write kind, so it is labelled inferred
  (#2).

### 6. Demo mode with synthetic data and a capture script. Size **M**

- **In the sample:** `bun run demo` seeds synthetic repos into a separate data
  folder, and `demo:live` appends events every 4 s. Capture scripts check that
  the seed is present, then shoot every screen at 1440 px in UTC, light and dark.
  The README rule: "Test fixtures are synthetic. Never commit real project data."
- **In Tokentrail:** `tokentrail demo` builds a synthetic `tracker.db` (fictional
  projects, features, PRs, anomalies and limits) under a temp
  `TRACKER_DB_PATH` and serves it on a separate port. `npm run capture`
  re-shoots README and site screenshots from it.
- **Why:** the public repo must never show real ledger figures, screenshots go
  stale with every redesign, and live demos shouldn't expose real spend or
  project names.
- **Concerns:** the generator has to exercise the edge states (anomalies,
  inferred attribution, budget over, subscription limits) or the screenshots
  lie. Keep it out of the npm `files` list if it grows large.

### 7. Trail health: one place for what's broken. Size **M**

- **In the sample:** the Health page and header badge, an issue log grouped by
  severity. Each entry gives the cause as recorded ("No cause recorded" when
  there isn't one), a remedy labelled by where it came from, and *resolved* only
  on later evidence. It has Copy report and Download CSV.
- **In Tokentrail:** collect what fails quietly today: GitHub enrichment (401,
  rate limit, token missing), Notion sync (missing columns, rate limits), the
  pricing-page refresh, models priced by fallback, stale enrichment (the
  frozen-counts bug), a daemon or menu-bar version mismatch, a hook not firing
  (#3), and transcript lines that didn't parse. Show them as a Settings section
  and a header badge, with the remedy command.
- **Why:** rule 6 already says these failures log and don't crash. This
  surfaces them, so "my numbers look stale" is self-serve.
- **Concerns:** it needs a small `pipeline_issues` table written by each stage.
  Keep the groups few; the sample's five-group taxonomy is more than we need.

### 8. Exports and Copy report. Size **S**

- **In the sample:** Download CSV with documented columns and Copy report
  (plain text with evidence lines), both built in the browser, plus a learnings
  export to Markdown or JSON.
- **In Tokentrail:** `--json` and `--csv` on `report`, `sessions`, `agents`,
  `context` and `limits` (none has one today). Download CSV on project and
  feature pages. **Copy as Markdown** on a feature or PR, a cost summary ready
  to paste into a PR description or status update.
- **Why:** it covers chargeback, expense reports and spreadsheets without
  Notion, and it gives the `tokentrail-spend` skill machine-readable output
  instead of scraping text.
- **Concerns:** CSV must carry an "estimated" column header. Pass session
  titles through redaction (see below).

### 9. Token-kind split and a heatmap. Size **S–M**

- **In the sample:** four counters (input, output, cache read, cache write)
  shown as equals, and a workspace × phase heatmap with a metric switch that
  shares filters and time range with the summary.
- **In Tokentrail:** the Overview gets a spend-by-token-kind split
  (`estimateCostParts` exists; the dashboard shows none of it). Add a
  **project × model** heatmap with a $/tokens switch: the model-mix lens from
  roadmap Bet 2, still CLI-only.
- **Why:** cache reads usually dominate, and showing that on the front page
  explains the bill better than any total.
- **Concerns:** none.

### 10. Initiatives: group features across repos. Size **M**

- **In the sample:** Initiatives are named groups of intents across workspaces
  and repos, with a link dialog, membership counts per workspace, and an
  initiative page.
- **In Tokentrail:** name an initiative (say "Checkout v2") and attach features
  from several repos. The initiative page sums cost, PRs and trend. Stored next
  to `featureOverrides`.
- **Why:** real work spans web, API and infra repos, and it's the unit people
  get asked about ("what did checkout cost?").
- **Concerns:** this overlaps with feature keys that already merge across repos
  when slugs match. Decide whether an initiative is a third level or just a saved
  filter. A saved filter is smaller and probably enough.

### 11. ⌘K jump, keyboard navigation and a tab badge. Size **S**

- **In the sample:** ⌘K search across intents, stages and decisions. In the
  issue log, ↑/↓ moves, Enter opens, Space ticks and Esc clears. The tab title
  carries the open count.
- **In Tokentrail:** ⌘K to jump to any project, feature, branch, PR or session.
  "(3) Tokentrail" in the tab title for open anomalies.
- **Why:** finding a feature is currently a two-page click path.
- **Concerns:** none.

### 12. Cost for AI-DLC users. Size **M**, niche

- **In the sample:** AI-DLC writes `aidlc/.aidlc-sessions/*.transcript`
  pointer files that name the live Claude Code transcript, and a usage ledger
  per intent. The Command Center shows token counts and explicitly no dollars.
- **In Tokentrail:** when a repo has `aidlc/`, attribute each session to its
  AI-DLC intent and stage, and add phase and stage as an attribution source and
  a breakdown. Tokentrail becomes the dollar layer the Command Center chose not
  to build.
- **Why:** it's a clean integration, and AWS is promoting AI-DLC.
- **Concerns:** small audience today, and it couples us to AI-DLC's file
  formats, which change often. Build it only if a user asks.

## Do regardless: found while comparing

**Host-header check on the dashboard. Size S.** The sample refuses any request
without its per-run token. Tokentrail protects only edits; reads are open and
nothing checks `Host`. A page on any site can DNS-rebind its hostname to
`127.0.0.1` and read `/api/today`, project names and session titles, because
the browser treats it as same-origin. The fix is an `onRequest` check that only
allows `127.0.0.1`, `localhost` and the configured tailnet address on our port.
It isn't a borrowed feature, but it's the one finding that shouldn't wait for a
pick.

Pair it with `redaction.ts` on Notion page bodies (session titles, commit
subjects) and on exports (#8).

## Not worth borrowing

- **Decisions, Reviews, Units, Artifacts, Learnings and Needs you**: AI-DLC
  workflow concepts with no source in Tokentrail's data.
- **Team-hosted Portfolio** (provider adapters, `users.json` tokens, committed
  evidence contract `aidlc-evidence/v1`): its idea of publishing derived,
  redacted, checksummed records to git is the right model if team chargeback
  happens (roadmap open question 3). Revisit then. It's **L** and premature now.
- **Linked-views launcher and installers**: Homebrew and `init` already cover
  this.

## Suggested first release

**#2 + #1 + the Host check**: make every number honest and traceable, and close
the read leak. Then **#3 + #4** as the next one, since both extend the v0.22
context work. #6 makes sense any time screenshots need refreshing.
