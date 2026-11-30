import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import {
  formatTurnChanges,
  snapshotTurn,
  turnChanges,
} from '../src/turn-changes.mjs';

const SGR = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g');
const plain = (text) => text.replace(SGR, '');

function git(cwd, ...args) {
  const result = spawnSync(
    'git',
    ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', ...args],
    { cwd, encoding: 'utf8' },
  );
  assert.equal(result.status, 0, result.stderr);
}

async function repo() {
  const dir = await mkdtemp(join(tmpdir(), 'kodr-turn-changes-'));
  git(dir, 'init', '-q');
  await writeFile(join(dir, 'a.txt'), 'one\ntwo\nthree\n');
  await writeFile(join(dir, 'b.txt'), 'keep\n');
  await writeFile(join(dir, '.gitignore'), '*.log\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'init');
  return dir;
}

describe('turn changes', () => {
  it('formatTurnChanges lists files with added and removed counts, marks new and binary files, and caps the list', () => {
    const line = formatTurnChanges(
      [
        { path: 'src/a.mjs', added: 10, removed: 1 },
        { path: 'img.png', binary: true },
        { path: 'notes.md', added: 5, isNew: true },
        { path: 'scratch.txt' },
      ],
      3,
    );
    assert.equal(
      plain(line),
      'changed src/a.mjs +10 −1 · img.png binary · notes.md +5 new · +1 more',
    );
    assert.ok(line.includes('\x1b[32m+10\x1b[0m'), 'added is green');
    assert.ok(line.includes('\x1b[31m−1\x1b[0m'), 'removed is red');
  });

  it('formatTurnChanges returns nothing when no file changed', () => {
    assert.equal(formatTurnChanges([]), '');
  });

  it("turnChanges counts a turn's edits to tracked files against the snapshot, not changes from before the turn", async () => {
    const dir = await repo();
    try {
      // Already changed before the turn: a.txt gains a line.
      await writeFile(join(dir, 'a.txt'), 'one\ntwo\nthree\nfour\n');
      const snapshot = await snapshotTurn(dir);
      assert.ok(snapshot);
      // The turn: rewrite a line of a.txt and leave b.txt alone.
      await writeFile(join(dir, 'a.txt'), 'one\nTWO\nthree\nfour\n');
      const changes = await turnChanges(dir, snapshot, ['./a.txt']);
      assert.deepEqual(changes, [{ path: 'a.txt', added: 1, removed: 1 }]);
      // Snapshotting changed nothing: no stash entry, the edit is still there.
      const list = spawnSync('git', ['stash', 'list'], {
        cwd: dir,
        encoding: 'utf8',
      });
      assert.equal(list.stdout, '');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('turnChanges lists new untracked files with their line counts and leaves unchanged rewrites and .kodr/ out', async () => {
    const dir = await repo();
    try {
      await writeFile(join(dir, 'old-untracked.txt'), 'x\n');
      const snapshot = await snapshotTurn(dir);
      await writeFile(join(dir, 'notes.md'), 'a\nb\nc');
      await writeFile(join(dir, 'blob.bin'), Buffer.from([1, 0, 2]));
      await writeFile(join(dir, 'debug.log'), 'ignored\n');
      await writeFile(join(dir, 'b.txt'), 'keep\n'); // same content
      await mkdir(join(dir, '.kodr', 'runs'), { recursive: true });
      await writeFile(join(dir, '.kodr', 'runs', 'r.json'), '{}\n');
      await writeFile(join(dir, 'old-untracked.txt'), 'y\n');
      const changes = await turnChanges(dir, snapshot, [
        'b.txt',
        'old-untracked.txt',
        'notes.md',
        '../outside.txt',
      ]);
      assert.deepEqual(changes, [
        { path: 'blob.bin', isNew: true, binary: true },
        { path: 'notes.md', isNew: true, added: 3 },
        { path: 'old-untracked.txt' },
      ]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('turnChanges falls back to filesChanged names outside a git repository', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kodr-turn-changes-nogit-'));
    const saved = process.env.GIT_CEILING_DIRECTORIES;
    process.env.GIT_CEILING_DIRECTORIES = tmpdir();
    try {
      const snapshot = await snapshotTurn(dir);
      assert.equal(snapshot, null);
      const changes = await turnChanges(dir, snapshot, [
        'z.txt',
        `${dir}/a.txt`,
        'z.txt',
      ]);
      assert.deepEqual(changes, [{ path: 'a.txt' }, { path: 'z.txt' }]);
    } finally {
      if (saved === undefined) {
        delete process.env.GIT_CEILING_DIRECTORIES;
      } else {
        process.env.GIT_CEILING_DIRECTORIES = saved;
      }
      await rm(dir, { recursive: true, force: true });
    }
  });
});
