import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { snapshotTurn, turnChanges } from '../src/turn-changes.mjs';
import { applyUndo, planUndo, undoNote } from '../src/turn-undo.mjs';

function git(cwd, ...args) {
  const result = spawnSync(
    'git',
    ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', ...args],
    { cwd, encoding: 'utf8' },
  );
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

async function repo() {
  const dir = await mkdtemp(join(tmpdir(), 'kodr-turn-undo-'));
  git(dir, 'init', '-q');
  await writeFile(join(dir, 'a.txt'), 'one\ntwo\n');
  await writeFile(join(dir, 'gone.txt'), 'keep me\n');
  await writeFile(join(dir, 'b c.txt'), 'spaced\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'init');
  return dir;
}

async function exists(path) {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

describe('turn undo', () => {
  it('planUndo restores files from the snapshot, deletes files the turn created, and keeps files that were untracked before the turn', async () => {
    const dir = await repo();
    try {
      await writeFile(join(dir, 'mine.txt'), 'the user wrote this\n');
      const snapshot = await snapshotTurn(dir);
      assert.ok(snapshot);
      await writeFile(join(dir, 'a.txt'), 'ONE\ntwo\n');
      await rm(join(dir, 'gone.txt'));
      await writeFile(join(dir, 'new.txt'), 'fresh\n');
      await writeFile(join(dir, 'mine.txt'), 'the model rewrote this\n');
      const changes = await turnChanges(dir, snapshot, ['mine.txt']);
      const plan = await planUndo(dir, snapshot, changes);
      assert.deepEqual(plan, {
        restore: ['a.txt', 'gone.txt'],
        remove: ['new.txt'],
        keep: ['mine.txt'],
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('applyUndo restores edited and deleted tracked files and deletes created ones without touching the index or commits', async () => {
    const dir = await repo();
    try {
      // Uncommitted work from before the turn is what undo goes back to.
      await writeFile(join(dir, 'a.txt'), 'one\ntwo\nmine\n');
      const snapshot = await snapshotTurn(dir);
      assert.ok(snapshot);
      await writeFile(join(dir, 'a.txt'), 'model\n');
      await writeFile(join(dir, 'b c.txt'), 'model\n');
      await rm(join(dir, 'gone.txt'));
      await writeFile(join(dir, 'new.txt'), 'fresh\n');
      git(dir, 'add', 'new.txt');
      git(dir, 'commit', '-q', '-m', 'the turn committed');
      const head = git(dir, 'rev-parse', 'HEAD');
      const changes = await turnChanges(dir, snapshot);
      const plan = await planUndo(dir, snapshot, changes);
      assert.ok(plan);
      const done = await applyUndo(dir, snapshot, plan);
      assert.deepEqual(done, {
        restored: ['a.txt', 'b c.txt', 'gone.txt'],
        removed: ['new.txt'],
        failed: [],
      });
      assert.equal(
        await readFile(join(dir, 'a.txt'), 'utf8'),
        'one\ntwo\nmine\n',
      );
      assert.equal(await readFile(join(dir, 'b c.txt'), 'utf8'), 'spaced\n');
      assert.equal(await readFile(join(dir, 'gone.txt'), 'utf8'), 'keep me\n');
      assert.equal(await exists(join(dir, 'new.txt')), false);
      assert.equal(git(dir, 'rev-parse', 'HEAD'), head, 'the commit stays');
      assert.match(
        git(dir, 'diff', '--cached', '--name-only'),
        /^$/,
        'nothing newly staged',
      );
      assert.deepEqual(await turnChanges(dir, snapshot), []);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('undoNote tells the model what was restored and deleted', () => {
    const note = undoNote({ restored: ['a.txt'], removed: ['new.txt'] });
    assert.match(note, /undid the file changes of your previous turn/);
    assert.match(note, /restored to their content before that turn: a\.txt/);
    assert.match(note, /deleted \(that turn created them\): new\.txt/);
    assert.equal(undoNote({ restored: [], removed: [] }), '');
  });
});
