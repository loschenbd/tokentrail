// The browser scripts are TypeScript in src/dashboard/client/, bundled by
// esbuild into one IIFE per page script. `npm run build` writes the bundles
// into dist/src/dashboard/static/ (scripts/build-client.ts), so a released
// install serves plain files and never loads esbuild, which is a dev
// dependency and is pruned from the Homebrew install.
//
// A source checkout (npm run dev, the tests) has no prebuilt bundles, so the
// server bundles a script from source on its first request instead.

import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** One bundle per page script, served as /static/<name>.js. */
export const CLIENT_ENTRIES = ['dashboard', 'session-trail', 'settings', 'today', 'trail-map', 'turn-chart'] as const;
export type ClientEntry = (typeof CLIENT_ENTRIES)[number];

/** Where the client sources sit next to this module in a source checkout. */
export const CLIENT_SRC_DIR = resolve(dirname(fileURLToPath(import.meta.url)), 'client');

/** 'dashboard.js' → 'dashboard'; anything else → null. */
export function clientEntryFor(fileName: string): ClientEntry | null {
  const m = /^([a-z-]+)\.js$/.exec(fileName);
  const name = m?.[1];
  return name && (CLIENT_ENTRIES as readonly string[]).includes(name) ? (name as ClientEntry) : null;
}

/** Bundle one entry to a self-contained IIFE script. */
export async function bundleClientEntry(entry: ClientEntry, srcDir: string = CLIENT_SRC_DIR): Promise<string> {
  const source = join(srcDir, `${entry}.ts`);
  if (!existsSync(source)) throw new Error(`no client source for ${entry} at ${source}`);
  // Loaded only here: a released install has prebuilt bundles and no esbuild.
  const { build } = await import('esbuild');
  const result = await build({
    entryPoints: [source],
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: 'es2020',
    charset: 'utf8',
    legalComments: 'none',
    write: false,
    logLevel: 'silent',
  });
  const out = result.outputFiles[0];
  if (!out) throw new Error(`esbuild produced no output for ${entry}`);
  return out.text;
}

/** Write every bundle into outDir as <entry>.js (used by the build). */
export async function writeClientBundles(outDir: string, srcDir: string = CLIENT_SRC_DIR): Promise<string[]> {
  await mkdir(outDir, { recursive: true });
  const written: string[] = [];
  for (const entry of CLIENT_ENTRIES) {
    const file = join(outDir, `${entry}.js`);
    await writeFile(file, await bundleClientEntry(entry, srcDir));
    written.push(file);
  }
  return written;
}

// One bundle per entry per process: the server doesn't reload code either.
const devBundles = new Map<ClientEntry, Promise<string>>();

/** The dev server's on-demand bundle, built once and reused. */
export function devClientBundle(entry: ClientEntry): Promise<string> {
  let pending = devBundles.get(entry);
  if (!pending) {
    pending = bundleClientEntry(entry);
    // A failed build (a syntax error mid-edit) shouldn't stick.
    pending.catch(() => devBundles.delete(entry));
    devBundles.set(entry, pending);
  }
  return pending;
}
