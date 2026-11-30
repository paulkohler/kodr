import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  parseShellLine,
  shellNote,
  shellOutputLines,
  shellResultLines,
} from '../src/tui-shell.mjs';

describe('tui shell commands', () => {
  it('parseShellLine returns the command for a leading ! or !!, whether it is shared, an empty command for a bare one, and null otherwise', () => {
    const shared = (command) => ({ command, shared: true });
    assert.deepEqual(parseShellLine('!git status'), shared('git status'));
    assert.deepEqual(parseShellLine('!  ls -la  '), shared('ls -la'));
    assert.deepEqual(
      parseShellLine('!echo a\necho b'),
      shared('echo a\necho b'),
    );
    assert.deepEqual(parseShellLine('!!cat .env'), {
      command: 'cat .env',
      shared: false,
    });
    assert.deepEqual(parseShellLine('!'), shared(''));
    assert.deepEqual(parseShellLine('!!  '), { command: '', shared: false });
    assert.equal(parseShellLine('fix this!'), null);
    assert.equal(parseShellLine('/help'), null);
  });

  it('shellNote formats each command with its exit code and output in a fence, and returns nothing for no commands', () => {
    assert.equal(shellNote([]), '');
    const note = shellNote([
      {
        command: 'npm test',
        result: { stdout: 'ran 3\n', stderr: 'boom ```x```\n', exitCode: 1 },
      },
      { command: 'true', result: { stdout: '', stderr: '', exitCode: 0 } },
    ]);
    assert.equal(
      note,
      [
        '',
        '',
        'Shell commands the user ran in the workspace before this message (you did not run them):',
        '',
        '$ npm test',
        'exit 1',
        '````',
        'ran 3',
        'boom ```x```',
        '````',
        '',
        '$ true',
        '(no output)',
      ].join('\n'),
    );
  });

  it('shellNote spends the budget newest first, keeping the end of each output', () => {
    const held = [
      {
        command: 'old',
        result: { stdout: 'a'.repeat(50), stderr: '', exitCode: 0 },
      },
      {
        command: 'mid',
        result: { stdout: `${'x'.repeat(10)}TAIL`, stderr: '', exitCode: 0 },
      },
      {
        command: 'new',
        result: { stdout: 'n'.repeat(6), stderr: '', exitCode: 0 },
      },
    ];
    const note = shellNote(held, 10);
    assert.match(note, /\$ new\n```\nnnnnnn\n```/);
    assert.match(note, /\$ mid\n```\n\[10 earlier characters cut\]\nTAIL\n```/);
    assert.match(note, /\$ old\n\(output left out: 50 characters\)/);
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
