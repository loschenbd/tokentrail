import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { execSync } from 'node:child_process';

// Guard: the CLI's `--version` MUST match package.json. Past releases shipped
// with a hardcoded version literal in src/index.ts that drifted from
// package.json — the Homebrew formula's `brew test` block caught it, but only
// after a failed release. This test catches drift before tagging.
describe('CLI --version', () => {
  test('matches package.json version', () => {
    const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
    const stdout = execSync('node dist/src/index.js --version', { encoding: 'utf8' }).trim();
    assert.equal(stdout, pkg.version);
  });

  // Guard: the version lookup must also work when running from SOURCE via
  // tsx. A hardcoded ../../package.json resolves correctly from the compiled
  // dist/src/ layout but escapes the checkout entirely from src/ (it lands on
  // <parent-of-repo>/package.json) — which silently broke `npm run dev` and
  // the launchd daemon on every dev checkout and git worktree.
  test('resolves package.json when run from source via tsx', () => {
    const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
    const stdout = execSync('npx tsx src/index.ts --version', { encoding: 'utf8' }).trim();
    assert.equal(stdout, pkg.version);
  });
});

// Guard: one minimum Node, said the same way everywhere. package.json's
// engines is the source; the README's prerequisite and the lockfile's root
// entry repeat it, and the Node that development (.nvmrc) and the release
// gate (workflows) run on can't be older than it.
describe('the minimum Node', () => {
  const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
  const min = Number(/^>=(\d+)$/.exec(pkg.engines?.node ?? '')?.[1]);

  test('package.json names one as >=N', () => {
    assert.ok(min > 0, `engines.node is "${pkg.engines?.node}", not ">=N"`);
  });

  test('the lockfile and the README say the same', () => {
    const lock = JSON.parse(readFileSync('package-lock.json', 'utf8'));
    assert.equal(lock.packages[''].engines?.node, pkg.engines.node);
    const said = /Prerequisites: Node\.js (\d+)\+/.exec(readFileSync('README.md', 'utf8'))?.[1];
    assert.equal(Number(said), min, `README says Node.js ${said}+`);
  });

  test('.nvmrc and the workflows run at least that Node', () => {
    assert.ok(Number(readFileSync('.nvmrc', 'utf8').trim()) >= min, '.nvmrc is older than engines');
    for (const name of readdirSync('.github/workflows')) {
      const file = `.github/workflows/${name}`;
      for (const m of readFileSync(file, 'utf8').matchAll(/node-version:\s*['"]?(\d+)/g)) {
        assert.ok(Number(m[1]) >= min, `${file} runs Node ${m[1]}, older than engines' ${min}`);
      }
    }
  });
});
