import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import {
  activeMention,
  completeMention,
  listMentionPaths,
  matchMentions,
  mentionNote,
  parseLsFiles,
} from '../src/mentions.mjs';

const LIST = parseLsFiles(
  [
    'README.md',
    'package.json',
    'src/tui.mjs',
    'src/tui-render.mjs',
    'src/tools/read-file.mjs',
    'test/tui-render.test.mjs',
    'docs/tui.md',
  ].join('\0'),
);

describe('file mentions', () => {
  it('parseLsFiles splits NUL-separated output, drops whitespace paths, caps the count, and derives folders', () => {
    const list = parseLsFiles('a/b/c.mjs\0has space.md\0d.txt\0e.txt\0', 2);
    assert.deepEqual([...list.files], ['a/b/c.mjs', 'd.txt']);
    assert.deepEqual([...list.folders], ['a/', 'a/b/']);
    assert.deepEqual(list.entries, ['a/', 'a/b/', 'a/b/c.mjs', 'd.txt']);
  });

  it('listMentionPaths returns an empty list outside a git repository', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kodr-mentions-nogit-'));
    try {
      await writeFile(join(dir, 'a.txt'), 'x');
      // GIT_CEILING_DIRECTORIES stops git finding a repo above the temp dir.
      const saved = process.env.GIT_CEILING_DIRECTORIES;
      process.env.GIT_CEILING_DIRECTORIES = tmpdir();
      try {
        const list = await listMentionPaths(dir);
        assert.deepEqual(list.entries, []);
      } finally {
        if (saved === undefined) {
          delete process.env.GIT_CEILING_DIRECTORIES;
        } else {
          process.env.GIT_CEILING_DIRECTORIES = saved;
        }
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('listMentionPaths lists tracked and untracked files and skips ignored ones', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kodr-mentions-git-'));
    try {
      spawnSync('git', ['init', '-q'], { cwd: dir });
      await mkdir(join(dir, 'src'));
      await writeFile(join(dir, 'src', 'app.mjs'), 'x');
      await writeFile(join(dir, 'notes.md'), 'x');
      await writeFile(join(dir, 'debug.log'), 'x');
      await writeFile(join(dir, '.gitignore'), '*.log\n');
      spawnSync('git', ['add', 'src/app.mjs'], { cwd: dir });
      const list = await listMentionPaths(dir);
      assert.deepEqual([...list.files].sort(), [
        '.gitignore',
        'notes.md',
        'src/app.mjs',
      ]);
      assert.ok(list.folders.has('src/'));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('activeMention finds the @token the cursor ends, on any line, and ignores email addresses', () => {
    assert.deepEqual(activeMention('@src/tu', 7), {
      start: 0,
      query: 'src/tu',
    });
    assert.deepEqual(activeMention('fix\nsee @te', 11), {
      start: 8,
      query: 'te',
    });
    assert.deepEqual(activeMention('look @', 6), { start: 5, query: '' });
    assert.equal(activeMention('mail me@x.com', 13), null);
    assert.equal(activeMention('@src now', 3), null, 'cursor inside the token');
    assert.equal(activeMention('@src now', 8), null, 'cursor past it');
  });

  it('matchMentions ranks prefix, segment prefix, substring, then fuzzy, shallower first', () => {
    // Path prefix first, then other entries whose last segment starts "tu".
    assert.deepEqual(matchMentions(LIST, 'src/tu'), [
      'src/tui-render.mjs',
      'src/tui.mjs',
      'docs/tui.md',
      'test/tui-render.test.mjs',
    ]);
    assert.deepEqual(matchMentions(LIST, 'tui-r'), [
      'src/tui-render.mjs',
      'test/tui-render.test.mjs',
    ]);
    assert.deepEqual(matchMentions(LIST, 'render.t'), [
      'test/tui-render.test.mjs',
    ]);
    assert.deepEqual(matchMentions(LIST, 'tuiren').slice(0, 2), [
      'src/tui-render.mjs',
      'test/tui-render.test.mjs',
    ]);
    assert.deepEqual(matchMentions(LIST, 'SRC/TOOLS/'), [
      'src/tools/read-file.mjs',
    ]);
    assert.deepEqual(matchMentions(LIST, 'zzz'), []);
  });

  it('matchMentions with an empty query lists the top-level entries', () => {
    assert.deepEqual(matchMentions(LIST, '').slice(0, 5), [
      'README.md',
      'docs/',
      'package.json',
      'src/',
      'test/',
    ]);
  });

  it('completeMention inserts the first match, with a space after a file and none after a folder', () => {
    assert.deepEqual(completeMention('see @sr', 7, LIST), {
      input: 'see @src/',
      cursor: 9,
    });
    assert.deepEqual(completeMention('see @src/tui. now', 13, LIST), {
      input: 'see @src/tui.mjs now',
      cursor: 17,
    });
    assert.deepEqual(completeMention('@pack', 5, LIST), {
      input: '@package.json ',
      cursor: 14,
    });
    assert.equal(completeMention('@zzz', 4, LIST), null);
    assert.equal(completeMention('/he', 3, LIST), null);
  });

  it('mentionNote names each mentioned file and folder once, in order, and ignores unknown paths and trailing punctuation', () => {
    const note = mentionNote(
      'compare @src/tui.mjs, @src and @nope.js (see @src/tui.mjs) or me@src',
      LIST,
    );
    assert.equal(
      note,
      '\n\nPaths mentioned above, relative to the workspace (read files with read_file and folders with list_files):\n- src/tui.mjs\n- src/ (folder)',
    );
  });

  it('mentionNote returns no note when nothing known is mentioned', () => {
    assert.equal(mentionNote('plain prompt @missing', LIST), '');
  });
});
