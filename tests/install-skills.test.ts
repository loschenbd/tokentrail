import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readlinkSync, existsSync, lstatSync, symlinkSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInstallSkills, stableInstallRoot, defaultTemplatesDir } from '../src/commands/install-skills.js';

function makeFixture() {
  const root = mkdtempSync(join(tmpdir(), 'tokentrail-install-skills-'));
  const claudeHome = join(root, 'claude');
  const templates = join(root, 'templates');
  mkdirSync(join(templates, 'skills', 'tokentrail-spend'), { recursive: true });
  mkdirSync(join(templates, 'commands'), { recursive: true });
  writeFileSync(join(templates, 'skills', 'tokentrail-spend', 'SKILL.md'), '# test\n');
  writeFileSync(join(templates, 'commands', 'today.md'), 'today body\n');
  writeFileSync(join(templates, 'commands', 'rollup.md'), 'rollup body\n');
  return { claudeHome, templates };
}

describe('runInstallSkills', () => {
  test('creates symlinks for skills and commands in ~/.claude', () => {
    const { claudeHome, templates } = makeFixture();
    const r = runInstallSkills({ claudeHome, templatesDir: templates });

    assert.equal(r.linked.length, 3, 'should link 1 skill + 2 commands');
    assert.equal(r.alreadyLinked.length, 0);
    assert.equal(r.skipped.length, 0);

    const skillLink = join(claudeHome, 'skills', 'tokentrail-spend');
    assert.ok(lstatSync(skillLink).isSymbolicLink());
    assert.equal(readlinkSync(skillLink), join(templates, 'skills', 'tokentrail-spend'));

    const todayLink = join(claudeHome, 'commands', 'today.md');
    assert.ok(lstatSync(todayLink).isSymbolicLink());
    assert.equal(readlinkSync(todayLink), join(templates, 'commands', 'today.md'));
  });

  test('is idempotent — re-running reports already-linked, not duplicates', () => {
    const { claudeHome, templates } = makeFixture();
    runInstallSkills({ claudeHome, templatesDir: templates });
    const r2 = runInstallSkills({ claudeHome, templatesDir: templates });

    assert.equal(r2.alreadyLinked.length, 3);
    assert.equal(r2.linked.length, 0);
    assert.equal(r2.skipped.length, 0);
  });

  test('skips existing non-symlink files unless --force', () => {
    const { claudeHome, templates } = makeFixture();
    mkdirSync(join(claudeHome, 'commands'), { recursive: true });
    writeFileSync(join(claudeHome, 'commands', 'today.md'), 'user-customized today\n');

    const r = runInstallSkills({ claudeHome, templatesDir: templates });
    assert.equal(r.skipped.length, 1);
    assert.ok(r.skipped[0]!.endsWith('today.md'));
    // The user's file is preserved
    assert.ok(existsSync(join(claudeHome, 'commands', 'today.md')));
  });

  test('--force replaces conflicting files', () => {
    const { claudeHome, templates } = makeFixture();
    mkdirSync(join(claudeHome, 'commands'), { recursive: true });
    writeFileSync(join(claudeHome, 'commands', 'today.md'), 'user-customized today\n');

    const r = runInstallSkills({ claudeHome, templatesDir: templates, force: true });
    assert.equal(r.replaced.length, 1);
    assert.ok(lstatSync(join(claudeHome, 'commands', 'today.md')).isSymbolicLink());
  });

  test('replaces a stale symlink pointing somewhere else', () => {
    const { claudeHome, templates } = makeFixture();
    mkdirSync(join(claudeHome, 'commands'), { recursive: true });
    const stale = '/nonexistent/old-tokentrail/today.md';
    symlinkSync(stale, join(claudeHome, 'commands', 'today.md'));

    // Without --force: skipped (preserves user intent if they were pointing elsewhere on purpose)
    const r1 = runInstallSkills({ claudeHome, templatesDir: templates });
    assert.equal(r1.skipped.length, 1);

    // With --force: replaced
    const r2 = runInstallSkills({ claudeHome, templatesDir: templates, force: true });
    assert.equal(r2.replaced.length, 1);
    assert.equal(
      readlinkSync(join(claudeHome, 'commands', 'today.md')),
      join(templates, 'commands', 'today.md')
    );
  });

  test('--dry-run touches nothing', () => {
    const { claudeHome, templates } = makeFixture();
    const r = runInstallSkills({ claudeHome, templatesDir: templates, dryRun: true });
    assert.equal(r.linked.length, 3);
    assert.equal(existsSync(join(claudeHome, 'skills', 'tokentrail-spend')), false);
    assert.equal(existsSync(join(claudeHome, 'commands', 'today.md')), false);
  });
});

