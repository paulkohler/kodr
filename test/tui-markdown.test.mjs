import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { codeBlocks } from '../src/tui-copy.mjs';
import {
  createMarkdownRenderer,
  renderMarkdownLines,
} from '../src/tui-markdown.mjs';

// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping ANSI SGR escapes requires the ESC control char
const ANSI = /\x1b\[[0-9;]*m/g;
const plain = (line) => line.replace(ANSI, '');

describe('tui markdown (fence-aware)', () => {
  it('renders fenced code blocks verbatim without applying heading, bullet, or inline Markdown rules', () => {
    const lines = [
      '# Title',
      '```py',
      '# a python comment',
      '- not a bullet',
      '*not italic* and **not bold**',
      'x = `backtick` + a_b_c',
      '```',
      '- real bullet',
    ];
    const rendered = renderMarkdownLines(lines);
    assert.ok(rendered[0].includes('\x1b[1m'), 'heading outside fence');
    assert.equal(plain(rendered[1]), '  ┌─ py · #1');
    assert.equal(plain(rendered[2]), '  │ # a python comment');
    assert.ok(!rendered[2].includes('\x1b[1m'), 'comment is not bold heading');
    assert.equal(plain(rendered[3]), '  │ - not a bullet');
    assert.ok(!rendered[3].includes('•'), 'dash inside fence is not bullet');
    assert.equal(plain(rendered[4]), '  │ *not italic* and **not bold**');
    assert.ok(!rendered[4].includes('\x1b[3m'), 'stars inside fence untouched');
    assert.equal(plain(rendered[5]), '  │ x = `backtick` + a_b_c');
    assert.ok(!rendered[5].includes('\x1b[36m'), 'backticks untouched');
    assert.equal(plain(rendered[6]), '  └─');
    assert.ok(rendered[7].includes('•') && rendered[7].includes('real bullet'));
  });

  it('numbers blocks sequentially with optional language tags and closes with a footer line', () => {
    const lines = [
      '```sh title="run"',
      'npm test',
      '```',
      '```',
      'plain',
      '```',
    ];
    const rendered = renderMarkdownLines(lines).map(plain);
    assert.deepEqual(rendered, [
      '  ┌─ sh · #1',
      '  │ npm test',
      '  └─',
      '  ┌─ #2',
      '  │ plain',
      '  └─',
    ]);
  });

  it('handles tilde fences, indented fences, nested fences, and unclosed streaming fences identically to codeBlocks', () => {
    const text = [
      '  ~~~~md',
      '  # nested heading',
      '  ```js',
      '  const x = 1;',
      '  ```',
      '  ~~~~',
      '````ts',
      'const y = `hi`;',
    ].join('\n');
    const rendered = renderMarkdownLines(text.split('\n')).map(plain);
    assert.deepEqual(rendered, [
      '  ┌─ md · #1',
      '  │ # nested heading',
      '  │ ```js',
      '  │ const x = 1;',
      '  │ ```',
      '  └─',
      '  ┌─ ts · #2',
      '  │ const y = `hi`;',
    ]);
    assert.deepEqual(codeBlocks(text), [
      '# nested heading\n```js\nconst x = 1;\n```',
      'const y = `hi`;',
    ]);
  });

  it('resumes normal Markdown rendering after a closing fence', () => {
    const renderLine = createMarkdownRenderer();
    const out = ['```js', 'const a = 1;', '```', 'Now **done**.'].map((l) =>
      renderLine(l),
    );
    assert.equal(plain(out[0]), '  ┌─ js · #1');
    assert.equal(plain(out[1]), '  │ const a = 1;');
    assert.equal(plain(out[2]), '  └─');
    assert.ok(out[3].includes('\x1b[1m') && plain(out[3]) === 'Now done.');
  });
});
