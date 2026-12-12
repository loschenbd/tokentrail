# Tokentrail — native menu-bar app (prototype)

A SwiftUI `MenuBarExtra` client for the Tokentrail dashboard. Polls
`GET /api/today` on this user's `127.0.0.1` port (4920 for the first account)
every 60s and draws a glance: today's figure with where it's heading and a
sparkline, the limit gauges, Running now's cache countdowns, and the one
finding Today leads with. The daemon writes the glance's words and numbers
(`glance` in the payload, from `src/dashboard/data/glance.ts`), so they match
Today and Limits; the app only draws them. One persistent process, with no
SwiftBar dependency and no per-poll Node spawn.

## Why this exists

The shipped menu-bar widget is a SwiftBar plugin (`scripts/menubar/`) that
spawns an ~85 MB Node process every 60s and hand-encodes its chart as a PNG.
This app replaces that with a native process (~70 MB flat) and real Swift
Charts (interactive, animated, theme-aware). See the session notes for the
full trade-off analysis; the short version: native was chosen for the charts,
not for memory.

## Build & run

```sh
./build.sh            # compile + bundle dist/Tokentrail.app
./build.sh run        # build, then launch into the menu bar
./build.sh preview    # build, render the panel to dist/preview.png (headless)
./build.sh install    # build, replace /Applications/Tokentrail Menu Bar.app, relaunch
```

Requires the Xcode toolchain (Swift 6+) and macOS 13+ (`MenuBarExtra`).
The app is `LSUIElement` (no Dock icon) and ad-hoc signed for local use.
For the headless render, `TT_DASHBOARD_URL` points it at another daemon (a
`tokentrail demo`, say), `TOKENTRAIL_SETTINGS_DIR` at another settings folder,
and `TT_APPEARANCE=dark` renders it dark.

## Status

Shipped; has replaced the SwiftBar plugin. Working: live polling, the glance,
the title's two figures (each can be switched off in the panel's ⋯ menu),
offline state, trail-health issues, and the budget, limit and finding
notifications. Not yet done: distribution/signing (still ad-hoc, local-only).