// A Homebrew install's pkgRoot() is the versioned Cellar libexec, which the
// next `brew upgrade` deletes. Links made through it dangle after that.
describe('Homebrew: links survive brew upgrade', () => {
  const cellarLink = (claudeHome: string, rel: string, version = '0.23.0') => {
    const target = `/opt/homebrew/Cellar/tokentrail/${version}/libexec/templates/${rel}`;
    mkdirSync(join(claudeHome, rel.split('/')[0]!), { recursive: true });
    symlinkSync(target, join(claudeHome, rel));
    return target;
  };

  test('stableInstallRoot maps a versioned Cellar libexec to the opt path', () => {
    const yes = () => true;
    assert.equal(stableInstallRoot('/opt/homebrew/Cellar/tokentrail/0.23.0/libexec', yes), '/opt/homebrew/opt/tokentrail/libexec');
    assert.equal(stableInstallRoot('/x/brew/Cellar/tokentrail/0.23.0/libexec/', yes), '/x/brew/opt/tokentrail/libexec');
    // No opt link (an unusual prefix): keep the real path rather than invent one.
    assert.equal(stableInstallRoot('/opt/homebrew/Cellar/tokentrail/0.23.0/libexec', () => false), '/opt/homebrew/Cellar/tokentrail/0.23.0/libexec');
    // Source checkouts and other formulae are left alone.
    assert.equal(stableInstallRoot('/Users/x/Projects/tokentrail', yes), '/Users/x/Projects/tokentrail');
    assert.equal(stableInstallRoot('/opt/homebrew/Cellar/other/1.0/libexec', yes), '/opt/homebrew/Cellar/other/1.0/libexec');
  });

  test('by default, links point through the stable root', () => {
    assert.equal(
      defaultTemplatesDir('/opt/homebrew/Cellar/tokentrail/0.23.0/libexec', () => true),
      '/opt/homebrew/opt/tokentrail/libexec/templates'
    );
  });

  test('a link into an old Cellar version is relinked without --force', () => {
    const { claudeHome, templates } = makeFixture();
    cellarLink(claudeHome, 'commands/today.md');
    cellarLink(claudeHome, 'skills/tokentrail-spend');
    const r = runInstallSkills({ claudeHome, templatesDir: templates });
    assert.equal(r.skipped.length, 0, 'ours, so no --force needed');
    assert.equal(r.replaced.length, 2);
    assert.equal(readlinkSync(join(claudeHome, 'commands', 'today.md')), join(templates, 'commands', 'today.md'));
    assert.equal(readlinkSync(join(claudeHome, 'skills', 'tokentrail-spend')), join(templates, 'skills', 'tokentrail-spend'));
  });

  test("a link into another formula's Cellar is still the user's: skipped without --force", () => {
    const { claudeHome, templates } = makeFixture();
    mkdirSync(join(claudeHome, 'commands'), { recursive: true });
    symlinkSync('/opt/homebrew/Cellar/other/1.0/libexec/templates/commands/today.md', join(claudeHome, 'commands', 'today.md'));
    const r = runInstallSkills({ claudeHome, templatesDir: templates });
    assert.equal(r.skipped.length, 1);
  });

  test('repairOnly fixes old-Cellar links and creates nothing else', () => {
    const { claudeHome, templates } = makeFixture();
    cellarLink(claudeHome, 'commands/today.md');
    mkdirSync(join(claudeHome, 'commands'), { recursive: true });
    writeFileSync(join(claudeHome, 'commands', 'rollup.md'), 'the user\'s own\n');
    const r = runInstallSkills({ claudeHome, templatesDir: templates, repairOnly: true });
    assert.deepEqual(r.replaced, [join(claudeHome, 'commands', 'today.md')]);
    assert.equal(r.linked.length, 1, 'the relinked one only');
    assert.equal(readlinkSync(join(claudeHome, 'commands', 'today.md')), join(templates, 'commands', 'today.md'));
    // Never adds a link the user didn't have, and never touches their files.
    assert.equal(existsSync(join(claudeHome, 'skills', 'tokentrail-spend')), false);
    assert.equal(lstatSync(join(claudeHome, 'commands', 'rollup.md')).isSymbolicLink(), false);
  });

  test('repairOnly never fills in a link the account is missing', () => {
    const { claudeHome, templates } = makeFixture();
    cellarLink(claudeHome, 'commands/today.md'); // commands/ exists; rollup.md doesn't
    runInstallSkills({ claudeHome, templatesDir: templates, repairOnly: true });
    assert.equal(existsSync(join(claudeHome, 'commands', 'rollup.md')), false);
    assert.equal(readlinkSync(join(claudeHome, 'commands', 'today.md')), join(templates, 'commands', 'today.md'));
  });

  test('repairOnly on a fresh account touches nothing, not even the folders', () => {
    const { claudeHome, templates } = makeFixture();
    const r = runInstallSkills({ claudeHome, templatesDir: templates, repairOnly: true });
    assert.equal(r.linked.length + r.replaced.length, 0);
    assert.equal(existsSync(claudeHome), false);
  });
});
