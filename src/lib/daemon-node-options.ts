// V8 options the launchd daemon runs with, through NODE_OPTIONS in its plist
// (src/commands/init.ts). `tokentrail footprint` launches its daemons with
// the same ones, so the release gate measures what ships.
//
// --max-semi-space-size caps V8's young generation, where short-lived
// objects such as a page's rows are made, in MB per semi-space. Left alone,
// Node 24 let it grow to 128 MB in tests/daemon-node-options.test.ts, and
// the process keeps that memory after the page is done. At 4 it stayed
// under 12 MB, collected more often in smaller steps.
export const DAEMON_NODE_OPTIONS = '--max-semi-space-size=4';
