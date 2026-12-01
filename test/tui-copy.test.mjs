import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import {
  codeBlocks,
  copyChoice,
  copySequence,
  defaultClipboardCommand,
  lastAnswer,
  pipeToCommand,
} from '../src/tui-copy.mjs';

const ANSWER = [
  'Run this:',
  '',
  '```sh',
  'npm test',
  '```',
  '',
  'Then:',
  '',
  '  ~~~~js',
  '  const a = 1;',
  '    nested();',
  '  ```',
  '  ~~~~',
  'Done.',
].join('\n');

describe('tui copy', () => {
  it('lastAnswer is the newest assistant text, skipping tool-call-only messages and image parts', () => {
    const messages = [
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'first answer' },
      { role: 'user', content: 'again' },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'second ' },
          { type: 'image_url', image_url: { url: 'data:' } },
          { type: 'text', text: 'answer' },
        ],
      },
      {
        role: 'assistant',
        content: '',
        tool_calls: [{ id: 'c1', function: { name: 'x' } }],
      },
      { role: 'tool', tool_call_id: 'c1', content: 'tool text' },
    ];
    assert.equal(lastAnswer(messages), 'second answer');
    assert.equal(lastAnswer([{ role: 'user', content: 'only' }]), '');
    assert.equal(lastAnswer([]), '');
  });

  it('codeBlocks finds ``` and ~~~ blocks, keeps their lines without fences, and runs an unclosed one to the end', () => {
    assert.deepEqual(codeBlocks(ANSWER), [
      'npm test',
      'const a = 1;\n  nested();\n```',
    ]);
    assert.deepEqual(codeBlocks('text\n```\nopen\nstill open'), [
      'open\nstill open',
    ]);
    assert.deepEqual(codeBlocks('```\n```'), ['']);
    assert.deepEqual(codeBlocks('no code here'), []);
  });

  it('copyChoice picks the answer or the nth block and explains a bad number or an empty conversation', () => {
    const messages = [{ role: 'assistant', content: ANSWER }];
    assert.deepEqual(copyChoice(messages, ''), {
      text: ANSWER,
      label: 'the last answer',
      blocks: 2,
    });
    assert.deepEqual(copyChoice(messages, '1'), {
      text: 'npm test',
      label: 'code block 1',
      blocks: 0,
    });
    for (const bad of ['0', '3', 'x', '1.5']) {
      assert.deepEqual(copyChoice(messages, bad), {
        error: 'usage: /copy · /copy <n> (the last answer has 2 code blocks)',
      });
    }
    assert.deepEqual(
      copyChoice([{ role: 'assistant', content: 'plain' }], '1'),
      {
        error: 'usage: /copy · /copy <n> (the last answer has no code blocks)',
      },
    );
    assert.deepEqual(copyChoice([], ''), {
      error: 'nothing to copy yet: no answer in this conversation',
    });
  });

  it('copySequence base64-encodes UTF-8 text into OSC 52', () => {
    const sequence = copySequence('héllo → ✓\n');
    assert.ok(sequence.startsWith('\x1b]52;c;'));
    assert.ok(sequence.endsWith('\x07'));
    const encoded = sequence.slice(7, -1);
    assert.match(encoded, /^[A-Za-z0-9+/=]+$/);
    assert.equal(
      Buffer.from(encoded, 'base64').toString('utf8'),
      'héllo → ✓\n',
    );
  });

  it('defaultClipboardCommand picks pbcopy, wl-copy, xclip, or none', () => {
    assert.equal(defaultClipboardCommand('darwin', {}), 'pbcopy');
    assert.equal(
      defaultClipboardCommand('linux', { WAYLAND_DISPLAY: 'wayland-0' }),
      'wl-copy',
    );
    assert.equal(
      defaultClipboardCommand('linux', { DISPLAY: ':0' }),
      'xclip -selection clipboard',
    );
    assert.equal(defaultClipboardCommand('linux', {}), '');
  });

  it('pipeToCommand passes the text to the command, and reports a failing or slow command', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kodr-copy-'));
    try {
      assert.deepEqual(
        await pipeToCommand('cat > clip.txt', 'a\nb ✓', { cwd: dir }),
        { ok: true },
      );
      assert.equal(await readFile(join(dir, 'clip.txt'), 'utf8'), 'a\nb ✓');
      assert.deepEqual(await pipeToCommand('exit 3', 'x'), {
        error: 'exited 3',
      });
      assert.deepEqual(
        await pipeToCommand('exec sleep 5', 'x', { timeoutMs: 100 }),
        {
          error: 'timed out after 100ms',
        },
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
