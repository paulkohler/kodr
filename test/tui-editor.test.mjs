import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import {
  normalizeEditedText,
  parseEditorCommand,
  resolveEditor,
  runExternalEditor,
} from '../src/tui-editor.mjs';

describe('resolveEditor', () => {
  it('follows options.editor > VISUAL > EDITOR and treats an empty string option as disabled', () => {
    assert.equal(
      resolveEditor('nvim -u NONE', { VISUAL: 'code', EDITOR: 'vi' }),
      'nvim -u NONE',
    );
    assert.equal(
      resolveEditor(undefined, { VISUAL: 'code --wait', EDITOR: 'vi' }),
      'code --wait',
    );
    assert.equal(
      resolveEditor(undefined, { VISUAL: '  ', EDITOR: 'nano' }),
      'nano',
    );
    assert.equal(resolveEditor('', { VISUAL: 'code', EDITOR: 'vi' }), null);
    assert.equal(resolveEditor(undefined, {}), null);
  });
});

describe('parseEditorCommand', () => {
  it('splits plain binaries, flags, and quoted paths without a shell', () => {
    assert.deepEqual(parseEditorCommand('nvim'), { file: 'nvim', args: [] });
    assert.deepEqual(parseEditorCommand('code --wait -n'), {
      file: 'code',
      args: ['--wait', '-n'],
    });
    assert.deepEqual(
      parseEditorCommand('"/path with spaces/editor" --flag=\'a b\''),
      {
        file: '/path with spaces/editor',
        args: ['--flag=a b'],
      },
    );
    assert.equal(parseEditorCommand('   '), null);
  });
});

describe('normalizeEditedText', () => {
  it('normalizes CRLF/CR, strips one trailing newline, preserves internal newlines, and drops control characters', () => {
    assert.equal(normalizeEditedText('line 1\r\nline 2\r\n'), 'line 1\nline 2');
    assert.equal(normalizeEditedText('a\r\tb\x00\n\n'), 'a\n\tb\n');
    assert.equal(normalizeEditedText('single line'), 'single line');
  });
});

describe('runExternalEditor', () => {
  it('seeds prompt.md, reads back the edited text, and removes the temp directory', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kodr-editor-test-'));
    const script = join(dir, 'ed.mjs');
    const seenPath = join(dir, 'seen.txt');
    const tempDirPath = join(dir, 'tempdir.txt');
    await writeFile(
      script,
      `
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
const target = process.argv[2];
writeFileSync(${JSON.stringify(seenPath)}, readFileSync(target, 'utf8'));
writeFileSync(${JSON.stringify(tempDirPath)}, dirname(target));
writeFileSync(target, 'edited line 1\\r\\nedited line 2\\r\\n');
`,
    );
    try {
      const cmd = `"${process.execPath}" "${script}"`;
      const result = runExternalEditor(cmd, 'initial draft', { cwd: dir });
      assert.deepEqual(result, { text: 'edited line 1\nedited line 2' });
      const { readFileSync } = await import('node:fs');
      assert.equal(readFileSync(seenPath, 'utf8'), 'initial draft');
      const createdTempDir = readFileSync(tempDirPath, 'utf8');
      assert.equal(existsSync(createdTempDir), false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('returns an error on non-zero exit, missing binary, or oversized text while still cleaning up', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kodr-editor-err-'));
    const failScript = join(dir, 'fail.mjs');
    const tempDirPath = join(dir, 'tempdir.txt');
    await writeFile(
      failScript,
      `
import { writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
writeFileSync(${JSON.stringify(tempDirPath)}, dirname(process.argv[2]));
process.exit(3);
`,
    );
    const bigScript = join(dir, 'big.mjs');
    await writeFile(
      bigScript,
      `
import { writeFileSync } from 'node:fs';
writeFileSync(process.argv[2], '1234567890');
`,
    );
    try {
      const failed = runExternalEditor(
        `"${process.execPath}" "${failScript}"`,
        'draft',
        { cwd: dir },
      );
      assert.ok('error' in failed);
      assert.match(failed.error, /exited with status 3/);
      const { readFileSync } = await import('node:fs');
      assert.equal(existsSync(readFileSync(tempDirPath, 'utf8')), false);

      const missing = runExternalEditor('kodr-nonexistent-editor-xyz', 'draft');
      assert.ok('error' in missing);
      assert.match(missing.error, /editor failed:/);

      const oversized = runExternalEditor(
        `"${process.execPath}" "${bigScript}"`,
        '',
        { cwd: dir, maxChars: 5 },
      );
      assert.ok('error' in oversized);
      assert.match(oversized.error, /discarded \(limit 5\)/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
