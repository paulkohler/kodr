import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { toolDetailLines } from '../src/tui-tool-output.mjs';

const SGR = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g');
const plain = (lines) => lines.map((line) => line.replace(SGR, ''));
const GUTTER = '    │ ';

describe('tui tool output', () => {
  it('toolDetailLines gives command output, file contents, written content, edits, file lists, search matches, and JSON for other tools, and nothing for an error', () => {
    const detail = (name, args, result) =>
      plain(toolDetailLines(name, args, result)).map((line) =>
        line.replace(GUTTER, ''),
      );
    assert.deepEqual(
      detail(
        'run_command',
        { command: 'npm test' },
        {
          stdout: 'ok 1\nok 2\n',
          stderr: 'warn\n',
          exitCode: 1,
        },
      ),
      ['ok 1', 'ok 2', 'warn'],
    );
    assert.deepEqual(detail('read_file', { path: 'a' }, { content: 'x\ny' }), [
      'x',
      'y',
    ]);
    assert.deepEqual(
      detail('write_file', { path: 'a', content: 'new\n' }, { written: true }),
      ['new'],
    );
    assert.deepEqual(
      detail('edit_file', { old_string: 'a\nb', new_string: 'c' }, {}),
      ['- a', '- b', '+ c'],
    );
    assert.deepEqual(detail('list_files', {}, { files: ['src/', 'a.md'] }), [
      'src/',
      'a.md',
    ]);
    assert.deepEqual(
      detail(
        'search',
        {},
        { matches: [{ file: 'a.mjs', line: 3, text: 'hit' }] },
      ),
      ['a.mjs:3: hit'],
    );
    assert.deepEqual(detail('load_skill', {}, { name: 'x' }), [
      '{',
      '  "name": "x"',
      '}',
    ]);
    assert.deepEqual(detail('view_image', {}, { image: { data: 'AAAA' } }), []);
    assert.deepEqual(detail('run_command', {}, { error: 'boom' }), []);
    const raw = toolDetailLines('read_file', {}, { content: 'x' });
    assert.ok(raw[0].startsWith('\x1b[2m    │\x1b[0m '), 'a dim gutter');
    const edit = toolDetailLines(
      'edit_file',
      { old_string: 'a', new_string: 'b' },
      {},
    );
    assert.ok(edit[0].includes('\x1b[31m-'), 'removed lines are red');
    assert.ok(edit[1].includes('\x1b[32m+'), 'added lines are green');
  });

  it('toolDetailLines cleans escapes and keeps the head and tail of long output', () => {
    const esc = String.fromCharCode(27);
    const lines = toolDetailLines(
      'run_command',
      {},
      { stdout: `${esc}[31mred${esc}[0m\x07\n`, stderr: '', exitCode: 0 },
    );
    assert.deepEqual(plain(lines), [`${GUTTER}red`]);

    const long = Array.from({ length: 10 }, (_, i) => `l${i}`).join('\n');
    assert.deepEqual(
      plain(toolDetailLines('read_file', {}, { content: long }, 4)).map(
        (line) => line.replace(GUTTER, ''),
      ),
      ['l0', 'l1', '… 6 lines hidden …', 'l8', 'l9'],
    );
  });
});
