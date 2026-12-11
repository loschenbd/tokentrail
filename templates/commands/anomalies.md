Show me Tokentrail's currently-active anomalies.

1. Run `tokentrail anomaly list`. If `tokentrail` isn't on PATH (`command -v tokentrail` returns empty), look for the repo in the same locations `/rollup` checks:
   - `~/Projects/tokentrail`
   - `~/Code/tokentrail`
   - `~/src/tokentrail`
   - `~/Documents/Code/tokentrail`
   If none exist, ask me where it's cloned and don't try to guess further. Then run `cd <repo-path> && npm run tokentrail -- anomaly list`.
2. Each row looks like `#142  [spike_day · high · new]  2026-06-04  $920 — 3.1× the prior week's typical day.`: the kind, its severity, and its state when it isn't ongoing (`new`, `raised`, `reopened`), plus `muted` for a kind left out of the menu bar and its notifications. Mechanical waste rows have an indented line under them with the fix.
3. If output is "No active anomalies.", say "Trail is calm — no active anomalies." and stop.
4. Otherwise, parse the rows and group by kind. Show counts on the first line: `N total — high: X · medium: Y · low: Z`.
5. Then list, in this order, at most 3 mechanical waste rows (`runaway_agent`, `cache_rebuild`, `retry_loop`) with their fix line, 5 spike_day, 3 burning_feature and 3 hot_session. Within each group, high before medium before low, then newest first. Show the id, date, severity, state and reason. Leave out low rows when there are more than 10 rows in all, and say how many you left out.
6. End with a single line: `Dismiss with: tokentrail anomaly dismiss <id> · snooze with: tokentrail anomaly snooze <id>`.

Keep the response under 20 lines. All dollar values are estimated. Say "extra" for mechanical waste, not "wasted".

What the kinds mean:
- `runaway_agent` — one subagent or Workflow run cost several times a typical big run of its kind; the extra is its cost above that run. Usually an agent that looped or had too broad a brief.
- `cache_rebuild` — over the last 7 days, calls wrote a large context to the cache again instead of reading it, after a pause past the cache lifetime, a resume, or a model or settings change. The extra is the cost above a warm cache.
- `retry_loop` — over the last 7 days, runs of 3 or more turns in a row whose tool calls all failed: the agent kept calling into the same failure. The extra is every turn after each run's first attempt. Usually a missing permission, a wrong path, or a site that refuses fetches.
- `spike_day` — a single day's total cost was N× the prior week's typical day. Real outliers; usually worth investigating.
- `burning_feature` — a feature/project is racking up significant new spend this week. Catches "I started using Claude on X and didn't notice the cost climb."
- `hot_session` — a single session crossed a cost threshold. Noisy at high overall spend levels; if you see dozens, the threshold may not match your scale and bulk-dismissing them is reasonable.
- `meter_drift` — a finished week bought less Claude Code use per point of the weekly limit than the weeks before. A correlation, not proof the limit changed.

Severity is by dollar impact against a typical week: high, medium or low. The menu bar counts only recent medium and high ones.
