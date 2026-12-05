import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { mentionNote } from '../src/mentions.mjs';
import { planNote, planOffNote } from '../src/tui-plan.mjs';
import {
  conversationLines,
  conversationListLine,
  listConversations,
  typedPrompt,
} from '../src/tui-resume.mjs';
import { shellNote } from '../src/tui-shell.mjs';
import { undoNote } from '../src/turn-undo.mjs';

const SGR = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g');
const plain = (text) => text.replace(SGR, '');

const callMessage = (id, name, args) => ({
  role: 'assistant',
  content: '',
  tool_calls: [
    {
      id,
      type: 'function',
      function: { name, arguments: JSON.stringify(args) },
    },
  ],
});

describe('tui resume', () => {
  it("conversationLines echoes prompts without kodr's notes, renders answers, and rebuilds tool calls with their details", () => {
    const sent =
      'fix @src/a.mjs\nplease' +
      mentionNote('fix @src/a.mjs', {
        entries: ['src/a.mjs'],
        files: new Set(['src/a.mjs']),
        folders: new Set(),
      }) +
      undoNote({ restored: ['a.txt'], removed: [] }) +
      shellNote([
        {
          command: 'ls',
          result: { stdout: 'a\n', stderr: '', exitCode: 0 },
        },
      ]);
    assert.match(sent, /Paths mentioned above/, 'the note is really there');
    const lines = conversationLines([
      { role: 'user', content: sent },
      {
        ...callMessage('c1', 'run_command', { command: 'npm test' }),
        reasoning: 'secret thoughts',
      },
      {
        role: 'tool',
        tool_call_id: 'c1',
        content: JSON.stringify({ stdout: 'ok 1\n', stderr: '', exitCode: 0 }),
      },
      callMessage('c2', 'read_file', { path: 'a.txt' }),
      { role: 'tool', tool_call_id: 'c2', content: 'line one\nline two\n' },
      callMessage('c3', 'view_image', { path: 'x.png' }),
      { role: 'tool', tool_call_id: 'c3', content: '{"viewing":"x.png"}' },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Image x.png:' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,' } },
        ],
      },
      { role: 'assistant', content: 'All **green**.' },
    ]);
    const text = lines.map((entry) => plain(entry.line));
    assert.deepEqual(text.slice(0, 2), ['› fix @src/a.mjs', '  please']);
    assert.ok(!text.join('\n').includes('Shell commands'));
    assert.ok(!text.join('\n').includes('undid'));
    assert.ok(!text.join('\n').includes('secret thoughts'));
    assert.ok(!text.join('\n').includes('Image x.png'), 'no image prompt');
    assert.match(text[2], /tool run_command/);
    assert.match(text[3], /-> ok/);
    assert.match(plain(lines[3].details.join('\n')), /│ ok 1/);
    assert.match(plain(lines[5].details.join('\n')), /│ line two/);
    assert.equal(text.at(-1), 'All green.');
    assert.ok(lines.at(-1).line.includes('\x1b[1m'), 'rendered as Markdown');
  });

  it('conversationLines renders fenced code blocks in resumed assistant messages verbatim with block numbers', () => {
    const lines = conversationLines([
      {
        role: 'assistant',
        content: 'Here:\n```py\n# keep hash\n- keep dash\n```',
      },
    ]);
    assert.deepEqual(
      lines.map((entry) => plain(entry.line)),
      ['Here:', '  ┌─ py · #1', '  │ # keep hash', '  │ - keep dash', '  └─'],
    );
  });

  it('typedPrompt leaves the plan-mode notes off', () => {
    assert.equal(
      typedPrompt(`how should we split it?${planNote()}`),
      'how should we split it?',
    );
    assert.equal(typedPrompt(`go ahead${planOffNote()}`), 'go ahead');
  });

  it('conversationLines draws only the newest messages past the limit', () => {
    const messages = [];
    for (let i = 1; i <= 5; i += 1) {
      messages.push({ role: 'user', content: `prompt ${i}` });
    }
    const lines = conversationLines(messages, { maxMessages: 2 });
    assert.deepEqual(
      lines.map((entry) => plain(entry.line)),
      ['… 3 earlier messages not shown', '› prompt 4', '› prompt 5'],
    );
  });

  it('listConversations lists each conversation once at its newest record, newest first, and skips unreadable records', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kodr-resume-'));
    try {
      const system = { role: 'system', content: 'sys' };
      const a1 = [
        { role: 'user', content: 'first task' },
        { role: 'assistant', content: 'done' },
      ];
      const a2 = [
        ...a1,
        { role: 'user', content: 'follow up' },
        { role: 'assistant', content: 'also done' },
      ];
      const b = [{ role: 'user', content: 'other task' }];
      const save = (name, timestamp, messages) =>
        writeFile(
          join(dir, name),
          JSON.stringify({ timestamp, messages: [system, ...messages] }),
        );
      await save(
        '2026-11-01T10-00-00-000Z-aaaaaaaa.json',
        '2026-11-01T10:00:00Z',
        a1,
      );
      await save(
        '2026-11-01T10-05-00-000Z-bbbbbbbb.json',
        '2026-11-01T10:05:00Z',
        a2,
      );
      await save(
        '2026-11-02T09-00-00-000Z-cccccccc.json',
        '2026-11-02T09:00:00Z',
        b,
      );
      await writeFile(join(dir, '2026-11-03T09-00-00-000Z-dddddddd.json'), '{');
      await writeFile(join(dir, 'notes.json'), '{}');
      const list = await listConversations(dir);
      assert.deepEqual(
        list.map((c) => [c.firstPrompt, c.lastPrompt, c.count]),
        [
          ['other task', 'other task', 1],
          ['first task', 'follow up', 4],
        ],
      );
      assert.match(
        plain(conversationListLine(list[1], 2)),
        /^ {2}2 {2}2026-11-01 \d\d:\d\d · 4 messages · first task → follow up$/,
      );
      assert.deepEqual(await listConversations(dir, { maxListed: 1 }), [
        list[0],
      ]);
      assert.deepEqual(await listConversations(join(dir, 'missing')), []);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
