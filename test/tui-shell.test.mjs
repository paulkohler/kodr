import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  parseShellLine,
  shellOutputLines,
  shellResultLines,
} from '../src/tui-shell.mjs';

describe('tui shell commands', () => {
  it('parseShellLine returns the command for a leading !, an empty command for a bare !, and null otherwise', () => {
    assert.equal(parseShellLine('!git status'), 'git status');
    assert.equal(parseShellLine('!  ls -la  '), 'ls -la');
    assert.equal(parseShellLine('!echo a\necho b'), 'echo a\necho b');
    assert.equal(parseShellLine('!'), '');
    assert.equal(parseShellLine('!   '), '');
    assert.equal(parseShellLine('fix this!'), null);
    assert.equal(parseShellLine('/help'), null);
  });

  it('shellOutputLines strips control characters and escapes, keeps the text after a carriage return, expands tabs, and drops the trailing newline', () => {
    const esc = String.fromCharCode(27);
    const output = [
      `${esc}[31mred${esc}[0m plain`,
      'progress 10%\rprogress 100%',
      'crlf line\r',
      'a\tb',
      `bell\u0007 ${esc}]0;title\u0007after`,
      `nul\u0000byte`,
      '',
    ].join('\n');
    assert.deepEqual(shellOutputLines(output), [
      'red plain',
      'progress 100%',
      'crlf line',
      'a       b',
      'bell after',
      'nulbyte',
    ]);
    assert.deepEqual(shellOutputLines(''), []);
    assert.deepEqual(shellOutputLines('one\n\nthree'), ['one', '', 'three']);
  });

  it('shellResultLines shows stdout, stderr, the exit code when it is not 0, and (no output) for a silent success', () => {
    const sgr = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g');
    const plain = (lines) => lines.map((line) => line.replace(sgr, ''));
    assert.deepEqual(
      plain(
        shellResultLines({ stdout: 'out\n', stderr: 'err\n', exitCode: 2 }),
      ),
      ['out', 'err', 'note exit 2'],
    );
    assert.deepEqual(
      plain(shellResultLines({ stdout: 'ok\n', stderr: '', exitCode: 0 })),
      ['ok'],
    );
    assert.deepEqual(
      plain(shellResultLines({ stdout: '', stderr: '', exitCode: 0 })),
      ['(no output)'],
    );
  });
});
