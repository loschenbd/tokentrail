<p align="center">
  <img src="docs/logo.png" alt="Tokentrail" width="180">
</p>

# Tokentrail

Tokentrail is a local-first CLI for tracing Claude Code token usage across
branches, features, and pull requests. It follows the trail from raw session
logs to feature-level cost rollups, then optionally syncs that ledger to Notion.

Tokentrail reads Claude Code's session logs and a few other files on your Mac
([the full list](#what-tokentrail-reads-and-contacts)) without changing them,
sends no telemetry, and can contact only the hosts below:
`tokentrail doctor --network` shows which are on now, and
`tokentrail network offline on` turns them all off.

<!-- network-table:start -->
| Host | What for, and what it sends | When | Default | Off switch |
|---|---|---|---|---|
| api.anthropic.com | Your Claude plan's 5-hour and weekly limits. Sends Claude Code's saved login token, read from the Keychain and never refreshed. | The daemon, every 3 minutes (every 15 while the statusline reports the limits) | On, when Claude Code is logged in on this Mac. When `tokentrail setup` installs the daemon, off until you say yes | `tokentrail network claude-limits off` |
| platform.claude.com | Anthropic's public pricing page, for new models and price changes. Sends nothing about you. | The daemon and `run-all`, at most once a day; `tokentrail pricing refresh` | On | `tokentrail network rates off` |
| api.github.com | Pull requests for the branches in your ledger: titles, states, merge dates. Sends repo and branch names, with your token. | The daemon, hourly; `enrich`, `prs --backfill`, `run-all` | Off until you set `GITHUB_TOKEN` | Unset `GITHUB_TOKEN` |
| api.notion.com | Writes each day's cost by feature to your Notion database. | `tokentrail sync`; `run-all` without `--skip-sync` | Off until you set `NOTION_TOKEN` and `NOTION_DATABASE_ID` | Unset `NOTION_TOKEN` |
| cursor.com | Cursor's account-wide spend this billing cycle. Sends the session token Cursor keeps in its local storage. | `tokentrail cursor`, `run-all` | Off; `tokentrail network cursor-cloud on` turns it on | `tokentrail network cursor-cloud off` |
| openrouter.ai | Names and groups features. Sends session titles, commit subjects and hashes, and feature names. | `rollup`, `cluster`, `infer-mainline`, `run-all`; the dashboard's infer-mainline button | Off until you add an OpenRouter key | Remove the key, or set `TOKENTRAIL_LLM_BACKEND=none` |
<!-- network-table:end -->

Site: <https://tokentrail.benjaminloschen.com>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/spend-dark.webp">
    <img src="docs/screenshots/spend-light.webp" alt="Spend: the last 30 days in a sentence with where the month is heading against its budget, the month as a calendar of each day's spend beside its running total, and what each merged PR cost." width="900">
  </picture>
</p>

<details>
<summary>More screenshots: a feature, a session's receipt, and Today on a phone</summary>
<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/feature-dark.webp">
    <img src="docs/screenshots/feature-light.webp" alt="A feature page: its estimated cost, the merged PR it shipped and what that PR cost, tabs for its sessions and commits, and its cost by day." width="900">
  </picture>
</p>
<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/receipt-dark.webp">
    <img src="docs/screenshots/receipt-light.webp" alt="A session's page: its title and first prompt, its cost, active time, turns, cache hits and rebuilds, then how the cost built up turn by turn, with an idle gap folded and the cache rebuild after it marked." width="900">
  </picture>
</p>
<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/today-phone-dark.webp">
    <img src="docs/screenshots/today-phone-light.webp" alt="Today on a phone: the day's spend and where it's heading, this week against last, the plan's weekly and 5-hour limits, the month against its budget, and the sessions running now." width="320">
  </picture>
</p>
</details>

Every screenshot shows the made-up ledger from [`tokentrail demo`](#try-it-on-made-up-data).
No real spend, projects or sessions.

## Quickstart

Prerequisites: Node.js 22+ and an existing
[Claude Code](https://code.claude.com/docs) install.
Tokentrail reads the session logs Claude Code writes to `~/.claude/projects/`
— if you've never run a Claude Code session, that directory will be empty
and the dashboard will show a "no trail yet" hint instead of charts.

### Install

**Via Homebrew (recommended):**

```bash
brew install loschenbd/tokentrail/tokentrail
tokentrail                         # what the last 7 days cost; reads only, changes nothing
```

Homebrew 6 and later ask two questions in a terminal. Each takes a single `y`:

1. **The trust change.** Tokentrail's formula lives in its own tap, outside
   Homebrew's, so Homebrew asks before it loads it: *Homebrew will trust and
   load this formula: loschenbd/tokentrail/tokentrail*. That trusts this one
   formula, not the whole tap, for your macOS account; Homebrew keeps the list
   in `~/.homebrew/trust.json` (or `$XDG_CONFIG_HOME/homebrew/trust.json`). To read the formula first, it's
   [Formula/tokentrail.rb](https://github.com/loschenbd/homebrew-tokentrail/blob/main/Formula/tokentrail.rb).
2. **The install plan.** Homebrew lists Tokentrail and what it needs, such
   as Node 24 and its libraries if you don't have them yet.

Without a terminal (a script, a CI job), Homebrew asks nothing; naming the
formula in full trusts it. Use the full name: `brew tap loschenbd/tokentrail`
followed by `brew install tokentrail` is refused, because the short name
trusts nothing. Homebrew then prints the `brew trust` command that fixes it.
Homebrew's prompts were checked on Homebrew 7.0.21 with a fresh account and
prefix. A weekly CI job runs the line above on a clean macOS runner.

**From source:**

```bash
git clone https://github.com/loschenbd/tokentrail
cd tokentrail
npm install
npm run build
node dist/src/index.js             # the first run, as above
```

Work on Tokentrail with Node 24, which the formula and the release gate use
(`.nvmrc` names it). Run `npm test` and `tokentrail footprint` on it too. The
better-sqlite3 that `npm install` builds loads only in the Node it was built
for, and the published footprint figures come from Node 24.

### The first run

`tokentrail` on its own, with nothing in the ledger yet, reads the last 7 days
of your Claude Code transcripts and shows what they cost. It only reads them:
the one thing it writes is its own ledger. On a Mac with about 2,500 transcript
files (8.6 GB), the figure took 14 seconds; reading the whole history took 33.
The rest of your history is read in the background, so the questions after it
answer straight away. Made-up figures, from `tokentrail demo --first-run`:

```
Last 7 days (Dec 5 – Dec 11): $411.90 estimated
17 sessions across 4 projects.

  Projects
    $358.44   87%  code/atlas
     $40.43   10%  code/lanterns
      $7.77    2%  Scratch folders

  Worth knowing: 23% ($93.18) was spent by subagents your sessions started.

Reading the other 26 transcript files in the background. The figures above won't change.
```

The line under "Worth knowing" is the first of these that applies: context
rewritten after pauses of 5 to 60 minutes (from 5% of the spend), work on
main or master (from 25%), subagents (from 20%), then cache reads.

Then it offers each change it can make to your Mac, one at a time, each with
what it writes, why, and the command that undoes it. Enter skips a step and
`q` stops:

```
Step 1 of 6 · Background daemon
  Why     Keeps the ledger current: reads new transcript lines every minute and serves the dashboard, menu-bar app and statusline on 127.0.0.1. Starts at login.
  Writes  ~/Library/LaunchAgents/com.tokentrail.daemon.plist (a launchd agent)
          ~/Library/Logs/tokentrail-daemon.log (its log)
          ~/Library/Application Support/Tokentrail/settings.json: plan limits off (network.claudeLimits = false) until you turn them on
  Runs    launchctl load ~/Library/LaunchAgents/com.tokentrail.daemon.plist
  Undo    tokentrail setup daemon --undo: stops it and deletes the plist. The ledger stays.
Install the daemon? [y/N, q to stop]
```

| Step | What it changes | Undo |
|---|---|---|
| `daemon` | A LaunchAgent that keeps the ledger current and serves the dashboard on 127.0.0.1 | `tokentrail setup daemon --undo` |
| `app` | The menu-bar app in `~/Applications`, with its own LaunchAgent. Needs the build Homebrew makes when the Xcode Command Line Tools are present | `tokentrail setup app --undo` (moves it to the Trash) |
| `limits` | Turns on plan limits: the daemon reads the `Claude Code-credentials` Keychain item and sends it to api.anthropic.com. macOS may ask once | `tokentrail setup limits --undo` |
| `statusline` | The `statusLine` key in `~/.claude/settings.json`, after a backup. A statusline you already have keeps running, above Tokentrail's | `tokentrail setup statusline --undo` |
| `skills` | Links to the `tokentrail-spend` skill and the `/today`, `/rollup` and `/anomalies` commands in `~/.claude` | `tokentrail setup skills --undo` |
| `hook` | A Stop hook in this repo's `.claude/settings.json`, after a backup | `tokentrail setup hook --undo` |

Undo puts a settings file back byte for byte when nothing else in it changed
since, and otherwise changes only the key set-up wrote. Backups go to
`~/Library/Application Support/Tokentrail/backups/`.

Plan limits stay off until you say yes: installing the daemon from set-up
switches them off before it starts, so the daemon never reads the Keychain
unasked.

`tokentrail setup` shows the steps again later (in a script, it lists them
without asking), and `tokentrail setup <step>` shows one step and changes
nothing without `--apply`. `tokentrail welcome` repeats the first run.
`tokentrail init` does every step at once, with plan limits on.

### Uninstall

`tokentrail uninstall` lists everything Tokentrail set up on this Mac, says
what happens to each, and asks before it changes anything:

- **Stops and deletes** the daemon and the menu-bar app: both are stopped,
  their LaunchAgents deleted, and the app moved to the Trash.
- **Takes out of your settings** the statusline (your previous one comes
  back), the skill and command links in `~/.claude`, and the session-end hook
  in each repo it was added to. A settings file goes back byte for byte when
  nothing else in it changed since.
- **Moves to the Trash** Tokentrail's own data: the ledger, settings,
  backups, logs, `~/.config/tokentrail` and the menu-bar app's preferences.
  The copies made before each upgrade go with the ledger, even when
  `TRACKER_DB_PATH` keeps it somewhere else. If their `backups/` folder holds
  anything else, only Tokentrail's copies leave it. Nothing is deleted, so
  you can put it back until you empty the Trash.

It finds the repos from the record `init`, `install-hook` and set-up keep,
from the session-end hook's log, and from the repo you run it in.
`--dry-run` lists it all and changes nothing; `--keep-data` keeps the
ledger, settings and logs. A ledger inside a git checkout is never moved,
and Claude Code's transcripts stay: Tokentrail only ever read them. If a step
fails, the rest still runs, your data stays where it is, and running it
again finishes the job.

Last, remove the command itself: `brew uninstall tokentrail`, then
`brew untap loschenbd/tokentrail`.

### Try it on made-up data

```bash
tokentrail demo
```

`tokentrail demo --first-run` shows the first run on made-up transcripts
instead, in the terminal: `recent` (the default), `quiet` (nothing in the last
7 days, so it reads everything and shows the latest active week) or `empty`
(no transcripts yet). Its set-up steps describe a pretend home folder and are
never applied.

`tokentrail demo` builds a made-up ledger in a temp folder and opens it in the dashboard
on its own port: your dashboard port plus 1000, so 5920 for most people. It
covers what the dashboard has to draw honestly:

- a merged PR, an open one, and a branch with no PR
- the repo's main line, and a session labelled by hand
- a benchmark that runs away, which the anomaly rules catch
- subagents and a Workflow run
- Copilot calls, and a budget running over pace
- a weekly limit on course to run out before it resets
- a repo with no GitHub remote, scratch folders, and a hidden project
- a session Claude Code never titled
- today's session, not yet scanned for commits
- calls whose transcripts are gone

Ctrl-C stops it and deletes the folder.

It never opens your own ledger, reads your transcripts, or calls GitHub or
Anthropic. The database, config, settings and Claude Code folder all point
into the demo folder, and the per-request refresh is off. `--dir <path>`
builds in a folder you keep (empty, or an earlier demo's). `--no-serve` only
builds. `--port` picks the port.

`npm run capture` re-shoots this README's screenshots from a fresh demo in
headless Chrome, at 1440 px and on a 390 px phone, light and dark, in UTC.
`npm run capture -- --site` does the marketing site's set. It needs Chrome or
Chromium; set `CHROME_PATH` to pick one. Today's trail ends at the moment of
the shot, so late in the day add `--tz <zone>` with a zone where it's
mid-afternoon.

Prefer a browser to the terminal? `tokentrail dashboard` serves the
dashboard in the foreground until you stop it, and changes nothing either:

```bash
tokentrail dashboard
# first run opens http://127.0.0.1:4920/welcome (later runs open Today);
# other macOS users on the same Mac get their own port — see `tokentrail dashboard-url`
```

Its first page is a checklist with buttons for the menu-bar app, the daemon
and the Claude Code skills, and the per-repo hook command to run.

`init` walks the full setup in one shot on macOS: writes a
`com.tokentrail.daemon` launchd plist so the dashboard auto-starts at
login, symlinks the Claude Code skill and `/today` + `/rollup` +
`/anomalies` slash commands into `~/.claude/`, adds Tokentrail's Stop
hook to this repo's `.claude/settings.json`, and installs the native
`Tokentrail.app` menu-bar app into `~/Applications/` — a real copied
bundle (so it survives brew upgrades, where a Cellar symlink would
dangle) plus a LaunchAgent that keeps it running across logins.
Re-runnable; pass `--dry-run` to preview or `--force` to replace
existing entries. Skip individual steps with `--skip-daemon`,
`--skip-hook`, or `--skip-app` (`--skip-swiftbar` is kept as a
back-compat alias for `--skip-app`).

Once `init` finishes, the menu bar widget shows today's running total
within a minute and the dashboard is live at `http://127.0.0.1:4920`.

Want Notion sync or richer PR data? `cp .env.example .env`, add
`GITHUB_TOKEN` and/or `NOTION_TOKEN` + `NOTION_DATABASE_ID`, then run
`tokentrail enrich` and `tokentrail sync` (see **Notion sync** below).
On a Homebrew install the dashboard daemon reads its `.env` from
`~/Library/Application Support/Tokentrail/`, one per Mac account.

**Upgrading from 0.19.0 or earlier:** run `tokentrail init` once in each Mac
account that uses Tokentrail. Older versions pointed the daemon at a Homebrew
folder that `brew upgrade` deletes, so the daemon stopped starting and the
menu bar showed "dashboard not running". `init` rewrites that setting.

## What Tokentrail does

- Reads Claude Code's local JSONL session logs.
- Attributes each session to a Git branch and, where available, a GitHub PR.
- Aggregates daily cost per feature.
- Renders a clean local report from the terminal.
- Optionally syncs daily rollups to a Notion database.

## What Tokentrail reads and contacts

### What it reads

It reads these and never changes them.

| What | Where | Why |
|---|---|---|
| Claude Code's session logs | `~/.claude/projects/**/*.jsonl` (`$CLAUDE_CONFIG_DIR/projects`) | Every cost figure. Of the tool calls in them it keeps only whether each failed and a hash of a failed one, for [retry loops](#anomalies), never their input or output. Of your own messages it keeps the first 1,000 characters of each prompt you type, and the title Claude Code gave the session, for the [session page](#receipts) ([what it writes](#what-it-writes)). |
| The session-end hook's log | `~/.claude-cost-tracker/session-hooks.jsonl` (`$TRACKER_LOG_DIR`) | The branch and remote each session ended on. The hook `tokentrail init` installs writes it. |
| Your git repos | The repos your sessions ran in | Commits, branches and the `origin` remote, through local `git log`, `rev-parse`, `merge-base`, `cat-file`, `remote get-url` and `config user.email`. It never fetches, pulls or pushes. |
| Cursor's AI-line tracking | `~/.cursor/ai-tracking/ai-code-tracking.db` | AI-written lines per branch (`tokentrail cursor`). |
| Cursor's local storage | `~/Library/Application Support/Cursor/User/globalStorage/state.vscdb` | Only with `cursor-cloud` on: the session token it sends to cursor.com. |
| GitHub Copilot CLI's store | `~/.copilot/session-store.db` (`$COPILOT_HOME`) | `tokentrail copilot`. |
| Codex's session files | `~/.codex/sessions` and `~/.codex/archived_sessions` (`$CODEX_HOME`) | Token counts, models, folders and branches (`tokentrail codex`, and the daemon every 10 minutes). It keeps nothing of the conversation, and never opens `auth.json`. |
| The Keychain item `Claude Code-credentials` | Your login keychain | Only with `claude-limits` on: the login token it sends to api.anthropic.com. It never refreshes or stores it. |
| What Claude Code passes the statusline | Standard input | The 5-hour and weekly percentages, which go to the daemon on this Mac. |
| Its own files | `.env`, `~/.config/tokentrail/config.json`, `settings.json` | Your settings and tokens. |

### What it writes

- Its ledger, `tracker.db`, and `settings.json`, in `~/Library/Application Support/Tokentrail/`
  (`$TRACKER_DB_PATH` and `$TOKENTRAIL_SETTINGS_DIR` move them). Beside them, the
  daemon keeps `status.json`, its [trail health](#trail-health), current.
- **Your prompts, in the ledger.** For the [session page](#receipts), the
  ledger keeps the first 1,000 characters of each prompt you type in a
  session's main thread (table `session_turns`), and the title Claude Code
  gave each session (`sessions.ai_title`). Subagent briefs, tool results and
  slash-command output are left out. This text stays on your Mac: only the
  dashboard's session page shows it, and no export, sync, MCP tool or LLM
  call reads it. It stays after Claude Code deletes the transcript.
- The first run writes nothing else. Each set-up step writes only once you
  say yes, and `tokentrail setup` lists the exact paths: a LaunchAgent for
  the daemon, the menu-bar app in `~/Applications` with its own LaunchAgent,
  the `statusLine` key in `~/.claude/settings.json`, links in
  `~/.claude/skills` and `~/.claude/commands`, and a Stop hook in the
  `.claude/settings.json` of the repo you run it from. Before changing a
  settings file it saves a copy in `backups/`, and it keeps what an undo needs
  in `setup-state.json`, both beside `settings.json`.
- `tokentrail init` does every step at once. It, set-up and
  `tokentrail install-hook` note each repo they add the hook to in
  `setup-state.json`, so [`tokentrail uninstall`](#uninstall) can find it.

### What it contacts

Only the hosts in [the table at the top](#tokentrail). Each call checks its
switch first, and the switches live in `settings.json`, so a change applies
to the next call without a restart.

```bash
tokentrail doctor --network         # Every host, and whether it's on now here and in the daemon.
tokentrail network cursor-cloud on  # Switches: offline, claude-limits, rates, cursor-cloud.
tokentrail network offline on       # Nothing leaves your Mac, the daemon included.
tokentrail --offline run-all        # One command (and what it starts) offline. Same as TOKENTRAIL_OFFLINE=1.
```

GitHub, Notion and OpenRouter have no switch: each is on only while its
token or key is set.

While Tokentrail is offline, it also refuses any connection that isn't to
your Mac, in case a check is ever missed, and logs
`[offline] Refused a connection to …` when it does. The dashboard, menu-bar
app, statusline and MCP server keep working, since they only talk to the
daemon on 127.0.0.1. So does Ollama, when it runs on your Mac.

Links in the dashboard, such as a commit on GitHub, open in your browser only
when you click them. `tokentrail doctor` asks Homebrew whether it trusts the
formula, which Homebrew answers from a local file.

## How the trail is mapped

1. **Ingest.** Walk `~/.claude/projects/`, subagent transcripts included, and
   load assistant usage events, priced at the rate in effect when each ran
   (see [How costs are estimated](#how-costs-are-estimated)).
2. **Attribute.** Resolve each `(repo, branch)` pair to a stable feature key.
3. **Enrich.** Pull PR metadata from GitHub when available.
4. **Roll up.** Group usage into daily per-feature totals.
5. **Report.** Print the trail. Optionally sync to Notion.

## How attribution works

For each session, Tokentrail walks this priority chain and stops at the
first match:

1. **Manual override** — exact `(repo, branch)` match from your
   `.tokentrail.json` (see **Customizing attribution** below).
2. **PR label** — the first non-generic label on a PR for the branch.
3. **PR title** — the PR's own title.
4. **Branch prefix** — built-in patterns plus any extras you've configured:
   - `feature/<x>` or `feat/<x>` → `<x>`
   - `fix/<x>`, `bugfix/<x>`, `hotfix/<x>` → `fix-<x>` ("Fix: …")
   - `chore/<x>` → `chore-<x>` ("Chore: …")
   - `spike/<x>` or `research/<x>` → `research-<x>` ("Research: …")
   - `deps/…` or `dependabot/…` → `deps-update` ("Dependency updates")
5. **Mainline branch** — `main`, `master`, `develop`, `staging` (plus any
   `extraMainlineBranches`). Scoped by repo so two repos' main branches
   don't collapse into one bucket.
6. **Branch slug** — fallback for anything else: the branch name,
   slugified.

To test how a given branch would be attributed without spinning up a
session, use the debug command:

```bash
tokentrail attribute --repo octo/foo --branch feature/cool-thing
# feature_key:  cool-thing
# feature_name: Cool thing
# source:       branch-prefix
# config:       (defaults — no .tokentrail.json found)
```

`--pr-title <title>` and `--pr-labels <a,b,c>` simulate enrichment signals.

### Customizing attribution

Create a `.tokentrail.json` in the repo root (or `~/.config/tokentrail/
config.json` for system-wide), or point `TOKENTRAIL_CONFIG` at any path.
All four extension knobs are optional and APPEND to the built-ins — you
can't disable defaults.

```jsonc
{
  "extraMainlineBranches": ["trunk", "production"],
  "extraBranchPatterns": [
    { "pattern": "^release/(.+)$", "keyPrefix": "release-", "namePrefix": "Release: " },
    { "pattern": "^epic/(.+)$",    "keyPrefix": "epic-",    "namePrefix": "Epic: " }
  ],
  "extraProjectsParentDirs": ["Code", "dev", "src"],
  "featureOverrides": {
    "owner/repo:feat/cryptic-branch": {
      "featureKey": "human-readable-key",
      "featureName": "Human-readable feature name"
    }
  }
}
```

See `.tokentrail.json.example` for a copy-pasteable template. The file is
gitignored by default — `featureOverrides` is where private project names
land, so you don't want it committed.

## How commits and PRs are linked

`tokentrail commits --backfill` (run hourly by the daemon) reads each repo's
git history once and credits each commit to the sessions that made it:

- **Repo.** A repo is identified by git's common directory, so the main
  checkout and every worktree of it, including worktrees since removed, are
  one repo. A session counts as working in a repo from its project folder and
  from the working directory recorded on each transcript line, so the
  worktrees its subagents and Workflows used are covered.
- **Claude-Session trailer.** A commit whose message carries a
  `Claude-Session: https://claude.ai/code/session_…` trailer goes to the
  local session with that claude.ai id (read from its transcript). The
  trailer wins over the activity rule below.
- **Activity.** Otherwise a commit goes to the sessions working in that repo
  when it was made: one with priced activity in the 20 minutes before the
  commit and in the 5 minutes after it. When several qualify, the ones seen
  on the commit's branch win.
- **Authors.** Only commits authored with an identity this machine has
  committed with: git config, the repo's reflogs, and authors of commits
  already linked. `--author <email>` uses that one identity instead;
  `--author ''` turns the filter off.
- **Left out.** `git stash` entries, and rewritten copies of a commit
  (amends, rebases) once the new one is reachable.

A session is scanned again when it has new activity, so long sessions keep
picking up commits. `--force` rescans every session.

`tokentrail prs --backfill` then looks up GitHub PRs for each session's
branches. A PR merged before the session began is not linked, and a link
whose branch the session no longer holds is removed.

### Per-PR receipts

Each session's spend is sliced at its commits and merges. Spend up to a
commit goes to the merged PR that commit belongs to: its squash commit, the
raw commit a squash collapsed, or a commit on the PR's branch. Spend up to a
PR's merge goes to that PR. Spend before a commit in no merged PR counts as
other commits. Spend after a session's last commit or merge is counted on
its own: exploration, review, or work not committed yet. Every event lands
in one bucket, so the buckets add up to the session's total. All figures are
estimated.

Every per-PR figure says how it was made:

- **Method:** session-joined. A PR gets the spend of the sessions that made
  its commits, cut as above. It isn't a time window or a share of the day.
- **Price basis:** Claude Code calls are priced at API list prices on the
  day of use. Copilot turns carry Copilot's own recorded cost. Both are
  estimates, not bills.
- **Coverage:** the share of the page's spend that the counted PRs hold.
  The rest went to newer or reverted PRs, other commits, or came after a
  session's last commit.

A cost per PR is the median over PRs merged at least 14 days ago (by date)
with no revert seen. Set `prSurvivalDays` in the config to change the
window. A PR merged more recently shows as *new*. A PR that a later commit
reverted shows as *reverted*, and a PR that is itself a revert shows as
*revert*. None of these is counted. Reverts are found in the commits
Tokentrail has linked to any session: git's `Revert "…"` subject, "This
reverts commit …", or GitHub's "Reverts owner/repo#N". A revert made outside
every session isn't seen. This is a unit cost, not a productivity score:
smaller PRs lower it without anyone getting more done.

- `tokentrail prs <session-id-prefix>` prints the session's receipt, marking
  each PR new, reverted, or a revert where it applies. `--json` adds it as
  `receipt`, with `method`, `priceBasis`, `afterLastCommitUsd`, each PR's
  `outcome`, and `costPerPr`. `--csv` adds `receipt_usd` and `outcome`
  columns.
- The feature page shows the median among its figures as **Per PR**, and
  under **What shipped** a line for what it counts, its method, price basis,
  and coverage. Each PR's figure is in **What shipped**, with the
  other-commits and after-the-last-commit parts below. A PR's figure covers
  the sessions on that page only.
- Spend prices each PR merged in its window under **What each PR cost**, and
  gives the window's cost per PR under its headline.
- MCP's `feature_detail` returns `shipped.costPerPr` as an object with the
  same labels.
- Click a PR's figure in the dashboard for the calls behind it (see
  [Receipts](#receipts)).

## Commands

```
tokentrail             # The first time: what the last 7 days cost (read-only), then each set-up step.
tokentrail welcome     # That first run again.
tokentrail setup       # Each change to this Mac, one at a time: what it writes, why, and the undo.
tokentrail init        # Every set-up step at once: daemon, Claude skills, hook, menu-bar app.
tokentrail uninstall   # Undo everything set up on this Mac; its data goes to the Trash (--dry-run, --keep-data).
tokentrail doctor      # Check the install (will `brew upgrade` update Tokentrail?), trail health, and that the menu-bar app runs.
                       # --network lists every host Tokentrail can contact, and which are on.
tokentrail smoke       # Check this install end to end on made-up data in a temporary folder.
tokentrail footprint   # Measure the daemon's CPU and memory on made-up data against its budget (--app: the menu-bar app's too).
tokentrail network     # Turn a network switch on or off: offline, claude-limits, rates, cursor-cloud.
tokentrail ingest      # Load new usage events into the local ledger.
tokentrail cursor      # Track Cursor AI usage (local lines, plus cloud account spend when it's on).
tokentrail copilot     # Ingest GitHub Copilot CLI usage into the ledger.
tokentrail codex       # Ingest OpenAI Codex usage into the ledger.
tokentrail enrich      # Pull PR metadata for branches we've seen.
tokentrail rollup      # Aggregate events into daily feature rollups (the dates changed since the last; --full for every date).
tokentrail report      # Follow token usage across recent work.
tokentrail sessions    # List sessions by cost to scan for attribution.
tokentrail agents      # What subagents and Workflow runs cost beside the main thread.
tokentrail context     # What carrying context costs: cache reads, rebuilds, cost by size.
tokentrail limits      # Claude subscription windows, the weekly forecast, use by project.
tokentrail statusline  # A one-line Claude Code statusline (--print-config sets it up).
tokentrail plan        # Is your Claude plan the right size? Value against price, weekly headroom.
tokentrail pricing     # Show the Claude rates costs are estimated with (refresh, set, unset).
tokentrail commits     # Capture or show git commits authored per session.
tokentrail prs         # Capture GitHub PRs per session, or show one session's PRs and receipt.
tokentrail label       # Set, clear, or list per-session feature overrides.
tokentrail anomaly     # List, dismiss, snooze, or restore anomalies, or mute a kind (dismiss and restore also inline on the dashboard).
tokentrail attribute   # Show how attribution would bucket a given (repo, branch).
tokentrail sync        # Sync the latest ledger entries to Notion.
tokentrail export      # Write the ledger as a FinOps FOCUS CSV (--focus).
tokentrail mcp         # Serve read-only spend tools to an MCP client over stdio.
tokentrail demo        # Serve a made-up ledger on its own port, to try it out or take screenshots.
                       # --first-run shows the first run on made-up transcripts.
tokentrail run-all     # Walk the full trail end-to-end.
```

`tokentrail --help` lists every command in four groups: Look, Set up, Sync &
export, and Maintain. See `tokentrail <command> --help` for flags. `--offline`,
before or after any command, runs it without contacting anything outside your
Mac. `report` and `budget` print costs with thousands separators, and every
money table in `report` ends with "Estimated at list prices."

### Structured output (`--json`, `--csv`)

The reporting commands take `--json` or `--csv` for scripts, spreadsheets
and agents: `report` (and `trail`), `sessions`, `agents`, `context`,
`limits`, `budget`, `anomaly list`, and the session views of `commits`
and `prs`. Each one reads the same data as its text output.

- **JSON** is one document with a versioned envelope. The fields after the
  envelope are the command's own:
  ```json
  {
    "schema": "tokentrail.report.v1",
    "estimated": true,
    "note": "Costs are estimated from Tokentrail's rate card (API-equivalent list prices), not billed amounts.",
    "generatedAt": "2026-12-09T15:04:05.000Z",
    "hiddenProjectPatterns": 1,
    "mode": "features",
    "features": [ … ]
  }
  ```
  The version in `schema` goes up only when a field is renamed or removed.
- **CSV** opens with a `# …` comment line that says the costs are
  estimated, then a header row. Skip the first line when you import it.

Every output leaves out the projects listed in `hiddenProjects` in
`settings.json`, as the dashboard does. JSON's `hiddenProjectPatterns` says
how many patterns applied, and text output ends with a line saying hidden
projects were left out. `limits` folds them into one "(hidden projects)" row.
`budget` tracks total spend, so it never hides anything. The `commits` and
`prs` session views show the session you asked for.

### FOCUS export

```bash
tokentrail export --focus --days 30 > tokentrail-focus.csv
```

Writes a [FinOps FOCUS](https://focus.finops.org/) 1.5 CSV for FinOps
tools: one row per local day × service × model × feature. Claude Code is
one service, whether a row came from transcripts or the session-end hook.
GitHub Copilot is another.

- **Costs.** `BilledCost`, `EffectiveCost`, `ListCost` and
  `ContractedCost` all hold the same estimate: the API-equivalent list
  price, not an invoice. `ChargeDescription` says so on every row. So do
  `x_Estimated` and the leading `# …` line (`--no-comment` drops that
  line for importers that can't skip it).
- **Fixed columns.** `ChargeCategory` is `Usage`. `ServiceCategory` is
  `AI and Machine Learning`. `ResourceId` and `ResourceName` are the
  model.
- **Tokens.** `ConsumedQuantity` is the row's total tokens, with
  `ConsumedUnit` set to `Tokens`.
- **Tags** is a JSON object holding the feature key and name, the project,
  and the branch and repo when there is one.
- **Time.** Charge periods are local days, written as UTC instants. The
  billing period is the calendar month.
- **Extra columns.** Per-kind token counts (input, output, cache read,
  cache write), events and sessions are in `x_`-prefixed columns.
- **Hidden projects** are left out.

## Notion sync

Set up:

1. Create a Notion integration at <https://www.notion.so/profile/integrations>
   and copy the internal integration token.
2. Create a Notion database with the properties listed below.
3. Share the database with your integration (Share → Connections → add your
   integration).
4. Copy the database id from its URL — `notion.so/<workspace>/<database-id>?v=…`.
5. Add to `.env`:
   ```
   NOTION_TOKEN=secret_…
   NOTION_DATABASE_ID=…
   ```
6. Run `tokentrail sync`.

Required properties (names are exact):

| Property Name         | Type      | Notes                              |
|-----------------------|-----------|------------------------------------|
| Name                  | Title     | `{feature_key} · {date}`           |
| Date                  | Date      | Rollup date                        |
| Feature Key           | Rich Text | Stable slug                        |
| Feature Name          | Rich Text | Human-readable name                |
| Repo                  | Multi-Select | One tag per `owner/repo`. Multi-select because a single rollup can span more than one repo. |
| Branches              | Rich Text | Comma-separated list               |
| Total Cost USD        | Number    | Estimated spend                    |
| Total Input Tokens    | Number    |                                    |
| Total Output Tokens   | Number    |                                    |
| Sessions              | Number    |                                    |
| Synced At             | Date      | Timestamp                          |
| Commits               | Rich Text | Top 5 commit subjects from sessions in this rollup |

By default `sync` only re-pushes rollups whose `updated_at` is newer than
their last successful Notion sync. Use `--force` to re-push everything,
or `--days N` to restrict to a recent window.

### Page bodies

On page **create**, Tokentrail writes a structured body to each Notion
rollup page with three sections:

- **Sessions** — title and cost of each session in the rollup.
- **Pull Requests** — PR title/state with a link to GitHub.
- **Commits** — commit subject with a link to the SHA on GitHub.

Page **updates** leave the body alone by default (rewriting on every
sync would burn through Notion's rate limit). When you want to refresh
existing bodies — e.g. after `tokentrail commits --backfill` or
`tokentrail prs --backfill` — pass `--rebuild-bodies`:

```
tokentrail sync --force --rebuild-bodies
```

This lists, deletes, and re-appends every page's body content. Slow,
but only needed occasionally.

## How costs are estimated

Each Claude Code response is priced from the `usage` block in its
transcript, at Anthropic's published API rates:

- **Input, output, cache reads and cache writes**, with 5-minute and 1-hour
  cache writes priced separately (1.25x and 2x input). Cache-read rates are
  per model: 0.05x input on Opus 5.5 and Sonnet 5.5, 0.025x on Fable 5.1
  and 5.2, 0.1x elsewhere.
- **Modifiers** recorded in the transcript: fast mode, US-only inference
  (1.1x), web searches ($10 per 1,000), Haiku 5.5's long-context rates,
  refusals that Anthropic doesn't bill, and refusal fallbacks (each attempt
  at the rate of the model that ran it).
- **Subagents** spawned by a session count toward that session, and each
  call records which subagent (and which Workflow run) made it.
  `tokentrail agents` splits spend between main threads, subagents and
  Workflows, by agent type, with the median and p99 cost per run and the
  costliest runs by what they were asked to do. A subagent started by a
  forked skill is named after the skill, such as `/code-review (forked
  skill)`. A run that costs several times your typical big run of its kind
  is flagged as a `runaway_agent` anomaly, priced as its cost above that run
  (see [Anomalies](#anomalies)).
- **Context.** Every call re-sends the whole conversation. On a cache hit
  that's billed as cache reads, and when the cache has expired or been
  invalidated the whole context is written again at the cache-write rate.
  `tokentrail context` shows:
  - spend by kind of token
  - spend by context size per call
  - what context past 200k tokens cost in cache reads
  - **cache rebuilds**: calls that re-wrote most of a 100k+ context. Each
    is grouped by what came before it: an idle gap that outlived the 5-minute
    or 1-hour cache, a compaction or trim, or neither (a model, setting or
    instruction change). Past a floor, the last 7 days' rebuilds become a
    `cache_rebuild` anomaly priced against a warm cache (see
    [Anomalies](#anomalies)).
  - the sessions where context cost the most

Rates change, so they're dated. Tokentrail ships a rate card
(`config/pricing.ts`) and the dashboard daemon compares it with
[Anthropic's pricing page](https://platform.claude.com/docs/en/about-claude/pricing)
once a day:

- A **new model** is added for all of its events. Until then it's priced as
  the newest model in its family, and `tokentrail ingest` says so.
- A **price change** applies from the day it's found. Earlier events keep
  the rate they ran at.

Whenever the rates change, stored events are repriced and rollups rebuilt.

```
tokentrail pricing                       # Rates in effect today and their source.
tokentrail pricing refresh [--force]     # Check the pricing page now.
tokentrail pricing set claude-opus-6 --input 6 --output 30 --from 2027-02-01
tokentrail pricing unset claude-opus-6   # Drop hand-set rates.
```

A rate set by hand wins over the bundled and fetched ones from its `--from`
date (default today; `always` for every event). To stop the daily check, set
`"pricing": { "autoRefresh": false }` in `settings.json` (in
`~/Library/Application Support/Tokentrail/` on macOS). The check is one
anonymous GET of the public docs page.

Claude Code deletes transcripts after 30 days by default, so events
ingested before 1-hour cache writes were tracked keep the 5-minute rate,
which slightly undercounts them.

## Claude Code integrations

Two one-shot installers wire Tokentrail into any Claude Code session.
There is also an MCP server, [`tokentrail mcp`](#mcp-server-tokentrail-mcp),
for any MCP client.

### `tokentrail install-skills`

Symlinks a skill and three slash commands into `~/.claude/`:

- **`tokentrail-spend` skill** — auto-loads when you ask any Claude Code
  session about spend, costs, anomalies, or token attribution. Tells the
  model to use the Tokentrail MCP tools when they're connected, the CLI's
  `--json` output otherwise, and the dashboard API or ad-hoc SQL only as a
  last resort. Example
  triggers: *"how much did I spend on my-app this week?"*, *"what
  feature is burning the most?"*, *"which sessions had a spike?"*

- **`/today`** — pretty-prints today's spend from the dashboard API.
  Sample output:
  ```
  $84.20 (estimated)
  my-app  $46.10  (55%)
    my-app (main)  $28.40
    Checkout redesign  $17.70
  api-server  $24.80  (29%)
  docs-site  $13.30  (16%)
  3 open anomalies
  ```

- **`/rollup`** — runs `tokentrail run-all --skip-sync --skip-enrich` to
  catch up to the latest Claude Code sessions, then re-renders the same
  summary as `/today`.

- **`/anomalies`** — lists active anomalies grouped by kind
  (`spike_day` / `burning_feature` / `hot_session`), with a one-line
  total and the dismiss command at the bottom.

Pass `--dry-run` to preview, `--force` to replace existing files. The
skill and slash commands work in any Claude Code session — they query
the dashboard at `tokentrail dashboard-url`, so the dashboard server must be
running for them to return data.

On a Homebrew install the links go through `$(brew --prefix)/opt/tokentrail`,
which every `brew upgrade` points at the new version. Links made by 0.23 and
earlier point into the versioned Cellar folder, which the upgrade deletes. The
daemon relinks those when it starts and leaves every other link and file alone.

### `tokentrail install-hook [--repo PATH]`

Patches a repo's `.claude/settings.json` to fire Tokentrail's session-end
hook, with the absolute path to `src/hooks/session-end.sh` auto-detected.
Omit `--repo` to patch the current directory. Idempotent — re-runs detect
an existing Tokentrail hook and update its path in place if the repo
moved (no duplicate stacking). It notes the repo in `setup-state.json`,
with a copy of the file from before, so `tokentrail uninstall` can put it
back.

### What the session-end hook does

A small `Stop` hook fires at the end of every Claude Code session and writes
a JSONL snapshot of `session_id`, `branch`, `commit_sha`, and `remote` to
`~/.claude-cost-tracker/session-hooks.jsonl` (override with `TRACKER_LOG_DIR`).
On the next `tokentrail ingest` run, snapshots backfill the branch on any
usage event whose ingest-time HEAD was missing or sitting on a mainline
branch — giving you accurate attribution even for sessions where you've
since switched branches.

The hook is read-only with respect to your repo: it only reads `git rev-parse`
output and appends to its own log file.

### Manual install (alternative)

If you'd rather wire the hook by hand, copy `examples/claude-settings.example
.json` to the target repo's `.claude/settings.json` and replace
`/ABSOLUTE/PATH/TO/tokentrail/src/hooks/session-end.sh` with the actual path
on your machine.

### `tokentrail statusline`

A Claude Code statusline drawn from the daemon's ledger (figures made up):

```
Trail maps · session ~$3.20 (agents ~$1.10) · today ~$42.10 · 5h 24% · wk 41% · pace 57% · cache 22m (rebuild ~$0.85)
```

From left: the feature this session's latest work counts toward; the
session's cost, including its subagents and Workflow runs (Claude Code's own
figure until the session is ingested); today's spend, as on the menu bar;
the 5-hour and weekly limits, with where an even pace through the week would
be now (the steady-pace tick on Limits); the prompt cache's time left, as a
clock in its last five minutes (`cache 3:12`, as Running now counts it), and
what letting it lapse would cost (the cached tokens at the write price, less
the read price). The top
limit alert, when there is one, leads the line. `~$` marks every figure as
an estimate. Narrow terminals get shorter forms first (the pace goes, then
the 5-hour window, leaving the week), then lose the feature, the cache,
today and the session, in that order.

[Trail health](#trail-health) joins the line only where it bears on these
figures: `capture stalled` leads it when the daemon has stopped reading
transcripts, and `priced as Claude Opus 5.5` (say) follows the session's cost
when this session's model has no rate of its own. It's read from
`status.json`, so it costs no extra request.

`tokentrail statusline --print-config` prints the `statusLine` block for
`~/.claude/settings.json`, and `tokentrail setup statusline --apply` adds it
for you after a backup (`--undo` puts back what was there). An existing
statusline is kept with `--chain '<your command>'`: it runs on the same input,
its output stays on top, and this line goes under it.

**A limit feed that doesn't call Anthropic.** Claude Code passes its
statusline the 5-hour and weekly windows (Pro, Max and Ultra, after a
session's first response). The command hands them to the daemon, which
stores them as limit readings and, while they keep arriving, asks Anthropic's
usage endpoint every 15 minutes instead of every 3. The endpoint still
supplies the model caps, usage credits and product shares. An idle session
keeps repeating its last numbers, so a reading lower than the one held for
the same window is ignored.

**Cheap to run.** The command opens no database and never ingests. It makes
one loopback request with an 800 ms limit, sends the token only after the
port answers as your own daemon, and prints `—` when it has nothing to say.
The daemon refreshes the ledger at most every 30 seconds however often the
statusline runs, so start it first (the menu-bar app does). The command
ignores the open project's `.env`. Claude Code redraws the line after each
response and when the cache expires. For a countdown that ticks between
responses, add `"refreshInterval": 30`.

### MCP server (`tokentrail mcp`)

`tokentrail mcp` runs a [Model Context Protocol](https://modelcontextprotocol.io)
server over stdio. It reads the local ledger directly through the same
code as the CLI. It doesn't need the dashboard, and it makes no network
calls. Its figures are as fresh as the last ingest, which the daemon
keeps current.

To add it to Claude Code for every project:

```bash
claude mcp add --scope user tokentrail -- tokentrail mcp
```

Claude Code starts MCP servers without your shell's `PATH`. If `tokentrail`
isn't found, give the full path from `which tokentrail`. From a source
checkout, use `-- npx tsx /ABSOLUTE/PATH/TO/tokentrail/src/index.ts mcp`.
Other MCP clients take the same command in their stdio server config.

Tools (all read-only):

| Tool | What it answers |
|------|-----------------|
| `spend_summary` | Spend over the last N days, split by source and project, with a per-day series when N > 1. |
| `top_features` | The features that cost the most over N days. |
| `feature_detail` | One feature: daily spend, models, branches, what shipped, top sessions. |
| `claude_limits` | The Claude subscription windows, the plan, each product's share of the week, usage credits, the weekly-limit forecast, limit alerts, and use by project. |
| `active_anomalies` | Open anomalies (spike days, burning features, hot sessions, meter drift) and mechanical waste (runaway agents, cache rebuilds), each with its severity, state, extra and fix. |
| `explain_cost` | Why a day or a feature cost what it did: ranked sessions, models, features, sources. |

Privacy defaults:

- **Pseudonyms.** Project, feature and branch names come back as stable
  pseudonyms such as `project-3f2a9c`. They are keyed by a random salt
  stored in your ledger, so the same name maps to the same id from one call
  to the next. Pass `names: true` to a tool to get real names. Pseudonymous
  ids also work as input: `feature_detail` accepts a `feature-…` id.
- **No transcript text.** Tools never return prompt or transcript text:
  no session titles and no anomaly reason strings. Sessions appear as
  short ids.
- **Hidden projects.** Projects in `hiddenProjects` are left out, and
  `claude_limits` folds them into a single "(hidden projects)" row.
- **Estimates.** Every result carries `"estimated": true` and a note that
  the costs are estimated.

The server supports MCP 2026-07-28 (stateless requests and
`server/discover`). It also accepts the `initialize` handshake from
clients on 2025-11-25, 2025-06-18, 2025-03-26 and 2024-11-05.

## Cursor integration

`tokentrail cursor` tracks AI-assisted code usage from [Cursor](https://www.cursor.com),
the VS Code fork with AI superpowers. It reads two sources: local AI-authored line
counts and account-wide cloud utilization.

### What it captures

- **Local lines (Source B)** — reads Cursor's local tracking database
  (`~/.cursor/ai-tracking/ai-code-tracking.db`) and attributes line counts to
  repo/branch → feature. Metric: lines of code. Offline; no network calls.
- **Cloud account spend (Source A)** — off until you turn it on with
  `tokentrail network cursor-cloud on`. It reads the session token in Cursor's
  local storage and calls cursor.com for account-wide utilization and metered
  USD cost. Metric: dollars (estimated). Requires internet and a valid session.

Unlike token-based features (Claude Code), **Cursor spend is account-wide and not
attributable per feature** — only per session day. Cursor metrics live in their own
tables and do not roll up into the `Total Cost USD` column (which is Claude-only).
Today and the menu bar do count it: with cloud spend on, today's total, the week
and the month include Cursor, kept by the quarter hour so Today can draw its trail.

### Configuration

Set these keys in `.tokentrail.json` (repo root or `~/.config/tokentrail/config.json`):

| Key | Type | Default | Notes |
|-----|------|---------|-------|
| `cursorTrackingDbPath` | string | `~/.cursor/ai-tracking/ai-code-tracking.db` | Override local tracking database path. |
| `cursorStateDbPath` | string | `~/Library/Application Support/Cursor/User/globalStorage/state.vscdb` | Override Cursor state database path (source for session cookie derivation). |
| `cursorSessionCookie` | string | (derived) | Paste a session cookie directly instead of deriving from state.vscdb. |
| `cursorCloudSpend` | boolean | unset | `true` turns cloud spend on, like `tokentrail network cursor-cloud on`. `false` keeps it off even when that switch is on. |

### Privacy note

The cloud spend call is opt-in. Until you turn it on, Tokentrail doesn't read
Cursor's session token or contact cursor.com, and Source B (line attribution)
needs no network access. If you had cloud spend before it became opt-in, the
last figures stay, marked stale, and `tokentrail cursor` says how to turn it
back on.

### Running the command

```bash
tokentrail cursor          # Local lines, plus cloud spend when it's on
tokentrail cursor --ingest # Source B only (local AI-authored lines)
tokentrail cursor --spend  # Source A only: asks cursor.com this once, even with the switch off
```

`tokentrail run-all` includes Cursor automatically as a non-fatal stage — if
Cursor isn't installed or the cloud call fails, the rest of the pipeline is
unaffected. It calls cursor.com only when `cursor-cloud` is on.

## GitHub Copilot integration

`tokentrail copilot` tracks usage from the [GitHub Copilot CLI](https://github.com/features/copilot/cli)
(the standalone `copilot`, not the older `gh copilot` extension).

### What it captures

Copilot's CLI records every model turn in a local SQLite store
(`~/.copilot/session-store.db`, honoring `$COPILOT_HOME`). Tokentrail reads it
**read-only** and writes each turn into `usage_events` with `source='copilot'` —
the same table as Claude Code — so Copilot spend **blends into your total cost**
and attributes to repo/branch/feature just like Claude. Metric: dollars
(estimated).

- **Cost** comes from Copilot's own per-turn figure (`total_nano_aiu`;
  1 AI credit = $0.01), falling back to GitHub's published per-model token rates
  for any turn missing it.
- **Attribution** uses the branch Copilot recorded at session time, resolved to a
  repo via the session's working directory (same git resolution as Claude).
- Unlike Cursor, Copilot **is** token/cost-based, so it rolls up into the
  `Total Cost USD` column and the per-source breakdown.

### Configuration

| Key | Type | Default | Notes |
|-----|------|---------|-------|
| `copilotStorePath` | string | `~/.copilot/session-store.db` (honors `$COPILOT_HOME`) | Override the Copilot CLI session-store path. |

### Running the command

```bash
tokentrail copilot                 # Ingest new Copilot turns into the ledger
tokentrail report --source copilot # Dedicated view: Copilot spend by branch + model
```

`tokentrail run-all` includes Copilot automatically as a non-fatal stage — if the
Copilot CLI isn't installed (no `~/.copilot`), the rest of the pipeline is
unaffected.

> Note: some GitHub organizations disable the Copilot CLI via policy ("not
> authorized… requires an enterprise or organization policy"). In that case no
> usage is recorded locally and there is nothing to ingest.

## Codex integration

`tokentrail codex` tracks usage from [OpenAI Codex](https://github.com/openai/codex),
from the session files it keeps on this Mac.

### How it works

Codex writes each session to `~/.codex/sessions` (or `$CODEX_HOME/sessions`),
and moves the ones you archive to `archived_sessions`. Tokentrail reads both
**read-only** and writes each response into `usage_events` with
`source='codex'`, so Codex spend counts toward your total and attributes to
repo, branch and feature as Claude Code's does.

- **Cost** is an API-equivalent estimate at
  [OpenAI's list prices](https://developers.openai.com/api/docs/pricing),
  including the long-context rates and the Fast, Ultrafast and Flex tiers. If
  you use Codex on a ChatGPT plan, OpenAI doesn't bill you per token: the
  figure is what the same tokens would have cost on the API, not a charge.
- **Prices** come with Tokentrail (`config/pricing-openai.ts`). A model they
  don't list borrows the nearest one's, and [trail health](#trail-health) says so.
- **Cached input** is priced at its own rate and counted once. So are forked,
  resumed, archived and compressed sessions, and subagents count under the
  session that started them. Compressed files need Node 22.15 or newer.
- **Branch** is the one the session started on. Codex sessions have no title,
  and their commits and PRs aren't linked.

It makes no network calls. Spend on the OpenAI API outside Codex isn't covered.

### Configuration

| Key | Type | Default | Notes |
|-----|------|---------|-------|
| `codexHome` | string | `~/.codex` (honors `$CODEX_HOME`) | Codex's home folder. Set it here if you use `$CODEX_HOME`, because the daemon doesn't see your shell's variables. |

### Running the command

```bash
tokentrail codex                 # Ingest new Codex usage into the ledger
tokentrail report --source codex # Codex spend by branch + model
```

`tokentrail run-all` includes Codex, and the daemon looks for new Codex usage
every 10 minutes.

## Budget & burn rate

Set a monthly budget and Tokentrail tracks cycle-to-date spend against it, with
a forecast to cycle end. The budget covers **all sources you see in your
total** — Claude Code, Copilot, Codex, and Cursor combined — and every project,
hidden ones too: hiding a project tidies the pages, but the bill still
includes it.

```bash
tokentrail budget
```

```
Budget — cycle 2026-08-01 → 2026-09-01 (day 15/31)
────────────────────────────────────────────────────────────────
  [███████████████░░░░░░░░▸]
  Spent $126.40 of $200.00 (63.2%).
  On track to finish at $231.80, 1.2× the budget.
  Likely $198.40 to $265.20, from your usual weekdays and weekends.
  (estimated · Claude + Copilot + Codex + Cursor)
```

The bar fills with what's spent, and a caret marks where the cycle is
heading. The forecast reads as a share of the budget while it's under ("92%
of the budget") and as a multiple once it's over ("1.2× the budget").
Per-source budgets get a line each below. The same status shows on Limits, in Today's month
figure, in Spend's sentence about the month, and in the menu-bar panel as a
gauge when no plan limits are read. All figures are estimated.

### Configuration

| Key | Type | Default | Notes |
|-----|------|---------|-------|
| `monthlyBudgetUsd` | number | `null` (feature off) | Your monthly spend budget in USD. Omit or set `null` to hide the budget UI. |
| `budgetCycleStartDay` | number | `1` | Day of month the cycle resets (1–28; clamped to avoid short-month drift). |

```jsonc
// .tokentrail.json (or ~/.config/tokentrail/config.json)
{ "monthlyBudgetUsd": 200, "budgetCycleStartDay": 1 }
```

The forecast is the one Spend gives the month: spend so far, plus a usual day
for each day left, from your last 8 weeks with weekdays and weekends counted
apart. One heavy day counts once rather than being spread over the rest of the
month, and the forecast works from the first day of a cycle. The likely range
is one standard deviation either side. With less than two weeks of history (a
new install, or a source only just begun) there's no forecast yet ("not enough
history yet to forecast"), and the status reflects actual spend alone.

## Automation

`tokentrail run-all` walks the full trail in one command: ingest, enrich,
roll up, and sync.

```
tokentrail run-all                # everything
tokentrail run-all --skip-sync    # local-only (no Notion)
tokentrail run-all --skip-enrich  # skip GitHub PR lookup too
```

For an unattended refresh, point cron (or a launchd job) at
`scripts/cron.sh`. The wrapper sources `.env`, normalizes `PATH` so node
is reachable when launchd strips the user environment, and stamps a log
line on start and end.

```
# Every 30 minutes, append to ~/.tokentrail.cron.log
*/30 * * * * /ABSOLUTE/PATH/TO/tokentrail/scripts/cron.sh >> $HOME/.tokentrail.cron.log 2>&1
```

Set `TOKENTRAIL_FLAGS=--skip-sync` in the crontab line for a local-only
refresh. If you're running the menu-bar app and want near-realtime
totals, drop the cron interval to `*/1` (every minute) and set
`TOKENTRAIL_FLAGS=--skip-sync --skip-enrich` so each tick stays cheap.

## LLM backend (optional)

Topic inference for work-on-`main` and session clustering both benefit from a
small LLM. Tokentrail supports two backends:

- **Ollama** (recommended) — local, free, private. Commit subjects and session
  titles stay on your machine.

      brew install ollama
      ollama pull qwen2.5:3b
      tokentrail llm setup           # pick "ollama"

- **OpenRouter** — cloud; sends commit subjects + session titles to a
  third-party LLM. Cheap (Haiku is ≈ $0.001 / session) but not private.

      tokentrail llm setup           # pick "openrouter", paste key

- **none** — deterministic rules only. Still useful: conventional commit
  scopes (`feat(menubar): …`) become features without any LLM.

Settings live in `~/Library/Application Support/Tokentrail/settings.json`
(macOS) or `$XDG_CONFIG_HOME/tokentrail/settings.json` (Linux). You can also
edit them from the dashboard at `http://127.0.0.1:<port>/settings`.

Environment variables (`OPENROUTER_API_KEY`, `OLLAMA_BASE_URL`, `OLLAMA_MODEL`,
`TOKENTRAIL_LLM_BACKEND`) override `settings.json`.

## Dashboard

```
npm run tokentrail -- dashboard
```

Starts a local Fastify server on `127.0.0.1:4920` and opens your browser on
Today (Welcome, the first time). If the dashboard daemon is already running,
it opens that instead. Flags:

```
--port <n>     bind to a different port (default: $TOKENTRAIL_PORT, else per-user)
--no-open      print the URL but don't auto-launch the browser
--days <n>     the window when the address doesn't name one (default 30)
```

The dashboard has four sections, in the header on a computer and in a bar
along the foot of the screen on a phone:

- **Today** (`/`) says how the day is going in a sentence, then gives what
  each tool (Claude Code, Codex, Cursor, Copilot) cost today, this week and
  this month, the month against your budget if you set one, and, on a
  Claude plan, its limits. A tool with nothing spent this week or month
  isn't listed, so one you don't use never shows.
  Below: the day's trail, what the day's spend built, and its sessions.
  With two tools or more in the day, the trail has a line for each, shaded
  out to where it's likely to end; choose a tool in the table to see it
  alone. It can also show the total, or go hour by hour. A tool new to
  the ledger gets no shading until it has a few weeks of history. Beside them: the sessions
  [running now](#running-now), the findings worth a look, and what shipped
  today with what each PR cost.
- **Spend** (`/spend`) covers a window: 7, 30, 90 or 365 days ending today,
  this month, or any two days under **Custom…**. It says what the window
  cost and where the month is heading, shows the month as a calendar of
  days beside its running total and budget, and prices each PR merged in
  the window. Then where the spend went, on tabs: projects, features, PRs,
  models and token kinds. A **Source** row narrows it to one harness
  ([Per-harness views](#per-harness-views)).
- **Findings** (`/findings`) lists what's [worth a look](#anomalies), each
  with its fix. Findings can be dismissed, snoozed and restored inline, and
  their kind muted.
- **Limits** (`/limits`) says whether your plan fits your use
  ([Plan fit](#plan-fit)) and what a point of the weekly limit bought, week
  by week ([Meter audit](#meter-audit)).

Click a project, feature, PR or session to open its own page; the links at
its top lead back to Spend. Or jump straight to one: **Jump to…** in the
header (⌘K or Ctrl-K, or `/`, from any page) searches projects, features,
PRs, branches and sessions by name. `pr:212` or `#212` finds a PR by number,
`project:`, `feature:`, `branch:` and `session:` keep to one kind, and a day
(`dec 9`, `yesterday`, `monday`) opens that day on Spend. Hidden projects
stay out of it, and `/#jump` opens the dashboard with it open. A PR still
open has no page of its own yet, so it opens the feature its branch counts
toward. Settings and Welcome are at the foot of every page. Older addresses (`/today`, `/worth-a-look`, `/meter`, and the old
Overview's `/?days=`) redirect with their query, so bookmarks still land.
Labeling and sync stay on the CLI for now. Stop the dashboard with Ctrl-C.

**More than one Mac user.** `127.0.0.1` is shared by every account on the
Mac, so each user's dashboard gets its own port: 4920 for the first account,
a fixed offset for the others (`tokentrail dashboard-url` prints yours;
`TOKENTRAIL_PORT` overrides it). The menu-bar app refuses to show a dashboard
owned by another account. Reads are open, but edits (settings, budgets,
dismissals, re-inference) need a per-user token kept in
`~/Library/Application Support/Tokentrail/daemon-token`. The browser receives it
as a cookie when you open the dashboard from the menu-bar app or with
`tokentrail dashboard`.

**Web pages can't read it.** The dashboard answers only requests addressed
to `127.0.0.1`, `localhost` or `[::1]`. Anything else gets a 421, which stops
a web page from pointing its own domain at your loopback address (DNS
rebinding) and reading your spend. If you put the dashboard behind a proxy
under another name, list that name in `TOKENTRAIL_ALLOWED_HOSTS`
(comma-separated).

Upgrades reach every account. After `brew upgrade` (run from any account),
each account's daemon restarts onto the new version within a minute and
replaces that account's copy of the menu-bar app. If the app was running, the
daemon opens the new copy and checks that it started. If it didn't, the
daemon's log says so, and `tokentrail doctor` shows the app as not running,
with the command that opens it. An account that's logged out catches up at
its next login.

Since an upgrade reaches everyone within a minute, a release reaches the tap
only after it passes on a clean Mac: the tests, the formula's install steps,
and `tokentrail smoke` against the menu-bar app that install built. The smoke
works in a temporary folder, offline. It reads the demo's made-up transcripts
into an empty ledger and checks they give back exactly the calls, sessions
and cost they were written from. Then it runs the rollup, asks the dashboard
for Today, times a real statusline run (the limit is a second), and checks
the app is the same version and passes its own self-test. Last, `tokentrail
footprint --app` holds the daemon and the app to their [budget](#footprint). Run the smoke
yourself after an upgrade:

```bash
tokentrail smoke
```

Each upgrade is checked on your Mac too:

- **The ledger is copied first.** Before a newer version first opens the
  ledger, it's copied to `backups/tracker.before-<version>.db` beside it, as
  the older version left it. A large ledger takes about half a second. The
  two newest copies are kept, and `tokentrail doctor` shows where they are.
  Each copy holds every call and prompt in the ledger, so `backups/` gets a
  `.gitignore` that keeps it out of git, in case the ledger lives in a git
  checkout.
- **The daemon runs the smoke.** A minute after the daemon starts on a new
  version, it runs `tokentrail smoke` once. A failed check, or a copy that
  couldn't be made, shows in trail health: the dot, the menu bar and
  `tokentrail doctor`. Once the cause is fixed, `tokentrail smoke --record`
  checks again and replaces the answer.
- **The app and the daemon compare versions.** When the menu-bar app is a
  different version from the daemon, its panel says so and what to do.

Putting a backup back is a manual step for now. Quit Claude Code first,
since its statusline opens the ledger. Then stop the daemon, set the current
ledger aside with its `-wal` and `-shm` files, and copy the backup in:

```bash
launchctl bootout gui/$(id -u)/com.tokentrail.daemon
cd "<the folder holding backups/>"    # tokentrail doctor shows the backup's path
for f in tracker.db tracker.db-wal tracker.db-shm; do [ -e "$f" ] && mv "$f" "${f/tracker.db/tracker.replaced.db}"; done
cp backups/tracker.before-0.25.0.db tracker.db
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.tokentrail.daemon.plist
```

The installed version opens it next and migrates it again, copying it first
as before.

`brew upgrade` updates Tokentrail only while Homebrew trusts its formula, and
Homebrew keeps that trust per macOS account. An install from before Homebrew 6
may not be trusted. Then `brew outdated` and `brew upgrade` skip it without
saying so, and Tokentrail stays on its old version. `tokentrail doctor`
checks, and prints the fix:

```bash
brew trust --formula loschenbd/tokentrail/tokentrail
```

### Trail health

The dot in the dashboard's header says whether the ledger is keeping up.
Sage is up to date; ochre needs a look; clay means the figures are stale.
Hover it for what happened. The menu-bar panel lists each problem with its
fix, and `tokentrail doctor` prints the same.

| Says | Means |
|---|---|
| Capture stalled | No transcript read in 15 minutes, or two reads in a row failed. Every figure is as of the last good read. |
| Enrichment N h behind | Commits haven't been matched to sessions for over three hours. Spend is current. |
| GitHub refused the token, GitHub rate limit, Can't reach GitHub, GitHub refused access, PR lookups failing | The hourly PR lookup failed. A refused token, a rate limit or no network stops it at the first call, and PRs stay as they were at the last good lookup. |
| No GitHub token | Earlier PR lookups had a `GITHUB_TOKEN` and the last one didn't. It clears a week after the token was last seen, in case you took it out on purpose. |
| Notion sync failing | The last `tokentrail sync` had failed calls. A day whose page lookup fails is left for the next sync rather than risk a second page for it. |
| No rate for N models | A Claude model used in the last 30 days has no rate of its own, so its calls borrow the nearest model's. `tokentrail pricing refresh` or `tokentrail pricing set` fixes it. |

A failure shows until a later run gets through, or for a week if nothing
runs again. The daemon writes the same answer to `status.json` beside
`settings.json`, when it changes and every five minutes, and the menu-bar app,
the statusline and `tokentrail doctor` read it from there. A file over 15
minutes old means the daemon has stopped: the menu bar and the statusline
ignore it, and `doctor` says so and checks the ledger itself.

### Footprint

The daemon is meant to go unnoticed. Its budget:

| | Limit | Measured |
|---|---|---|
| CPU, nothing writing | 0.5% of one core | 0.12% |
| CPU, a session adding a turn each minute | 2% of one core | 0.37% |
| The same, on a year of history (378,000 calls) | 4% of one core | 0.94% |
| Memory (phys_footprint on macOS) | 150 MB | 62 MB at most, 46 MB after five minutes; 131 MB at most on the year of history, with Spend and its longest PR's page opened |
| Answering the app's poll | 1 second | 77 ms at the slowest, the first after starting; 113 ms on the year of history |

`tokentrail footprint` measured these on made-up data, on an M1 Max, with
Node 24, the formula's. It
starts three daemons in temporary folders, offline, 20 seconds apart so their
polls and turns never meet, and runs each for five minutes. Two have the
demo's ledger. One of those has nothing writing; the other has a session
adding a turn each minute, so it reads and rolls up as it would while you
work. The third has the same session writing into a made-up year of heavy
use, so a daemon whose cost grows with the ledger shows: the one before the
rollup redid only changed dates read 17% there. That year has one long PR,
worked on from every recent session, about 49,500 calls. Right after its first
poll, answered or not, the third daemon is asked once for Spend and for that
PR's page, the two pages that read the most, so its memory figure covers them. Each daemon is asked for
Today once a minute, as the menu-bar app asks. CPU counts the daemon's
rollup children and leaves out its first 25 seconds, which go to starting
up, those two pages included. The command exits 1 over budget, and a release
reaches the tap only within it.

Memory is judged as phys_footprint on macOS: the memory the daemon has
written, which Activity Monitor shows as Memory and the system has to keep or
compress. Resident memory, what `ps` shows, also counts pages mapped from
files and frameworks, which the system drops when it needs to; it read
101 MB and 169 MB on the same runs, and the command reports it alongside. On
Linux, which has no phys_footprint, the budget judges resident memory.
Before the pages read their calls one at a time, the third daemon reached
about 350 MB with the PR's page and 430 MB with Spend.

The year of history has a line of its own, 4% rather than the 2% of the
demo ledger, because the release gate runs on GitHub's Mac runners, whose
speed varies by up to about 2.8 times this Mac's: one read 2.31% where this
Mac read 1.20%. At 4% the gate doesn't catch a rollup that redoes every date on
each turn, which read 2.42% here; the rollup's tests catch that.

```bash
tokentrail footprint             # about seven minutes: the year of history is written first, and the daemons start 20 s apart
tokentrail footprint --json
```

Judge it at the default five minutes. The daemon spends about a quarter of a
second of CPU once, early on and after that 25-second mark. A shorter run
spreads that over less time: a one-minute run read 0.74% idle, where five
minutes read 0.12%.

The rollup redoes only the dates that changed since the last one, and every
date at least once an hour; `tokentrail rollup --full` rebuilds every date
now. Your own ledger can still hold more in memory than the made-up ones.
`tokentrail doctor` shows your own daemon's figures under Footprint: its
resident memory now and its CPU over the last ten minutes, its rollups
included. The daemon adds them to `status.json` as `footprint`. It has no
cheap way to read its own phys_footprint, so its memory figure reads higher
than the budget's.

The menu-bar app has its own lines in the budget, measured on the release
gate's macOS runner:

| | Limit | Measured |
|---|---|---|
| CPU, after its panel has opened and closed five times | 0.5% of one core | 0.05% |
| Memory, judged as the daemon's is | 150 MB | 24 MB at most, 24 MB at the end |
| Asking for Today | once a minute, plus once at launch, once per opening, and one spare | 9 times in five minutes, of 11 allowed |

`tokentrail footprint --app` measures them, beside the idle daemon. It copies
the app this install built, or the one you name, into the temporary folder and
gives the copy its own bundle id. The copy's settings stay apart from your
app's and are deleted afterwards, and the copy posts no notifications. It asks
the idle daemon for Today through a proxy that counts each request. In its
first two minutes it opens and closes its own panel five times, as you would.
Its CPU is judged over the minutes after that, when nothing but the
once-a-minute request should run. Its icon shows in the menu bar while it runs,
and it needs at least three minutes. The release gate runs it on the app the
formula builds. The app at 0.24.1 would fail the count: it added a timer each
time its panel opened, so after a day of use it asked dozens of times a minute.

```bash
tokentrail footprint --app                          # the app this install built
tokentrail footprint --app ~/Applications/Tokentrail.app
```

### Reading the numbers

The dashboard never lets an unknown pass for a zero. Five kinds of value look
different, and each mark explains itself on hover, keyboard focus or a tap:

| Looks like | Means |
|---|---|
| `0`, `$0` | A real zero: Tokentrail looked and there was none. |
| `—` | Not recorded: the data doesn't exist, such as commits for a session that ran outside a git repo, or a session Claude Code never titled. |
| a dashed `not fetched` pill | Not fetched yet: the commit scan or the PR lookup hasn't reached it. Both run hourly from the daemon; `commits --backfill` and `prs --backfill` run them now. PRs need a `GITHUB_TOKEN`. |
| `3 +?` | Some of it is still to fetch, so there may be more. |
| a dotted underline | Inferred: a feature named from its branch, its folder, the repo's main line or a topic guess, rather than by you or a PR; or a prompt cache's time left, worked out from the ledger. |

A link to a feature with no spend in the current window opens it in the
smallest window that reaches its last spend, and says so. Links keep the
window you picked.

Sessions in Claude Code scratchpads and system temp folders count as one
"Scratch folders" bucket rather than a project each. Worktree folders with no
repo recorded count toward the project they were made in. A session Claude
Code wrote under two folders (moved into a worktree, or a project that was
renamed or is reached through a symlink) counts once: each turn goes to the
folder it was made in, and a symlinked folder to its real path.

### Receipts

Click a cost to see what it's made of. Costs on session, feature, project and
PR rows, and the totals at the top of the feature and project pages, open a
receipt:

- **A session** opens on its own page, headed by the title Claude Code gave
  it, with the prompt that started it underneath (**Show the full prompt**
  opens the rest) and a track from its branch to its commits, PR and merge.
  Five figures follow: its cost, with its rank this week when it's near the
  top; the time it was active, and its pauses over 5 minutes; its turns and
  subagent runs; the share of input read from the cache; and its cache
  rebuilds, with what rewriting a lapsed cache cost.
- **How the cost built up** charts it turn by turn: the running total above,
  with a ◆ for each commit and a mark for each merged PR, and each turn's
  cost below, stacked by token kind. An idle gap over 5 minutes folds to a
  narrow break with its length over it, and a turn whose cache had lapsed is
  marked rebuilt. Subagent and Workflow runs sit in a lane underneath. Hover
  a turn, tap it, or step through with **J** and **K** to see what you asked,
  what it cost by kind and the total after it; click it or press Enter for
  its calls. On a phone it keeps each turn's cost, since the figures already
  give the total. **Show as a table** opens the turns in order.
- Three tabs sit below it. **Turns** lists each prompt you typed with the
  calls after it, up to the next prompt, costliest first or in order, with the
  subagent runs it started; a turn's cost opens just its calls. **Calls**
  opens on the session's trail, the cost of each call over its time. A
  session over 600 calls is summed by minute. Idle stretches over 2 hours
  collapse to a ┆┆ mark that shows the real gap when you hover or tap it,
  and **Wall clock** switches to real time. A ↻ marks each cache rebuild
  just after the pause that caused it, with the inferred cause and what the
  rebuild cost, and lanes under it show subagent and Workflow runs, commits
  and merged PRs. Under the trail, every call oldest first: the time, the
  model, and which subagent made each one, with the four token kinds and
  the cost. **Attribution** says how
  the session's spend was attributed (below). A session opened from a
  feature, project or PR opens on Calls and shows only the calls that count
  toward it, adding up to the number you clicked, with a link to all of them.
- Beside them: where the cost went by token kind, the feature it counted
  toward and how, and anything worth a look in this session.
- **Open a call** to see the rate it was priced at and where that rate came
  from. It also shows the cost of each token kind, the feature the call
  counted toward, and the PR or commit it led to. Then open its lines in the
  Claude Code transcript.
- **How it was attributed** names the step that assigned the session's spend
  to each feature, and lists the repo, branch, PR title and folder that step
  saw. The step might be your override, the PR's title, or a guess from the
  branch name.
- **A feature or project** receipt groups its spend by session, attribution
  step and model.
- **A PR** opens its own page, `/pr/<owner>/<repo>/<number>`: what it cost
  to make (the spend of the sessions that made its commits, up to each
  commit and its merge), whether it counts toward the cost per PR yet, and
  tabs for those sessions, its commits and how the figure was made. Older
  `/receipt/pr` links redirect to it.

Claude Code deletes transcripts after `cleanupPeriodDays` (30 days by
default). Older calls say **Transcript gone**. Their tokens and cost stay in
the ledger. Receipts read the transcripts and never change them. Copilot
and Codex calls say **No transcript**, because Tokentrail reads only Claude Code's.

### Running now

Today lists the Claude Code sessions running now: any with a call in the
last half hour, or whose prompt cache is still warm. Each row
shows the session's feature, its estimated cost so far and in the last hour,
and how long its prompt cache has left. When a cache lapses, the next call
writes the whole prompt again, so the row prices that rebuild: the write,
less the read it replaces. The countdowns tick in the page, and the list
refreshes every minute. The menu-bar app shows the first four.

The time left is inferred, because transcripts don't record when a cache
expires. Tokentrail counts from the session's last main-thread call (each
subagent keeps a cache of its own). It takes the lifetime from the session's
recent cache writes: an hour if any of them wrote a 1-hour cache, otherwise
five minutes. Inferred countdowns carry the dotted underline. With
[`tokentrail statusline`](#tokentrail-statusline) set up, Claude Code reports
the real expiry at each redraw, and the row uses that instead, without the
underline.

To keep the list current, the daemon reads the active transcripts once a
minute, whether or not anything is polling it. The active ones are those read
in the last day, new ones in project folders that changed in the last day,
and their subagents' transcripts. Every 10 minutes it scans every transcript,
for anything the short list missed. Neither step rolls up the totals; a
page or menu-bar poll still does that when spend has moved. A quiet ingest
cycle now costs about a tenth of what it did, because it stats a few
transcripts instead of all of them and re-reads the hook log only when the
log has changed. With nothing running, the daemon uses about a third less CPU
than before. While a session is running, the rollup does most of the work and
the CPU cost is unchanged.

### Light / dark theme

The dashboard follows your OS light/dark preference out of the box. To pin it,
open **Settings → Appearance** and choose **System**, **Light**, or **Dark** —
**System** tracks your OS (updating live when it flips), while **Light** and
**Dark** force a fixed theme. The choice persists per device in `localStorage`
and applies before first paint, so there's no flash on reload.
The whole palette is driven by CSS custom properties in
[`src/dashboard/tokens.ts`](src/dashboard/tokens.ts) — one place to adjust
either theme. Both the light "paper" and dark palettes mirror
benjaminloschen.com's canonical values. Chart colours (each project's, the
calendar's shades, what the spend built) have their own steps on dark, each
checked to stay apart, colour-blind vision included. (The illustrated
onboarding map at `/welcome` keeps its parchment look in both themes by
design.)

### Per-harness views

Spend has a **Source** row beside its Window that narrows the page to a
single harness: **Claude Code**, **GitHub Copilot**, **Codex**, or **Cursor**. **All**
(the default) shows the blended total. The row lists only sources that have
data, and the choice rides in the address (`/spend?source=claude&days=30`),
so scoped views are linkable.

Claude, Copilot and Codex are re-aggregated from `usage_events` with the *same*
attribution the blended rollup uses, so a project's scoped spend always sums
back to its share of the total. Cursor is metered per day, so its view has
each day's total but nothing to break down by project or feature, and says
so. What each PR cost always counts every source: a PR's sessions can use
more than one.

### Menu bar app (native)

Put today's spend in your macOS menu bar. `tokentrail init` installs a
native SwiftUI app (built from source during `brew install`, so it's
ad-hoc signed and runs without a Gatekeeper prompt) into
`~/Applications/Tokentrail.app` and registers a LaunchAgent that keeps it
running across logins. Source and a standalone build script live in
[`scripts/menubar-native/`](scripts/menubar-native/).

If the app didn't build during install, add the Swift toolchain with
`xcode-select --install` and re-run `tokentrail init`.

The menu-bar title shows today's spend and how much of your weekly limit
is used (`~$184 · 41%`; the tilde means estimated). The panel's ⋯ menu
switches either one off; with both off, the title is a small mark. Click
it for a glance:

- Today's figure, a sentence on where the day is heading against a usual
  same weekday, and a sparkline of today's running total over that usual
  day's middle half, dashed out to where today ends if the rest of it goes
  the usual way. On a day with two tools or more, the sparkline has a line
  for each, shaded out to where it's likely to end, and each tool's cost is
  listed under it.
- On a Claude subscription, your weekly and 5-hour limits as gauges, read
  from Claude Code's own login. The tick is where a steady pace would be
  now; the hatching runs to where this week's pace ends the week. If it
  would run out before the reset, a line under the week says when. Ultra
  has no 5-hour window, so it shows the week alone. With no limits read, a
  monthly budget takes their place.
- **Running now**: the live Claude Code sessions, with their cost so far
  and each prompt cache's countdown and rebuild cost, the soonest to lapse
  first (see [Running now](#running-now)).
- The finding Today leads with, linked to where to look (see
  [Anomalies](#anomalies)).

The trend, breakdowns, projects and sources are on the dashboard: **Open
Tokentrail** (⌘O). **Jump to…** (⌘K) opens it with its search open, to go
straight to a project, feature, PR, session or day. Limits has the
per-model caps, each product's share of the week, and usage credits.

**Limit alerts.** The menu-bar app notifies you when a window would run
out before it resets at your current pace: the week (at the last day's
pace, else the week's), the 5-hour window, and per-model caps such as
Fable. Two more alerts are off by default: *use it or lose it* (the week
resets within a day with half or more left) and *reset* (a window you
nearly used up has started over). Each fires at most once per window.
Switch them in **Settings → Alerts**.

**Finding alerts.** When a finding the menu bar counts (see
[Anomalies](#anomalies)) is new, grows more severe or comes back, the
menu-bar app tells you. High ones show as a usual notification; medium ones
go quietly to Notification Center. It sends at most one an hour, folding
what arrives in between into the next one, and only for changes from the
last day. A fresh install starts with what is already there as seen. The
text names the kind and severity only, never a figure, a project or a
session, so it is safe on a shared screen. The panel's Worth a look mark
turns terracotta when the top finding is high, amber when medium. On by
default; switch it in **Settings → Alerts**, or mute a kind to leave it out.

**How often it asks.** From launch, the app asks the daemon for today's
figures once a minute. While the screens are asleep or locked, or another
user's session is in front, it asks every five minutes, so an alert can
arrive up to five minutes late. Waking or unlocking catches up at once, and
opening the panel fetches unless the figures are under 15 seconds old.

`tokentrail limits` prints the same windows, shares, usage credits and
forecast from the daemon's stored readings. It also shows what a point of
the weekly limit bought in API-priced Claude Code use, and each project's
share of the week. When Anthropic reports the product breakdown, a point
means a point Claude Code used, not one claude.ai used. Both figures are
estimates: Anthropic doesn't publish how it weighs tokens.

It reads this user's dashboard daemon (port 4920 for the first macOS account).
If the daemon stops answering, the title keeps its last figures and says
when they're from (`~$184 · 41% · as of 14:02`), and the panel says why.
One missed poll doesn't add the stamp; two do. Before the first answer, and
once the day has turned, it shows `$—`, because yesterday's total isn't
today's. (`init`'s launchd plist keeps the
daemon up across reboots; manage it with `launchctl unload`/`load` on
`~/Library/LaunchAgents/com.tokentrail.daemon.plist`.)

### Anomalies

Anomalies are recomputed at the end of every `tokentrail rollup` and surfaced
on the dashboard (Findings at `/findings`, with the top few beside Today) and
in Notion (`Anomaly` / `Anomaly reason` columns + the weekly digest page).
There are two sorts:

- **Unusual spend**: a day well above the prior week's typical day
  (`spike_day`), a feature spending much faster than the week before
  (`burning_feature`), one session past the cost threshold (`hot_session`),
  and a weekly limit that buys less than it used to (`meter_drift`, see
  [Meter audit](#meter-audit)).
- **Mechanical waste**, priced as what a mechanical fix would have saved
  (`extraUsd`) and given with the fix:
  - `runaway_agent`: a subagent or Workflow run that cost several times
    your typical big run of its kind; the extra is its cost above that run.
  - `cache_rebuild`: over the last 7 days, calls that wrote a large context
    to the cache again instead of reading it, after a pause past the cache
    lifetime, a resume, or a change of model or settings mid-session. The
    extra is the write rate minus the read rate on the part of the context
    that was already cached. Compaction's rewrite is left out, since it
    shrinks the context on purpose. It needs at least 3 rebuilds and $5
    extra.
  - `retry_loop`: over the last 7 days, runs of 3 or more turns in a row,
    in one session or subagent, whose tool calls all failed: the agent kept
    calling into the same failure. The first attempt is worth having; the
    extra is every turn after it. It needs $5 of those turns. To tell a
    repeat from a new try it keeps a hash of each failed call, never its
    input or output.

Each anomaly has a **severity**: high when its dollar impact is at least $50
and a tenth of a typical week's spend, medium at $10 and 3%, low below
that. It keeps its row while it's detected: **new** when first seen this
week, **raised** when its severity went up, **settled** when a rollup no
longer finds it (then cleared after 30 days), and **reopened** when it comes
back. A dismissed cache-rebuild, retry-loop or burning-feature finding
returns if it reopens or rises; a dismissed day stays dismissed.

The menu bar and Today count only current anomalies: medium or high, not
muted, and dated in the last 7 days or raised or reopened in them.
`/findings` and `tokentrail anomaly list` show every active one, low
included.

```
tokentrail anomaly dismiss <id>
tokentrail anomaly snooze <id> [--days 7]   # hidden until then; comes back on its own
tokentrail anomaly restore <id>             # undoes a dismiss or a snooze
tokentrail anomaly mute cache_rebuild       # leave a kind out of the menu bar and Today
tokentrail anomaly unmute cache_rebuild
```

Or use the buttons on each row in `/findings`: `dismiss`, `snooze 7d` and
`mute kind` (`unmute kind` once muted), and `restore` on a dismissed or
snoozed row. Toggle **Show dismissed** in the header to see dismissed and
snoozed rows alongside the active ones. `anomaly list --json` and the MCP
`active_anomalies` tool carry each one's severity, state, extra and fix.

### Meter audit

`tokentrail meter` (and Limits on the dashboard, `/limits`, or click
**Limits** in the menu-bar panel) shows what a point of the weekly limit
bought, week by week: the week's peak, Claude Code's share of it, the
estimated API-priced Claude Code spend in the window, dollars and tokens per
point, how much of the cache was written with the 1-hour lifetime, the model
mix, and how much came from interactive sessions (`cli`) versus `claude -p`
and the Agent SDK (`sdk-cli`). Known changes to the limits are marked in the week they
happened, as are new rates in the rate book.

When a finished week buys 25% less per point than the median of up to four
weeks before it, a `meter_drift` anomaly appears in Findings and the menu
bar. It's a correlation, not proof: Anthropic doesn't publish how it
weighs tokens against the limit, a shift toward pricier models or more cache
writes can explain part of it, and use from other machines isn't counted.
`tokentrail meter --markdown` (or `--csv`) prints the same figures as an
evidence pack, with its method spelled out, for a support ticket.

Weekly summaries are kept after the raw readings age out (60 days), so the
audit can reach back as long as the ledger does. Weeks from before
Anthropic reported the product breakdown count the whole week's points,
claude.ai included, and read low.

### Plan fit

`tokentrail plan` (and the card at the top of `/limits`) asks whether your
Claude plan is the right size, judged only from your own use: what Claude
Code's last 30 days would cost at API list prices against the plan's price,
and how close each recent week came to the weekly limit. The verdict is one
of:

- **at the limit**: you reached the weekly limit in two of the last four
  weeks; the next plan up, or usage credits, would cover them.
- **a smaller plan would likely do**: four or more finished weeks, and even
  the busiest (the open week included) would have stayed under 80% of the
  next plan down's limit.
- **API prices would have cost less** than the plan, if Claude Code is all
  you use it for.
- **fits**, with the value as a multiple of the price.

It's a hint, never a promised saving. Anthropic publishes neither the plans'
limits nor how tokens weigh against them, so neighbouring plans are compared
with notional multipliers (Pro 1×, Max 5×, Ultra 20×, after the plans' old
names), and the API figure counts Claude Code on this Mac only, not claude.ai
or other devices. The plan is read from Claude Code's login with your limits.
Prices, multipliers and a fallback plan name live in config:

```jsonc
{
  "plans": [{ "name": "Ultra", "usdPerMonth": 200, "weeklyScale": 10 }],
  "claudePlan": "Ultra"
}
```

`plans` entries replace the built-in plan of the same name or add new ones.
`claudePlan` is used only until the daemon has read the login.

### Topic clusters

For features with five or more sessions, Tokentrail groups them into a few
named topics (e.g. "Sidebar redesign · 5 sessions · $420") on the Feature
Detail page. Set `OPENROUTER_API_KEY` in `.env` to enable. Defaults to
`anthropic/claude-haiku-4.5` via OpenRouter; override with `OPENROUTER_MODEL`
(any OpenRouter slug — `openai/gpt-4o-mini`, `google/gemini-2.5-flash`, etc.).

Re-clustering runs at the end of every `tokentrail rollup` and only re-calls
the LLM for features whose session set has changed. Force a full re-cluster
with:

```
tokentrail cluster --force
```

Without an `OPENROUTER_API_KEY`, clustering is silently skipped — the rest of
the dashboard works as before.

### Notion schema setup (one-time)

The first time you sync to Notion after upgrading, you must add three new
columns to your Tokentrail database (via the Notion UI or the
`notion-update-data-source` MCP tool):

- `Type` — Select with options `Rollup` and `Digest`
- `Anomaly` — Checkbox
- `Anomaly reason` — Rich text

Without these columns, `tokentrail sync` will warn and continue. Existing rollup
pages keep their bodies; new ones get a `Type=Rollup` tag and a "View on
dashboard →" link at the top of the body.

## Limits and caveats

- All dollar values are **estimated**, computed from the rate card (see
  [How costs are estimated](#how-costs-are-estimated)).
  On Pro, Max or Ultra subscriptions, the API-equivalent estimate is not your
  billed total. Usage credits, shown with the limits, are the only dollars a
  subscription spends.
- Branch attribution is only as accurate as your Git history at session time.
  Unmapped branches fall back to the slugified branch name.
- Commit credit is a time-and-place estimate. Two sessions working in the
  same repo at the same moment without Claude-Session trailers can both be
  credited with a commit. Receipts slice by time, so in a session that works
  on two PRs at once, spend can land on the wrong one.
- Tokentrail writes to a local SQLite file (`data/tracker.db`). The DB is the
  source of truth; Notion is a mirror.
