import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { homedir } from 'node:os';
import { bucketFromProjectDir } from '../src/lib/project-dir.js';
import { getConfig } from '../src/lib/config.js';

const home = homedir();
const config = { ...getConfig(), extraProjectsParentDirs: [] };
const bucket = (dir: string) => bucketFromProjectDir(dir, config);

describe('bucketFromProjectDir', () => {
  test('folders under Projects take their own name', () => {
    assert.deepEqual(bucket(`${home}/Projects/scrapbook`), {
      featureKey: 'outside:projects-scrapbook',
      featureName: 'Scrapbook',
    });
    assert.deepEqual(bucket(`${home}/Projects`), { featureKey: 'outside:projects-root', featureName: 'Projects (root)' });
    assert.deepEqual(bucket(home), { featureKey: 'outside:home', featureName: 'Home' });
  });

  test("Claude Code scratchpads are one bucket, not a project each", () => {
    const scratch = { featureKey: 'outside:scratch', featureName: 'Scratch folders' };
    for (const dir of [
      '/private/tmp/claude-501/s/123456789012/scratchpad',
      '/private/tmp/claude-501/s/123456789012/scratchpad/notes',
      '/private/tmp/claude-501/.Users/someone/Projects/app/3d7dc548/a5fb/4cc7/ba39/30a579865b0b/scratchpad',
      '/tmp/claude-501/x/scratchpad/validate',
      `${home}/work/scratchpad/outside`,
    ]) {
      assert.deepEqual(bucket(dir), scratch, dir);
    }
  });

  test('system temp folders are scratch too', () => {
    for (const dir of ['/private/tmp', '/tmp', '/tmp/build-1', '/private/var/folders/m8/abc/T/tmp/Lr72zin9YH', '/var/folders/x/T']) {
      assert.equal(bucket(dir).featureKey, 'outside:scratch', dir);
    }
  });

  test('a worktree folder belongs to the project it was made from', () => {
    assert.deepEqual(bucket(`${home}/Projects/my-app/.worktrees/agent/1`), {
      featureKey: 'outside:projects-my-app',
      featureName: 'My App',
    });
    assert.deepEqual(bucket(`${home}/Projects/my-app/.claude/worktrees/fix-thing`), {
      featureKey: 'outside:projects-my-app',
      featureName: 'My App',
    });
  });

  test('names that merely contain the words stay projects', () => {
    assert.equal(bucket(`${home}/Projects/scratchpad-app`).featureKey, 'outside:projects-scratchpad-app');
    assert.equal(bucket(`${home}/Projects/tmp-tools`).featureKey, 'outside:projects-tmp-tools');
    assert.equal(bucket('/opt/tmp-thing').featureKey, 'outside:opt-tmp-thing');
  });
});

test('the filesystem root keeps its own bucket', () => {
  assert.deepEqual(bucketFromProjectDir('/', { ...getConfig(), extraProjectsParentDirs: [] }), { featureKey: 'outside:root', featureName: '/' });
});
