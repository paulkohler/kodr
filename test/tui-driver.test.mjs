/**
 * In-process driver test for the TUI (see specs/tui.yaml). Instead of spawning
 * `kodr tui` in a real PTY (which would need an external tool CI doesn't have),
 * runTui takes injected stdin/stdout streams: we write keystrokes into a fake
 * stdin and read the rendered frames out of a fake stdout. This exercises the
 * real input loop -- keypress decoding, command dispatch, and the render
 * pipeline -- deterministically and with no network. It only drives commands
 * that never call run() (/help, autocomplete, /quit, Ctrl-C), so no model.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { describe, it } from 'node:test';

import { runTui, settleWithin } from '../src/tui.mjs';
import {
  ALT_SCROLL_OFF,
  ALT_SCROLL_ON,
  FOCUS_OFF,
  FOCUS_ON,
  KEYS_OFF,
  KEYS_ON,
  MOUSE_OFF,
  MOUSE_ON,
  PASTE_OFF,
  PASTE_ON,
} from '../src/tui-input.mjs';

const TEARDOWN = `${MOUSE_OFF}${ALT_SCROLL_OFF}${PASTE_OFF}${KEYS_OFF}${FOCUS_OFF}\x1b[?25h\x1b[r\x1b[?1049l`;

/**
 * A fake stdin/stdout pair: write keystrokes to `stdin`, read rendered text via
 * text(). A non-TTY stream still decodes keypresses; runTui just skips the
 * raw-mode call, and draw() falls back to its default 24x80 dimensions -- both
 * deterministic.
 */
function makeIo() {
  const stdin = new PassThrough();
  const chunks = [];
  const stdout = new Writable({
    write(chunk, _enc, cb) {
      chunks.push(chunk.toString('utf8'));
      cb();
    },
  });
  return {
    stdin,
    stdout,
    text: () => stripAnsi(chunks.join('')),
    frame: () => stripAnsi(chunks.at(-1) || ''),
    raw: () => chunks.join(''),
  };
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping CSI (color + cursor) escapes needs the ESC control char
const CSI = /\x1b\[[0-9;?]*[a-zA-Z]/g;

/** Drop ANSI control sequences so assertions see plain rendered text. */
function stripAnsi(str) {
  return str.replace(CSI, '');
}

/**
 * Resolve once `predicate()` holds (frames render on a ~16ms debounce).
 * @param {() => boolean} predicate
 * @param {number} [timeoutMs]
 * @returns {Promise<void>}
 */
function waitFor(predicate, timeoutMs = 2000) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const timer = setInterval(() => {
      if (predicate()) {
        clearInterval(timer);
        resolve();
      } else if (Date.now() - started > timeoutMs) {
        clearInterval(timer);
        reject(new Error('timed out waiting for TUI output'));
      }
    }, 5);
  });
}

// History off: these tests run in the repo, and submitting /help would
// otherwise write .kodr/prompt-history.json there.
const baseOptions = {
  provider: 'lmstudio',
  model: 'test-model',
  cwd: '.',
  promptHistoryMax: 0,
};

describe('tui driver (in-process)', () => {
  it('scrolls with the wheel and keyboard without changing the draft, then restores mouse modes', async (t) => {
    const io = makeIo();
    Object.assign(io.stdout, { rows: 14, columns: 80 });
    const done = runTui('/help', {
      ...baseOptions,
      stdin: io.stdin,
      stdout: io.stdout,
      wheelScrollLines: 2,
      mouse: true,
    });
    t.after(() => io.stdin.write('\x03\x03'));
    await waitFor(() => io.frame().includes('/quit'));
    assert.ok(io.raw().includes(MOUSE_ON));
    io.stdin.write('draft');
    io.stdin.write('\x1b[<64;');
    io.stdin.write('5;5M');
    await waitFor(() => io.frame().includes('2 lines below'));
    assert.match(io.frame(), /draft/);
    assert.doesNotMatch(io.frame(), /64;5;5M/);
    io.stdin.write('\x1b[<65;5;5M');
    await waitFor(() => !io.frame().includes('lines below'));
    io.stdin.write(`\x1b[M${String.fromCharCode(96, 37, 37)}`);
    await waitFor(() => io.frame().includes('2 lines below'));
    io.stdin.write('\x1b[5~');
    await waitFor(() => io.frame().includes('/plan —'));
    io.stdin.write('\x1b[1;5F');
    await waitFor(() => !io.frame().includes('lines below'));
    io.stdin.write('\x1b[1;5H');
    await waitFor(() => io.frame().includes('lines below'));
    io.stdin.write('\x1b[6~\x1b[6~\x1b[6~');
    await waitFor(() => !io.frame().includes('lines below'));
    // Ordinary Home/End still edit input, including after mouse navigation.
    io.stdin.write('\x1b[H!\x1b[F?');
    await waitFor(() => io.frame().includes('!draft?'));
    io.stdin.write('\x03\x03extra bytes after quit');
    await done;
    assert.ok(io.raw().endsWith(TEARDOWN));
    assert.equal(io.stdin.listenerCount('data'), 0);
    const final = io.raw();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(io.raw(), final);
  });

  it('disables mouse reporting on fatal and signal cleanup with a pending redraw', () => {
    for (const action of [
      "throw new Error('test fatal')",
      "process.emit('SIGTERM')",
    ]) {
      const result = spawnSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `
        import { PassThrough } from 'node:stream';
        import { runTui } from './src/tui.mjs';
        runTui('/help', { stdin: new PassThrough(), stdout: process.stdout, mouse: true, promptHistoryMax: 0 });
        ${action};
      `,
        ],
        { cwd: process.cwd(), encoding: 'utf8', timeout: 5000 },
      );
      assert.ok(result.status === 1 || result.status === 143, result.stderr);
      assert.ok(result.stdout.includes(MOUSE_ON));
      assert.ok(result.stdout.endsWith(TEARDOWN));
    }
  });

  it('mouse capture is off and alternate-scroll is on at entry, so terminal selection works by default', async () => {
    const io = makeIo();
    const done = runTui('', {
      ...baseOptions,
      stdin: io.stdin,
      stdout: io.stdout,
    });
    await waitFor(() => io.raw().includes(ALT_SCROLL_ON));
    assert.ok(!io.raw().includes(MOUSE_ON), 'no mouse reporting by default');
    assert.ok(io.raw().includes(PASTE_ON), 'bracketed paste on');
    assert.ok(io.raw().includes(KEYS_ON), 'kitty keys and modifyOtherKeys on');
    // Inside the alternate screen: kitty keeps a flag stack per screen.
    assert.ok(io.raw().indexOf(KEYS_ON) > io.raw().indexOf('\x1b[?1049h'));
    io.stdin.write('\x03\x03');
    await done;
    assert.ok(io.raw().endsWith(TEARDOWN));
  });

  it('Shift+Enter, Alt+Enter, and Ctrl+J insert a newline; Enter sends', async () => {
    const io = makeIo();
    const done = runTui('', {
      ...baseOptions,
      stdin: io.stdin,
      stdout: io.stdout,
    });
    await waitFor(() => io.frame().includes('enter: send'));
    // kitty Shift+Enter, modifyOtherKeys Shift+Enter, Alt+Enter, Ctrl+J.
    io.stdin.write('/cost a\x1b[13;2ub\x1b[27;2;13~c\x1b\rd\ne');
    await waitFor(() => io.frame().includes('› /cost a'));
    const frame = io.frame();
    for (const row of ['› /cost a', '  b', '  c', '  d']) {
      assert.ok(frame.includes(row), `shows ${row}`);
    }
    assert.ok(!frame.includes('13~'), 'no escape debris typed');
    io.stdin.write('\r'); // Enter sends: /cost runs, echoing every line
    await waitFor(() => io.frame().includes('cost: $'));
    assert.match(io.frame(), /› \/cost a {2}b {2}c {2}d {2}e/);
    io.stdin.write('\x03\x03');
    await done;
  });

  it('Option+Delete, Ctrl+W, Cmd+Delete, and Ctrl+U edit the input in the running TUI', async () => {
    const io = makeIo();
    const done = runTui('', {
      ...baseOptions,
      stdin: io.stdin,
      stdout: io.stdout,
    });
    await waitFor(() => io.frame().includes('enter: send'));
    // Option+Delete as ESC DEL and as kitty Alt+Backspace, then Ctrl+W.
    io.stdin.write('/cost one two three four\x1b\x7f\x1b[127;3u\x17');
    await waitFor(() => io.frame().includes('› /cost one '));
    assert.ok(!io.frame().includes('two'), 'three words deleted');
    // Cmd+Delete as kitty Super+Backspace clears the second line only.
    io.stdin.write('\nabc');
    await waitFor(() => io.frame().includes('abc'));
    io.stdin.write('\x1b[127;9u');
    await waitFor(() => !io.frame().includes('abc'));
    assert.ok(io.frame().includes('› /cost one '), 'first line kept');
    // Ctrl+U at the line start joins, then clears the first line.
    io.stdin.write('\x15\x15x');
    await waitFor(() => io.frame().includes('› x'));
    assert.ok(!io.frame().includes('/cost one'));
    io.stdin.write('\x03\x03');
    await done;
  });

  it('Option+Left/Right, Ctrl+Left/Right, and Alt+B/F move by words in the running TUI', async () => {
    const io = makeIo();
    const done = runTui('', {
      ...baseOptions,
      stdin: io.stdin,
      stdout: io.stdout,
    });
    await waitFor(() => io.frame().includes('enter: send'));
    // Alt+B twice (Terminal.app's Option+Left), then mark the spot.
    io.stdin.write('one two three\x1bb\x1bb[');
    await waitFor(() => io.frame().includes('› one [two three'));
    // Ctrl+Right, then Option+Left as xterm's ESC[1;3D (back over the `]`).
    io.stdin.write('\x1b[1;5C]\x1b[1;3D!');
    await waitFor(() => io.frame().includes('› one [two!] three'));
    // Alt+F and Option+Right (ESC[1;3C), then Ctrl+Left twice.
    io.stdin.write('\x1bf\x1b[1;3C~\x1b[1;5D\x1b[1;5D^');
    await waitFor(() => io.frame().includes('› one [two!] ^three~'));
    io.stdin.write('\x03\x03');
    await done;
  });

  it('Up/Down arrows scroll the output pane without modifying the prompt', async () => {
    const io = makeIo();
    Object.assign(io.stdout, { rows: 14, columns: 80 });
    const done = runTui('/help', {
      ...baseOptions,
      stdin: io.stdin,
      stdout: io.stdout,
      arrowScrollLines: 2,
    });
    await waitFor(() => io.frame().includes('/quit'));
    io.stdin.write('draft');
    io.stdin.write('\x1b[A'); // Up -- what alternate-scroll sends for the wheel
    await waitFor(() => io.frame().includes('2 lines below'));
    assert.match(io.frame(), /draft/);
    io.stdin.write('\x1b[B'); // Down
    await waitFor(() => !io.frame().includes('lines below'));
    assert.match(io.frame(), /› draft/);
    io.stdin.write('\x03\x03');
    await done;
  });

  it('/mouse turns mouse capture on and off at runtime', async () => {
    const io = makeIo();
    const done = runTui('', {
      ...baseOptions,
      stdin: io.stdin,
      stdout: io.stdout,
    });
    io.stdin.write('/mouse\r');
    await waitFor(() => io.raw().includes(MOUSE_ON));
    await waitFor(() => io.text().includes('mouse capture on'));
    const before = io.raw().length;
    io.stdin.write('/mouse\r');
    await waitFor(() => io.raw().slice(before).includes(MOUSE_OFF));
    await waitFor(() => io.text().includes('mouse capture off'));
    io.stdin.write('/quit\r');
    await done;
  });

  it('lists the commands when you type /help, then quits cleanly', async () => {
    const io = makeIo();
    Object.assign(io.stdout, { rows: 40, columns: 80 });
    const done = runTui('', {
      ...baseOptions,
      stdin: io.stdin,
      stdout: io.stdout,
    });

    io.stdin.write('/help\r');
    await waitFor(
      () => io.text().includes('/compact') && io.text().includes('/quit'),
    );

    const out = io.text();
    assert.match(out, /›\s*\/help/, 'echoes the command line');
    assert.match(out, /\/doctor/, 'lists a representative command');

    io.stdin.write('/quit\r');
    await done; // resolves only on the clean teardown path
  });

  it('shows autocomplete for a partial command and needs two Ctrl-C to quit', async () => {
    const io = makeIo();
    const done = runTui('', {
      ...baseOptions,
      stdin: io.stdin,
      stdout: io.stdout,
      quitConfirmMs: 5000,
    });

    // A partial slash command turns the hint row into a live suggestion list.
    io.stdin.write('/c');
    await waitFor(
      () => io.text().includes('/compact') && io.text().includes('/clear'),
    );

    // First Ctrl-C must NOT quit -- it arms the confirmation. If it had quit,
    // this text would never render (armQuit is only reached when not quitting).
    io.stdin.write('\x03');
    await waitFor(() => io.text().includes('ctrl-c again to quit'));

    // Second Ctrl-C within the window quits.
    io.stdin.write('\x03');
    await done;
  });

  it('Ctrl+P/N recall saved prompts into the input line, and submissions are recorded', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'kodr-tui-history-'));
    try {
      await mkdir(join(cwd, '.kodr'));
      const file = join(cwd, '.kodr', 'prompt-history.json');
      await writeFile(
        file,
        JSON.stringify({
          version: 1,
          entries: [
            { text: 'older prompt', at: '2026-11-28T09:00:00.000Z' },
            { text: '/help', at: '2026-11-28T09:05:00.000Z' },
          ],
        }),
      );
      const io = makeIo();
      const done = runTui('', {
        ...baseOptions,
        cwd,
        promptHistoryMax: undefined,
        stdin: io.stdin,
        stdout: io.stdout,
      });
      await waitFor(() => io.frame().includes('ctrl-p: history'));

      io.stdin.write('half typed');
      io.stdin.write('\x10'); // Ctrl+P
      await waitFor(() => io.frame().includes('› /help'));
      io.stdin.write('\x10');
      await waitFor(() => io.frame().includes('› older prompt'));
      io.stdin.write('\x0e'); // Ctrl+N
      await waitFor(() => io.frame().includes('› /help'));
      io.stdin.write('\x0e');
      await waitFor(() => io.frame().includes('› half typed'));

      // Up still scrolls and leaves the input alone.
      io.stdin.write('\x1b[A');
      await new Promise((resolve) => setTimeout(resolve, 40));
      assert.match(io.frame(), /› half typed/);

      // Submitting a recalled line records it again (repeats are kept).
      io.stdin.write('\x7f'.repeat('half typed'.length));
      io.stdin.write('\x10\r'); // Ctrl+P recalls /help, Enter submits it
      const entries = () =>
        JSON.parse(readFileSync(file, 'utf8')).entries.map((e) => e.text);
      await waitFor(() => entries().length === 3);
      assert.deepEqual(entries(), ['older prompt', '/help', '/help']);
      const latest = JSON.parse(readFileSync(file, 'utf8')).entries[2];
      assert.ok(!Number.isNaN(Date.parse(latest.at)));

      io.stdin.write('\x03\x03');
      await done;
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it('Ctrl+R in the running TUI finds an old prompt, Enter puts it in the input without sending, and Esc restores the draft', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'kodr-tui-search-'));
    try {
      await mkdir(join(cwd, '.kodr'));
      await writeFile(
        join(cwd, '.kodr', 'prompt-history.json'),
        JSON.stringify({
          version: 1,
          entries: [
            {
              text: 'explain the deploy script',
              at: '2026-11-20T09:00:00.000Z',
            },
            { text: 'run the tests', at: '2026-11-28T09:05:00.000Z' },
          ],
        }),
      );
      const io = makeIo();
      const done = runTui('', {
        ...baseOptions,
        cwd,
        promptHistoryMax: undefined,
        stdin: io.stdin,
        stdout: io.stdout,
      });
      await waitFor(() => io.frame().includes('ctrl-p: history'));
      io.stdin.write('my draft\x12'); // Ctrl+R
      await waitFor(() => io.frame().includes('search:  · ctrl-r: older'));
      assert.match(io.frame(), /› run the tests/);
      io.stdin.write('DEP');
      await waitFor(() => io.frame().includes('› explain the deploy script'));
      io.stdin.write('\x1b'); // Esc: back to the draft, nothing stopped
      await waitFor(() => io.frame().includes('› my draft'));
      assert.match(io.frame(), /enter: send/);

      io.stdin.write('\x12dep\r');
      await waitFor(
        () =>
          io.frame().includes('› explain the deploy script') &&
          io.frame().includes('enter: send'),
      );
      // In the input only: nothing was sent, so it isn't echoed above.
      const shown = io.frame().match(/explain the deploy script/g) || [];
      assert.equal(shown.length, 1);
      io.stdin.write('\x03\x03');
      await done;
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it('the TUI refreshes state.skills from the workspace at startup', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'kodr-tui-skills-'));
    try {
      const dir = join(cwd, '.claude', 'skills', 'some-skill');
      await mkdir(dir, { recursive: true });
      await writeFile(
        join(dir, 'SKILL.md'),
        '---\nname: some-skill\ndescription: audit\n---\nbody\n',
      );
      const io = makeIo();
      const done = runTui('', {
        ...baseOptions,
        cwd,
        stdin: io.stdin,
        stdout: io.stdout,
      });

      // A bare slash lists the skill after the built-ins...
      io.stdin.write('/');
      await waitFor(() => io.frame().includes('/some-skill'));

      // ...and Tab completes a unique skill prefix in the input box.
      io.stdin.write('som\t');
      await waitFor(() => io.frame().includes('› /some-skill'));

      io.stdin.write('\x03');
      io.stdin.write('\x03');
      await done;
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it('the TUI omits the model from run options until one is chosen', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'kodr-tui-model-'));
    /** @type {any[]} */
    const bodies = [];
    const server = createServer((req, res) => {
      if (req.url === '/v1/models') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"data":[{"id":"stub-loaded"}]}');
        return;
      }
      if (req.url !== '/v1/chat/completions') {
        res.writeHead(404);
        res.end('not found');
        return;
      }
      let raw = '';
      req.on('data', (c) => {
        raw += c;
      });
      req.on('end', () => {
        bodies.push(JSON.parse(raw));
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end(
          'data: {"choices":[{"delta":{"role":"assistant","content":"all done"}}]}\n\ndata: [DONE]\n\n',
        );
      });
    });
    await new Promise((resolve) =>
      server.listen(0, '127.0.0.1', () => resolve(undefined)),
    );
    const { port } = /** @type {import('node:net').AddressInfo} */ (
      server.address()
    );
    try {
      const io = makeIo();
      const done = runTui('hello', {
        provider: 'lmstudio',
        baseUrl: `http://127.0.0.1:${port}/v1`,
        cwd,
        promptHistoryMax: 0,
        stdin: io.stdin,
        stdout: io.stdout,
      });
      await waitFor(() => io.text().includes('all done'), 5000);
      assert.equal(bodies[0].model, 'stub-loaded', 'resolved, not "model"');
      await waitFor(() => io.frame().includes('stub-loaded'));
      io.stdin.write('/quit\r');
      await done;
    } finally {
      await new Promise((resolve) => server.close(resolve));
      await rm(cwd, { recursive: true, force: true });
    }
  });
  it('/exit during a run aborts the model request, prints that the turn stopped, and resolves without waiting for the model', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'kodr-tui-exit-'));
    let chats = 0;
    let closed = false;
    // A model that never answers: only an abort ends the request.
    const server = createServer((req, res) => {
      if (req.url === '/v1/models') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"data":[{"id":"stub-loaded"}]}');
        return;
      }
      if (req.url !== '/v1/chat/completions') {
        res.writeHead(404);
        res.end('not found');
        return;
      }
      chats += 1;
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.on('close', () => {
        closed = true;
      });
    });
    await new Promise((resolve) =>
      server.listen(0, '127.0.0.1', () => resolve(undefined)),
    );
    const { port } = /** @type {import('node:net').AddressInfo} */ (
      server.address()
    );
    try {
      const io = makeIo();
      const done = runTui('hello', {
        provider: 'lmstudio',
        baseUrl: `http://127.0.0.1:${port}/v1`,
        cwd,
        promptHistoryMax: 0,
        stdin: io.stdin,
        stdout: io.stdout,
      });
      await waitFor(() => chats === 1, 5000);
      io.stdin.write('a follow-up\r');
      await waitFor(() => io.frame().includes('queued'));
      const started = Date.now();
      io.stdin.write('/exit\r');
      const result = await done;
      assert.deepEqual(result, { runStopped: true });
      assert.ok(Date.now() - started < 2000, 'did not wait for the model');
      assert.ok(closed, 'the model request was aborted');
      // Printed last, after leaving the alternate screen.
      assert.ok(
        io.raw().endsWith('\x1b[?1049lkodr: stopped the running turn\n'),
      );
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal(chats, 1, 'the queued follow-up was dropped');
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it('typing @ and Tab in the running TUI completes a path, and the run receives the note while the echo shows the typed text', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'kodr-tui-mention-'));
    spawnSync('git', ['init', '-q'], { cwd });
    await mkdir(join(cwd, 'src'));
    await writeFile(join(cwd, 'src', 'app.mjs'), 'export {};\n');
    /** @type {any[]} */
    const bodies = [];
    const server = createServer((req, res) => {
      if (req.url === '/v1/models') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"data":[{"id":"stub-loaded"}]}');
        return;
      }
      if (req.url !== '/v1/chat/completions') {
        res.writeHead(404);
        res.end('not found');
        return;
      }
      let raw = '';
      req.on('data', (c) => {
        raw += c;
      });
      req.on('end', () => {
        bodies.push(JSON.parse(raw));
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end(
          'data: {"choices":[{"delta":{"role":"assistant","content":"all done"}}]}\n\ndata: [DONE]\n\n',
        );
      });
    });
    await new Promise((resolve) =>
      server.listen(0, '127.0.0.1', () => resolve(undefined)),
    );
    const { port } = /** @type {import('node:net').AddressInfo} */ (
      server.address()
    );
    try {
      const io = makeIo();
      const done = runTui('', {
        provider: 'lmstudio',
        baseUrl: `http://127.0.0.1:${port}/v1`,
        cwd,
        promptHistoryMax: 0,
        stdin: io.stdin,
        stdout: io.stdout,
      });
      await waitFor(() => io.frame().includes('enter: send'));
      io.stdin.write('@sr');
      await waitFor(() => io.frame().includes('@src/ · @src/app.mjs'));
      io.stdin.write('\t');
      await waitFor(() => io.frame().includes('› @src/ '));
      io.stdin.write('ap\t');
      await waitFor(() => io.frame().includes('› @src/app.mjs '));
      io.stdin.write('explain\r');
      await waitFor(() => io.text().includes('all done'), 5000);
      const user = bodies[0].messages.find((m) => m.role === 'user');
      assert.ok(user.content.startsWith('@src/app.mjs explain'));
      assert.match(
        user.content,
        /relative to the workspace.*\n- src\/app\.mjs$/s,
      );
      assert.ok(io.text().includes('› @src/app.mjs explain'), 'echo as typed');
      assert.ok(!io.text().includes('Paths mentioned'), 'note not shown');
      io.stdin.write('/quit\r');
      await done;
    } finally {
      await new Promise((resolve) => server.close(resolve));
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it('!command in the running TUI shows its output and exit code, never calls the model, and goes into history', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'kodr-tui-shell-'));
    const model = await startStubModel(() => {});
    try {
      await writeFile(join(cwd, 'here.txt'), 'x');
      const io = makeIo();
      const done = runTui('', {
        ...baseOptions,
        baseUrl: model.baseUrl,
        cwd,
        promptHistoryMax: undefined,
        stdin: io.stdin,
        stdout: io.stdout,
      });
      await waitFor(() => io.frame().includes('ctrl-p: history'));
      io.stdin.write('!');
      await waitFor(() => io.frame().includes('! shell command'));
      io.stdin.write("ls; printf 'a\\tb\\n'; echo oops >&2; exit 3\r");
      await waitFor(() => io.frame().includes('exit 3'));
      const frame = io.frame();
      assert.match(frame, /› !ls; printf/);
      assert.match(frame, /here\.txt/, 'ran in the workspace');
      assert.match(frame, /a {7}b/);
      assert.match(frame, /oops/);
      io.stdin.write('!true\r');
      await waitFor(() => io.frame().includes('(no output)'));
      io.stdin.write('!\r');
      await waitFor(() => io.frame().includes('type a command after !'));
      const file = join(cwd, '.kodr', 'prompt-history.json');
      const entries = () =>
        JSON.parse(readFileSync(file, 'utf8')).entries.map((e) => e.text);
      await waitFor(() => entries().length === 3);
      assert.equal(entries()[1], '!true');
      io.stdin.write('/exit\r');
      await done;
      assert.equal(model.requests(), 0, 'the model was never called');
    } finally {
      await model.close();
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it('a prompt submitted while a !command runs is queued and starts after it', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'kodr-tui-shell-queue-'));
    const io = makeIo();
    let outputAtChat = '';
    const model = await startStubModel(() => {
      outputAtChat = io.text();
    });
    try {
      const done = runTui('', {
        ...baseOptions,
        baseUrl: model.baseUrl,
        cwd,
        stdin: io.stdin,
        stdout: io.stdout,
      });
      await waitFor(() => io.frame().includes('ctrl-p: history'));
      io.stdin.write('!sleep 0.3; echo shell-finished\r');
      await waitFor(() => io.frame().includes('▸ shell'));
      io.stdin.write('hello model\r');
      await waitFor(() => io.frame().includes('queued'));
      await waitFor(() => model.chats() === 1, 5000);
      assert.match(outputAtChat, /shell-finished/, 'the shell ran first');
      io.stdin.write('/exit\r');
      await done;
    } finally {
      await model.close();
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("the next prompt carries a !command's output to the model once, but not a !! command's or a stopped one's", async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'kodr-tui-shell-context-'));
    const sent = [];
    const model = await startStubModel(
      (body) => {
        const users = JSON.parse(body).messages.filter(
          (m) => m.role === 'user',
        );
        sent.push(String(users.at(-1).content));
      },
      (res) => {
        res.end(
          'data: {"choices":[{"delta":{"role":"assistant","content":"ok"}}]}\n\ndata: [DONE]\n\n',
        );
      },
    );
    try {
      const io = makeIo();
      const done = runTui('', {
        ...baseOptions,
        baseUrl: model.baseUrl,
        cwd,
        stdin: io.stdin,
        stdout: io.stdout,
      });
      await waitFor(() => io.frame().includes('ctrl-p: history'));
      io.stdin.write('!echo shared-out; exit 2\r');
      await waitFor(() => io.frame().includes('the model sees this'));
      io.stdin.write('!!echo priv""ate-out\r');
      await waitFor(() => io.frame().includes('private-out'));
      io.stdin.write('!sleep 30\r');
      await waitFor(() => io.frame().includes('▸ shell'));
      io.stdin.write('\x1b[27u');
      await waitFor(() => io.frame().includes('command cancelled'));
      const marks = io.frame().match(/the model sees this/g) || [];
      assert.equal(marks.length, 1, 'only the shared command is marked');

      io.stdin.write('fix that\r');
      await waitFor(() => sent.length >= 1, 5000);
      assert.match(sent[0], /^fix that\n\nShell commands the user ran/);
      assert.match(
        sent[0],
        /\$ echo shared-out; exit 2\nexit 2\n```\nshared-out\n```/,
      );
      assert.doesNotMatch(sent[0], /private-out|sleep 30/);
      // The echo is the typed text, not the note.
      await waitFor(() => io.frame().includes('› fix that'));
      assert.doesNotMatch(io.frame(), /Shell commands the user ran/);

      await waitFor(() => io.frame().includes('enter: send'), 5000);
      const before = sent.length;
      io.stdin.write('and again\r');
      await waitFor(() => sent.length > before, 5000);
      assert.doesNotMatch(sent.at(-1), /Shell commands/, 'sent only once');
      io.stdin.write('/exit\r');
      await done;
    } finally {
      await model.close();
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it('/stop kills a running !command', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'kodr-tui-shell-stop-'));
    try {
      const io = makeIo();
      const done = runTui('', {
        ...baseOptions,
        cwd,
        stdin: io.stdin,
        stdout: io.stdout,
      });
      await waitFor(() => io.frame().includes('ctrl-p: history'));
      io.stdin.write('!echo $$ > pid; sleep 30; echo too""-late\r');
      await waitFor(() => io.frame().includes('▸ shell'));
      const pidFile = join(cwd, 'pid');
      await waitFor(() => {
        try {
          return readFileSync(pidFile, 'utf8').trim() !== '';
        } catch {
          return false;
        }
      });
      const pid = Number(readFileSync(pidFile, 'utf8'));
      io.stdin.write('/stop\r');
      await waitFor(() => io.frame().includes('command cancelled'));
      assert.match(io.frame(), /exit 1/);
      await waitFor(() => !isAlive(pid));
      io.stdin.write('/exit\r');
      const result = await done;
      assert.deepEqual(result, { runStopped: true });
      assert.doesNotMatch(io.text(), /too-late/);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it('Esc during a run in the running TUI aborts the model request, keeps the draft, and prints the notice once', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'kodr-tui-esc-'));
    const model = await startStubModel(() => {});
    try {
      const io = makeIo();
      const done = runTui('hello', {
        ...baseOptions,
        baseUrl: model.baseUrl,
        cwd,
        stdin: io.stdin,
        stdout: io.stdout,
      });
      await waitFor(() => model.chats() === 1, 5000);
      await waitFor(() => io.frame().includes('esc: stop'));
      io.stdin.write('try again');
      io.stdin.write('\x1b'); // a lone legacy ESC: the Esc key once it settles
      await waitFor(() => io.frame().includes('stopping the current run'));
      io.stdin.write('\x1b[27u'); // kitty Esc, while it unwinds
      await waitFor(() => io.frame().includes('enter: send'), 5000);
      const notices = io.frame().match(/stopping the current run/g) || [];
      assert.equal(notices.length, 1, 'the notice is printed once');
      assert.match(io.frame(), /› try again/, 'the draft is kept');
      assert.equal(model.chats(), 1);
      io.stdin.write('\x03\x03');
      await done;
    } finally {
      await model.close();
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it('Esc during a !command kills it', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'kodr-tui-esc-shell-'));
    try {
      const io = makeIo();
      const done = runTui('', {
        ...baseOptions,
        cwd,
        stdin: io.stdin,
        stdout: io.stdout,
      });
      await waitFor(() => io.frame().includes('ctrl-p: history'));
      io.stdin.write('!sleep 30\r');
      await waitFor(() => io.frame().includes('▸ shell'));
      const started = Date.now();
      io.stdin.write('\x1b[27u');
      await waitFor(() => io.frame().includes('command cancelled'));
      assert.ok(Date.now() - started < 2000);
      io.stdin.write('/exit\r');
      assert.deepEqual(await done, { runStopped: true });
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it('Esc while idle does nothing and Esc at an approval prompt still answers no', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'kodr-tui-esc-approval-'));
    const model = await startStubModel(
      () => {},
      (res, chat) => {
        if (chat === 1) {
          res.end(
            'data: {"choices":[{"delta":{"role":"assistant","tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"run_command","arguments":"{\\"command\\":\\"echo hi\\"}"}}]}}]}\n\ndata: [DONE]\n\n',
          );
          return;
        }
        res.end(
          'data: {"choices":[{"delta":{"role":"assistant","content":"all done"}}]}\n\ndata: [DONE]\n\n',
        );
      },
    );
    try {
      const io = makeIo();
      const done = runTui('', {
        ...baseOptions,
        baseUrl: model.baseUrl,
        cwd,
        approveCommands: true,
        stdin: io.stdin,
        stdout: io.stdout,
      });
      await waitFor(() => io.frame().includes('ctrl-p: history'));
      io.stdin.write('draft\x1b[27u');
      await new Promise((resolve) => setTimeout(resolve, 40));
      assert.match(io.frame(), /› draft/);
      assert.doesNotMatch(io.text(), /stopping/);
      io.stdin.write('\x7f'.repeat(5));
      io.stdin.write('hello\r');
      await waitFor(() => io.frame().includes('run command:'), 5000);
      io.stdin.write('\x1b[27u');
      await waitFor(() => io.text().includes('all done'), 5000);
      assert.ok(io.text().includes('not approved'));
      assert.doesNotMatch(io.text(), /stopping/, 'the turn carried on');
      io.stdin.write('/quit\r');
      await done;
    } finally {
      await model.close();
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it('a turn in the running TUI that writes a file prints the changed-files line', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'kodr-tui-turn-changes-'));
    const model = await startStubModel(
      () => {},
      (res, chat) => {
        if (chat === 1) {
          res.end(
            'data: {"choices":[{"delta":{"role":"assistant","tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"write_file","arguments":"{\\"path\\":\\"notes.md\\",\\"content\\":\\"a\\\\nb\\\\n\\"}"}}]}}]}\n\ndata: [DONE]\n\n',
          );
          return;
        }
        res.end(
          'data: {"choices":[{"delta":{"role":"assistant","content":"wrote it"}}]}\n\ndata: [DONE]\n\n',
        );
      },
    );
    try {
      spawnSync('git', ['init', '-q'], { cwd });
      await writeFile(join(cwd, 'README.md'), 'hi\n');
      spawnSync(
        'git',
        [
          '-c',
          'user.name=t',
          '-c',
          'user.email=t@example.invalid',
          'commit',
          '-q',
          '--allow-empty',
          '-m',
          'init',
        ],
        { cwd },
      );
      const io = makeIo();
      const done = runTui('write the notes', {
        ...baseOptions,
        baseUrl: model.baseUrl,
        cwd,
        stdin: io.stdin,
        stdout: io.stdout,
      });
      // Only the turn's file: not README.md (untracked before), nor the
      // run record kodr writes under .kodr/.
      await waitFor(() => io.frame().includes('changed notes.md +2 new'), 5000);
      assert.ok(
        !io.frame().includes('README.md +'),
        'a file untracked before the turn and untouched is not listed',
      );
      io.stdin.write('/exit\r');
      await done;
    } finally {
      await model.close();
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it('/undo in the running TUI lists the plan, undoes the last turn on y, and says there is nothing left to undo after', async () => {
    const bodies = [];
    const model = await startStubModel(
      (body) => bodies.push(body),
      writeNotesThenAnswer,
    );
    const cwd = await gitWorkspace('kodr-tui-undo-');
    try {
      await writeFile(join(cwd, 'notes.md'), 'before\n');
      git(cwd, 'add', 'notes.md');
      git(cwd, 'commit', '-q', '-m', 'notes');
      const io = makeIo();
      const done = runTui('write the notes', {
        ...baseOptions,
        baseUrl: model.baseUrl,
        cwd,
        stdin: io.stdin,
        stdout: io.stdout,
      });
      await waitFor(() => io.frame().includes('changed notes.md'), 5000);
      assert.equal(readFileSync(join(cwd, 'notes.md'), 'utf8'), 'a\nb\n');
      io.stdin.write('/undo\r');
      await waitFor(() => io.frame().includes('undo these changes?'));
      assert.match(io.frame(), /restore notes\.md/);
      assert.match(io.frame(), /y: undo · n: keep the files/);
      io.stdin.write('y');
      await waitFor(() => io.frame().includes('undid 1 file'));
      assert.equal(readFileSync(join(cwd, 'notes.md'), 'utf8'), 'before\n');
      assert.match(io.frame(), /the model is told with your next prompt/);
      io.stdin.write('/undo\r');
      await waitFor(() =>
        io
          .frame()
          .includes('nothing to undo: the last turn was already undone'),
      );
      io.stdin.write('next\r');
      await waitFor(() => bodies.length === 3, 5000);
      const sent = JSON.parse(bodies[2]).messages.at(-1).content;
      assert.match(sent, /undid the file changes of your previous turn/);
      assert.match(sent, /notes\.md/);
      io.stdin.write('/exit\r');
      await done;
    } finally {
      await model.close();
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it('/undo after a plan turn that changed nothing still puts back the build turn', async () => {
    const model = await startStubModel(() => {}, writeNotesThenAnswer);
    const cwd = await gitWorkspace('kodr-tui-plan-undo-');
    try {
      const io = makeIo();
      const done = runTui('write the notes', {
        ...baseOptions,
        baseUrl: model.baseUrl,
        cwd,
        stdin: io.stdin,
        stdout: io.stdout,
      });
      await waitFor(() => io.frame().includes('changed notes.md'), 5000);
      io.stdin.write('/plan\r');
      await waitFor(() => io.frame().includes('plan mode on'));
      io.stdin.write('what next?\r');
      await waitFor(() => model.chats() === 3, 5000);
      await waitFor(() => io.frame().includes('enter: send'), 5000);
      io.stdin.write('/undo\r');
      await waitFor(() => io.frame().includes('undo these changes?'));
      assert.match(io.frame(), /delete notes\.md/);
      io.stdin.write('n');
      io.stdin.write('/exit\r');
      await done;
    } finally {
      await model.close();
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it('/undo answered n keeps the files', async () => {
    const model = await startStubModel(() => {}, writeNotesThenAnswer);
    const cwd = await gitWorkspace('kodr-tui-undo-no-');
    try {
      const io = makeIo();
      const done = runTui('write the notes', {
        ...baseOptions,
        baseUrl: model.baseUrl,
        cwd,
        stdin: io.stdin,
        stdout: io.stdout,
      });
      await waitFor(() => io.frame().includes('changed notes.md'), 5000);
      io.stdin.write('/undo\r');
      await waitFor(() => io.frame().includes('undo these changes?'));
      assert.match(io.frame(), /delete notes\.md/);
      io.stdin.write('n');
      await waitFor(() => io.frame().includes('undo cancelled'));
      assert.equal(readFileSync(join(cwd, 'notes.md'), 'utf8'), 'a\nb\n');
      io.stdin.write('/exit\r');
      await done;
    } finally {
      await model.close();
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it('a long turn in the running TUI notifies when it finishes, and a turn while the terminal has focus does not', async () => {
    const model = await startStubModel(() => {}, writeNotesThenAnswer);
    const cwd = await mkdtemp(join(tmpdir(), 'kodr-tui-notify-'));
    try {
      const io = makeIo();
      const done = runTui('write\x1bthe notes', {
        ...baseOptions,
        baseUrl: model.baseUrl,
        cwd,
        notifyAfterMs: 1,
        stdin: io.stdin,
        stdout: io.stdout,
      });
      assert.ok(io.raw().includes(FOCUS_ON), 'focus reporting on');
      await waitFor(
        () =>
          io.raw().includes('\x07\x1b]9;kodr: finished -- write the notes\x07'),
        5000,
      );
      await waitFor(() => io.frame().includes('enter: send'), 5000);
      const before = io.raw().split('\x1b]9;').length;
      io.stdin.write('\x1b[I'); // the window has focus
      io.stdin.write('again\r');
      await waitFor(() => model.chats() === 3, 5000);
      await waitFor(() => io.frame().includes('enter: send'), 5000);
      assert.equal(io.raw().split('\x1b]9;').length, before, 'watching');
      assert.doesNotMatch(io.frame(), /\[I/, 'the report is not typed');
      io.stdin.write('/exit\r');
      await done;
    } finally {
      await model.close();
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it('an approval prompt in a long turn notifies', async () => {
    const model = await startStubModel(
      () => {},
      (res, chat) => {
        if (chat === 1) {
          res.end(
            'data: {"choices":[{"delta":{"role":"assistant","tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"run_command","arguments":"{\\"command\\":\\"echo hi\\"}"}}]}}]}\n\ndata: [DONE]\n\n',
          );
          return;
        }
        res.end(
          'data: {"choices":[{"delta":{"role":"assistant","content":"ok"}}]}\n\ndata: [DONE]\n\n',
        );
      },
    );
    const cwd = await mkdtemp(join(tmpdir(), 'kodr-tui-notify-approval-'));
    try {
      const io = makeIo();
      const done = runTui('say hi', {
        ...baseOptions,
        baseUrl: model.baseUrl,
        cwd,
        approveCommands: true,
        notifyAfterMs: 1,
        stdin: io.stdin,
        stdout: io.stdout,
      });
      await waitFor(() => io.frame().includes('run command:'), 5000);
      assert.ok(
        io.raw().includes('\x1b]9;kodr: waiting for approval -- echo hi\x07'),
      );
      io.stdin.write('n');
      await waitFor(() => io.raw().includes('kodr: finished -- say hi'), 5000);
      io.stdin.write('/exit\r');
      await done;
    } finally {
      await model.close();
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it('pressing a at an approval in the running TUI runs the command, and the same command later runs without asking while a different one still asks', async () => {
    const commands = { 1: 'echo one', 3: 'echo one', 4: 'echo two' };
    const model = await startStubModel(
      () => {},
      (res, chat) => {
        if (commands[chat]) {
          res.end(runCommandChunk(commands[chat]));
          return;
        }
        res.end(
          'data: {"choices":[{"delta":{"role":"assistant","content":"ok"}}]}\n\ndata: [DONE]\n\n',
        );
      },
    );
    const cwd = await mkdtemp(join(tmpdir(), 'kodr-tui-always-'));
    try {
      const io = makeIo();
      const done = runTui('first', {
        ...baseOptions,
        baseUrl: model.baseUrl,
        cwd,
        approveCommands: true,
        stdin: io.stdin,
        stdout: io.stdout,
      });
      await waitFor(() => io.frame().includes('run command: echo one'), 5000);
      assert.match(io.frame(), /y: run · a: always · n: skip/);
      io.stdin.write('a');
      await waitFor(() => model.chats() === 2, 5000);
      await waitFor(() => io.frame().includes('enter: send'), 5000);
      assert.match(io.frame(), /always allowed this session: echo one/);
      io.stdin.write('second\r');
      await waitFor(() => io.frame().includes('run command: echo two'), 5000);
      assert.match(io.frame(), /allowed \(always this session\)/);
      io.stdin.write('n');
      await waitFor(() => model.chats() === 5, 5000);
      io.stdin.write('/approve list\r');
      await waitFor(() =>
        /always allowed this session:\s+echo one/.test(io.frame()),
      );
      io.stdin.write('/exit\r');
      await done;
    } finally {
      await model.close();
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it('Shift+Tab in the running TUI turns plan mode on, the prompt carries the note and a write is refused, and after switching off the next prompt is told it can write', async () => {
    const bodies = [];
    const model = await startStubModel(
      (body) => bodies.push(JSON.parse(body)),
      (res, chat) => {
        if (chat === 1 || chat === 3) {
          res.end(writeFileChunk('notes.md', 'a\n'));
          return;
        }
        res.end(
          'data: {"choices":[{"delta":{"role":"assistant","content":"1. add notes.md"}}]}\n\ndata: [DONE]\n\n',
        );
      },
    );
    const cwd = await mkdtemp(join(tmpdir(), 'kodr-tui-plan-'));
    const lastUser = (body) =>
      body.messages.filter((m) => m.role === 'user').at(-1).content;
    const header = () => io.frame().split('\n')[0];
    const io = makeIo();
    try {
      const done = runTui('', {
        ...baseOptions,
        baseUrl: model.baseUrl,
        cwd,
        stdin: io.stdin,
        stdout: io.stdout,
      });
      await waitFor(() => io.frame().includes('enter: send'));
      io.stdin.write('\x1b[Z'); // Shift+Tab
      await waitFor(() => io.frame().includes('plan mode on'));
      assert.match(header(), /PLAN/);
      assert.match(io.frame(), /shift\+tab: leave plan mode/);
      io.stdin.write('plan it\r');
      await waitFor(() => model.chats() === 2, 5000);
      await waitFor(() => io.frame().includes('enter: send'), 5000);
      assert.match(
        lastUser(bodies[0]),
        /^plan it\n\nPlan mode is on for this message:/,
      );
      const refusal = bodies[1].messages.find((m) => m.role === 'tool');
      assert.match(refusal.content, /not available in a read-only run/);
      assert.throws(() => readFileSync(join(cwd, 'notes.md')), /ENOENT/);
      assert.ok(io.frame().includes('› plan it'));
      assert.ok(
        !io.frame().includes('Plan mode is on'),
        'the echo keeps the prompt as typed',
      );

      io.stdin.write('\x1b[Z');
      await waitFor(() => io.frame().includes('plan mode off'));
      assert.doesNotMatch(header(), /PLAN/);
      io.stdin.write('go ahead\r');
      await waitFor(() => model.chats() === 4, 5000);
      await waitFor(() => io.frame().includes('enter: send'), 5000);
      assert.equal(
        lastUser(bodies[2]),
        'go ahead\n\nPlan mode is off: you can change files again.',
      );
      assert.equal(readFileSync(join(cwd, 'notes.md'), 'utf8'), 'a\n');
      io.stdin.write('/exit\r');
      await done;
    } finally {
      await model.close();
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it('a command in a plan turn asks even when it is always allowed', async () => {
    const model = await startStubModel(
      () => {},
      (res, chat) => {
        if (chat === 1 || chat === 3) {
          res.end(runCommandChunk('echo one'));
          return;
        }
        res.end(
          'data: {"choices":[{"delta":{"role":"assistant","content":"ok"}}]}\n\ndata: [DONE]\n\n',
        );
      },
    );
    const cwd = await mkdtemp(join(tmpdir(), 'kodr-tui-plan-ask-'));
    try {
      const io = makeIo();
      const done = runTui('first', {
        ...baseOptions,
        baseUrl: model.baseUrl,
        cwd,
        approveCommands: true,
        stdin: io.stdin,
        stdout: io.stdout,
      });
      await waitFor(() => io.frame().includes('run command: echo one'), 5000);
      io.stdin.write('a');
      await waitFor(() => model.chats() === 2, 5000);
      await waitFor(() => io.frame().includes('enter: send'), 5000);
      io.stdin.write('/approve\r'); // approval off, too
      await waitFor(() => io.frame().includes('command approval off'));
      io.stdin.write('\x1b[Z');
      await waitFor(() => io.frame().includes('plan mode on'));
      io.stdin.write('second\r');
      await waitFor(() => io.frame().includes('run command: echo one'), 5000);
      assert.match(io.frame(), /y: run · a: always · n: skip/);
      io.stdin.write('y');
      await waitFor(() => model.chats() === 4, 5000);
      io.stdin.write('/exit\r');
      await done;
    } finally {
      await model.close();
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it('the TUI started with prior messages shows them above the new conversation', async () => {
    const bodies = [];
    const model = await startStubModel(
      (body) => bodies.push(body),
      (res) => {
        res.end(
          'data: {"choices":[{"delta":{"role":"assistant","content":"sure"}}]}\n\ndata: [DONE]\n\n',
        );
      },
    );
    const cwd = await mkdtemp(join(tmpdir(), 'kodr-tui-resume-start-'));
    try {
      const io = makeIo();
      const priorMessages = [
        { role: 'user', content: 'what is in notes?' },
        {
          role: 'assistant',
          content: '',
          tool_calls: [
            {
              id: 'c1',
              type: 'function',
              function: {
                name: 'read_file',
                arguments: '{"path":"notes.md"}',
              },
            },
          ],
        },
        { role: 'tool', tool_call_id: 'c1', content: 'remember the milk\n' },
        { role: 'assistant', content: 'It says to remember the milk.' },
      ];
      const done = runTui('', {
        ...baseOptions,
        baseUrl: model.baseUrl,
        cwd,
        priorMessages,
        stdin: io.stdin,
        stdout: io.stdout,
      });
      await waitFor(() => io.frame().includes('earlier conversation above'));
      const frame = io.frame();
      assert.match(frame, /› what is in notes\?/);
      assert.match(frame, /tool read_file/);
      assert.match(frame, /It says to remember the milk\./);
      io.stdin.write('\x0f'); // Ctrl+O shows the file the model read
      await waitFor(() => io.frame().includes('│ remember the milk'));
      io.stdin.write('\x0f');
      io.stdin.write('and then?\r');
      await waitFor(() => bodies.length === 1, 5000);
      const sent = JSON.parse(bodies[0]).messages;
      assert.ok(
        sent.some((m) => m.content === 'It says to remember the milk.'),
      );
      io.stdin.write('/exit\r');
      await done;
    } finally {
      await model.close();
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it('/resume in the running TUI lists conversations and /resume 1 continues the chosen one', async () => {
    const bodies = [];
    const model = await startStubModel(
      (body) => bodies.push(body),
      (res) => {
        res.end(
          'data: {"choices":[{"delta":{"role":"assistant","content":"sure"}}]}\n\ndata: [DONE]\n\n',
        );
      },
    );
    const cwd = await mkdtemp(join(tmpdir(), 'kodr-tui-resume-'));
    const runsDir = join(cwd, 'runs');
    try {
      await mkdir(runsDir);
      await writeFile(
        join(runsDir, '2026-11-01T10-00-00-000Z-aaaaaaaa.json'),
        JSON.stringify({
          timestamp: '2026-11-01T10:00:00Z',
          messages: [
            { role: 'system', content: 'sys' },
            { role: 'user', content: 'rename the helper' },
            { role: 'assistant', content: 'Renamed it to tidy().' },
          ],
        }),
      );
      const io = makeIo();
      const done = runTui('', {
        ...baseOptions,
        baseUrl: model.baseUrl,
        cwd,
        runsDir,
        stdin: io.stdin,
        stdout: io.stdout,
      });
      await waitFor(() => io.frame().includes('ctrl-p: history'));
      io.stdin.write('/resume\r');
      await waitFor(() => io.frame().includes('recent conversations'));
      assert.match(
        io.frame(),
        /1 {2}2026-11-01 \d\d:\d\d · 2 messages · rename the helper/,
      );
      io.stdin.write('/resume 1\r');
      await waitFor(() => io.frame().includes('earlier conversation above'));
      assert.match(io.frame(), /resumed 2026-11-01/);
      assert.match(io.frame(), /Renamed it to tidy\(\)\./);
      io.stdin.write('/resume 7\r');
      await waitFor(() => io.frame().includes('no conversation 7'));
      io.stdin.write('now test it\r');
      await waitFor(() => bodies.length === 1, 5000);
      const sent = JSON.parse(bodies[0]).messages;
      assert.ok(sent.some((m) => m.content === 'Renamed it to tidy().'));
      io.stdin.write('/exit\r');
      await done;
    } finally {
      await model.close();
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it('a big paste in the running TUI shows a placeholder, the model gets the full text, and the echo keeps the placeholder with the paste behind Ctrl+O', async () => {
    const bodies = [];
    const model = await startStubModel(
      (body) => bodies.push(body),
      (res) => {
        res.end(
          'data: {"choices":[{"delta":{"role":"assistant","content":"seen"}}]}\n\ndata: [DONE]\n\n',
        );
      },
    );
    const cwd = await mkdtemp(join(tmpdir(), 'kodr-tui-paste-'));
    try {
      const io = makeIo();
      const done = runTui('', {
        ...baseOptions,
        baseUrl: model.baseUrl,
        cwd,
        stdin: io.stdin,
        stdout: io.stdout,
      });
      await waitFor(() => io.frame().includes('ctrl-p: history'));
      const trace = Array.from({ length: 30 }, (_, i) => `at frame${i}`).join(
        '\n',
      );
      io.stdin.write('why ');
      io.stdin.write(`\x1b[200~${trace}\x1b[201~`);
      await waitFor(() => io.frame().includes('why [paste #1 · 30 lines]'));
      assert.doesNotMatch(io.frame(), /frame29/);
      // Backspace right after it removes the whole placeholder.
      io.stdin.write('\x7f');
      await waitFor(() => !io.frame().includes('[paste #1'));
      io.stdin.write(`\x1b[200~${trace}\x1b[201~`);
      io.stdin.write(' fails?\r');
      await waitFor(() => bodies.length === 1, 5000);
      const sent = JSON.parse(bodies[0]).messages.at(-1).content;
      assert.equal(sent, `why ${trace} fails?`);
      await waitFor(() => io.frame().includes('seen'), 5000);
      assert.match(io.frame(), /› why \[paste #2 · 30 lines\] fails\?/);
      assert.doesNotMatch(io.frame(), /frame29/);
      io.stdin.write('\x0f');
      await waitFor(() => io.frame().includes('│ at frame29'));
      io.stdin.write('\x0f');
      io.stdin.write('/exit\r');
      await done;
    } finally {
      await model.close();
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it('/copy in the running TUI writes the last answer as OSC 52 and pipes it to the clipboard command', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'kodr-tui-copy-'));
    try {
      const io = makeIo();
      const answer = 'Run:\n\n```sh\nnpm test\n```';
      const done = runTui('', {
        ...baseOptions,
        cwd,
        priorMessages: [
          { role: 'user', content: 'how do I test?' },
          { role: 'assistant', content: answer },
        ],
        clipboardCommand: 'cat > clip.txt',
        stdin: io.stdin,
        stdout: io.stdout,
      });
      await waitFor(() => io.frame().includes('earlier conversation above'));
      const osc52 = (text) =>
        `\x1b]52;c;${Buffer.from(text).toString('base64')}\x07`;
      io.stdin.write('/copy\r');
      await waitFor(() => io.text().includes('copied the last answer'));
      assert.ok(io.raw().includes(osc52(answer)));
      assert.equal(readFileSync(join(cwd, 'clip.txt'), 'utf8'), answer);
      assert.match(io.text(), /cat > clip\.txt \+ OSC 52/);
      assert.match(io.text(), /the last answer has 1 code block/);
      io.stdin.write('/copy 1\r');
      await waitFor(() => io.text().includes('copied code block 1'));
      assert.ok(io.raw().includes(osc52('npm test')));
      assert.equal(readFileSync(join(cwd, 'clip.txt'), 'utf8'), 'npm test');
      io.stdin.write('/copy 2\r');
      await waitFor(() => io.text().includes('usage: /copy'));
      io.stdin.write('/exit\r');
      await done;
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("Ctrl+O in the running TUI shows a tool call's full output under its line, and again hides it", async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'kodr-tui-tool-output-'));
    const model = await startStubModel(
      () => {},
      (res, chat) => {
        if (chat === 1) {
          res.end(
            'data: {"choices":[{"delta":{"role":"assistant","tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"run_command","arguments":"{\\"command\\":\\"echo detail-$((40+2))\\"}"}}]}}]}\n\ndata: [DONE]\n\n',
          );
          return;
        }
        res.end(
          'data: {"choices":[{"delta":{"role":"assistant","content":"ran it"}}]}\n\ndata: [DONE]\n\n',
        );
      },
    );
    try {
      const io = makeIo();
      const done = runTui('run it', {
        ...baseOptions,
        baseUrl: model.baseUrl,
        cwd,
        stdin: io.stdin,
        stdout: io.stdout,
      });
      await waitFor(() => io.frame().includes('ran it'), 5000);
      await waitFor(() => io.frame().includes('enter: send'), 5000);
      assert.doesNotMatch(io.frame(), /detail-42/, 'collapsed by default');
      io.stdin.write('\x0f'); // Ctrl+O
      await waitFor(() => io.frame().includes('ctrl-o: collapse'));
      assert.match(io.frame(), /exit 0\s*│ detail-42/);
      io.stdin.write('\x0f');
      await waitFor(() => !io.frame().includes('ctrl-o: collapse'));
      assert.doesNotMatch(io.frame(), /detail-42/);
      io.stdin.write('/exit\r');
      await done;
    } finally {
      await model.close();
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it('settleWithin reports whether a promise settled before the timeout', async () => {
    assert.equal(await settleWithin(Promise.resolve(), 50), true);
    assert.equal(await settleWithin(Promise.reject(new Error('x')), 50), true);
    assert.equal(await settleWithin(new Promise(() => {}), 10), false);
  });

  it('a paste inserts without sending, and Enter then sends the whole text, recorded as one history entry', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'kodr-tui-paste-'));
    /** @type {any[]} */
    const bodies = [];
    const server = createServer((req, res) => {
      if (req.url === '/v1/models') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"data":[{"id":"stub-loaded"}]}');
        return;
      }
      if (req.url !== '/v1/chat/completions') {
        res.writeHead(404);
        res.end('not found');
        return;
      }
      let raw = '';
      req.on('data', (c) => {
        raw += c;
      });
      req.on('end', () => {
        bodies.push(JSON.parse(raw));
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end(
          'data: {"choices":[{"delta":{"role":"assistant","content":"all done"}}]}\n\ndata: [DONE]\n\n',
        );
      });
    });
    await new Promise((resolve) =>
      server.listen(0, '127.0.0.1', () => resolve(undefined)),
    );
    const { port } = /** @type {import('node:net').AddressInfo} */ (
      server.address()
    );
    try {
      const io = makeIo();
      const done = runTui('', {
        provider: 'lmstudio',
        baseUrl: `http://127.0.0.1:${port}/v1`,
        cwd,
        stdin: io.stdin,
        stdout: io.stdout,
      });
      await waitFor(() => io.frame().includes('enter: send'));
      io.stdin.write(
        'explain:\x1b[200~TypeError: boom\r\n  at app.mjs:3\x1b[201~',
      );
      await waitFor(() => io.frame().includes('    at app.mjs:3'));
      await new Promise((resolve) => setTimeout(resolve, 40));
      assert.equal(bodies.length, 0, 'the paste did not send');

      io.stdin.write('\r');
      await waitFor(() => io.text().includes('all done'), 5000);
      const sent = bodies[0].messages.at(-1).content;
      assert.match(sent, /explain:TypeError: boom\n {2}at app\.mjs:3/);
      assert.match(io.frame(), /› explain:TypeError: boom/);

      const historyFile = join(cwd, '.kodr', 'prompt-history.json');
      const entries = () =>
        JSON.parse(readFileSync(historyFile, 'utf8')).entries.map(
          (entry) => entry.text,
        );
      await waitFor(() => io.frame().includes('idle'));
      assert.deepEqual(entries(), ['explain:TypeError: boom\n  at app.mjs:3']);
      io.stdin.write('/quit\r');
      await done;
      // Let the /quit entry's save land before the directory is removed.
      await waitFor(() => entries().length === 2);
    } finally {
      await new Promise((resolve) => server.close(resolve));
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it('Ctrl+P/N are ignored while an approval prompt is showing', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'kodr-tui-history-approval-'));
    let calls = 0;
    const server = createServer((req, res) => {
      if (req.url === '/v1/models') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"data":[{"id":"stub-loaded"}]}');
        return;
      }
      if (req.url !== '/v1/chat/completions') {
        res.writeHead(404);
        res.end('not found');
        return;
      }
      req.resume();
      req.on('end', () => {
        calls += 1;
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        if (calls === 1) {
          res.end(
            'data: {"choices":[{"delta":{"role":"assistant","tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"run_command","arguments":"{\\"command\\":\\"echo hi\\"}"}}]}}]}\n\ndata: [DONE]\n\n',
          );
          return;
        }
        res.end(
          'data: {"choices":[{"delta":{"role":"assistant","content":"all done"}}]}\n\ndata: [DONE]\n\n',
        );
      });
    });
    await new Promise((resolve) =>
      server.listen(0, '127.0.0.1', () => resolve(undefined)),
    );
    const { port } = /** @type {import('node:net').AddressInfo} */ (
      server.address()
    );
    try {
      const io = makeIo();
      const done = runTui('hello', {
        provider: 'lmstudio',
        baseUrl: `http://127.0.0.1:${port}/v1`,
        cwd,
        approveCommands: true,
        noSave: true,
        stdin: io.stdin,
        stdout: io.stdout,
      });
      await waitFor(() => io.frame().includes('run command:'), 5000);
      io.stdin.write('\x10\x10\x0e'); // Ctrl+P, Ctrl+P, Ctrl+N
      // A pasted "y" and a Shift+Enter neither answer nor edit anything.
      io.stdin.write('\x1b[200~y\x1b[201~\x1b[13;2u');
      await new Promise((resolve) => setTimeout(resolve, 40));
      assert.ok(io.frame().includes('run command:'), 'still waiting');
      io.stdin.write('n'); // deny; the recalled line must not have landed
      await waitFor(() => io.text().includes('all done'), 5000);
      await waitFor(() => !io.frame().includes('run command:'));
      // The input line (just above the hint) is still empty.
      assert.match(io.frame(), /─›\s+enter: send/, 'input line untouched');
      assert.ok(
        io.text().includes('not approved'),
        'the paste did not approve',
      );
      io.stdin.write('/quit\r');
      await done;
    } finally {
      await new Promise((resolve) => server.close(resolve));
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it('/model in the running TUI lists provider models with context info and /model <n> switches the header model', async (t) => {
    const server = createServer((req, res) => {
      if (req.url === '/api/v0/models') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            data: [
              {
                id: 'unloaded-first',
                state: 'not-loaded',
                max_context_length: 8192,
              },
              {
                id: 'loaded-best',
                state: 'loaded',
                loaded_context_length: 32768,
                max_context_length: 131072,
              },
              {
                id: 'qwen-32b',
                state: 'not-loaded',
                max_context_length: 65536,
              },
            ],
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });
    await new Promise((resolve) =>
      server.listen(0, '127.0.0.1', () => resolve(undefined)),
    );
    const { port } = /** @type {import('node:net').AddressInfo} */ (
      server.address()
    );
    const io = makeIo();
    const done = runTui('', {
      provider: 'lmstudio',
      baseUrl: `http://127.0.0.1:${port}/v1`,
      model: 'loaded-best',
      cwd: '.',
      promptHistoryMax: 0,
      stdin: io.stdin,
      stdout: io.stdout,
    });
    t.after(async () => {
      io.stdin.write('\x03\x03');
      await done;
      await new Promise((resolve) => server.close(resolve));
    });
    await waitFor(() => io.frame().includes('loaded-best'));
    io.stdin.write('/model\r');
    await waitFor(() => io.text().includes('available models'));
    const listed = io.text();
    assert.match(
      listed,
      /1\. loaded-best\s+loaded · 32768 \/ 131072 ctx · \(current\)/,
    );
    assert.match(listed, /2\. unloaded-first\s+8192 ctx/);
    assert.match(listed, /3\. qwen-32b\s+65536 ctx/);

    io.stdin.write('/model 3\r');
    await waitFor(() => io.text().includes('model set to qwen-32b'));
    await waitFor(() => io.frame().includes('kodr qwen-32b'));

    io.stdin.write('/model 9\r');
    await waitFor(() => io.text().includes('no model 9 in the last listing'));

    io.stdin.write('/quit\r');
    await done;
  });

  it('/model list <filter> narrows the listing and /model 1 picks from the filtered list', async (t) => {
    const server = createServer((req, res) => {
      if (req.url === '/api/v0/models') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            data: [
              { id: 'alpha-1', max_context_length: 4096 },
              { id: 'beta-2', max_context_length: 8192 },
              { id: 'beta-3', max_context_length: 16384 },
            ],
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });
    await new Promise((resolve) =>
      server.listen(0, '127.0.0.1', () => resolve(undefined)),
    );
    const { port } = /** @type {import('node:net').AddressInfo} */ (
      server.address()
    );
    const io = makeIo();
    const done = runTui('', {
      provider: 'lmstudio',
      baseUrl: `http://127.0.0.1:${port}/v1`,
      cwd: '.',
      promptHistoryMax: 0,
      modelListMax: 1,
      stdin: io.stdin,
      stdout: io.stdout,
    });
    t.after(async () => {
      io.stdin.write('\x03\x03');
      await done;
      await new Promise((resolve) => server.close(resolve));
    });
    io.stdin.write('/model list beta\r');
    await waitFor(() => io.text().includes('beta-2'));
    assert.match(io.text(), /1 more \(\/model list <filter> to narrow\)/);
    io.stdin.write('/model 1\r');
    await waitFor(() => io.text().includes('model set to beta-2'));
    await waitFor(() => io.frame().includes('kodr beta-2'));
    io.stdin.write('/quit\r');
    await done;
  });

  it('/model prints a notice without crashing when the provider is unreachable', async (t) => {
    const server = createServer();
    await new Promise((resolve) =>
      server.listen(0, '127.0.0.1', () => resolve(undefined)),
    );
    const { port } = /** @type {import('node:net').AddressInfo} */ (
      server.address()
    );
    await new Promise((resolve) => server.close(resolve));

    const io = makeIo();
    const done = runTui('', {
      provider: 'lmstudio',
      baseUrl: `http://127.0.0.1:${port}/v1`,
      cwd: '.',
      promptHistoryMax: 0,
      modelListTimeoutMs: 500,
      stdin: io.stdin,
      stdout: io.stdout,
    });
    t.after(async () => {
      io.stdin.write('\x03\x03\x03');
      await done;
    });
    io.stdin.write('/model\r');
    await waitFor(() => io.text().includes('could not list models:'));
    io.stdin.write('/quit\r');
    await done;
  });

  it('Ctrl+G suspends the alternate screen, seeds the draft into the editor, restores the screen, and updates the input without sending', async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'kodr-tui-edit-'));
    const script = join(dir, 'ed.mjs');
    const seenPath = join(dir, 'seen.txt');
    await writeFile(
      script,
      `
import { readFileSync, writeFileSync } from 'node:fs';
const target = process.argv[2];
writeFileSync(${JSON.stringify(seenPath)}, readFileSync(target, 'utf8'));
writeFileSync(target, 'line one\\nline two\\n');
`,
    );
    const io = makeIo();
    const done = runTui('', {
      ...baseOptions,
      editor: `"${process.execPath}" "${script}"`,
      stdin: io.stdin,
      stdout: io.stdout,
    });
    t.after(async () => {
      io.stdin.write('\x03\x03');
      await done;
      await rm(dir, { recursive: true, force: true });
    });

    await waitFor(() => io.frame().includes('enter: send'));
    io.stdin.write('initial draft');
    await waitFor(() => io.frame().includes('initial draft'));
    io.stdin.write('\x07'); // Ctrl+G
    await waitFor(() => io.frame().includes('line two'));
    assert.ok(io.raw().includes(TEARDOWN), 'suspended alt screen');
    assert.equal(readFileSync(seenPath, 'utf8'), 'initial draft');
    assert.match(io.frame(), /line one/);
    assert.doesNotMatch(io.frame(), /› line one.*──/, 'not auto-sent');

    io.stdin.write('\x15\x15\x15/quit\r');
    await done;
  });

  it('/edit opens the editor with seed text, and non-zero exit preserves the previous draft', async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'kodr-tui-slash-edit-'));
    const okScript = join(dir, 'ok.mjs');
    await writeFile(
      okScript,
      `
import { readFileSync, writeFileSync } from 'node:fs';
const prev = readFileSync(process.argv[2], 'utf8');
writeFileSync(process.argv[2], prev + ' expanded\\n');
`,
    );
    const failScript = join(dir, 'fail.mjs');
    await writeFile(failScript, 'process.exit(2);\n');

    const io1 = makeIo();
    const done1 = runTui('', {
      ...baseOptions,
      editor: `"${process.execPath}" "${okScript}"`,
      stdin: io1.stdin,
      stdout: io1.stdout,
    });
    t.after(async () => {
      io1.stdin.write('\x03\x03');
      await done1;
    });
    await waitFor(() => io1.frame().includes('enter: send'));
    io1.stdin.write('/edit seeded\r');
    await waitFor(() => io1.frame().includes('seeded expanded'));
    io1.stdin.write('\x15/quit\r');
    await done1;

    const io2 = makeIo();
    const done2 = runTui('', {
      ...baseOptions,
      editor: `"${process.execPath}" "${failScript}"`,
      stdin: io2.stdin,
      stdout: io2.stdout,
    });
    t.after(async () => {
      io2.stdin.write('\x03\x03');
      await done2;
      await rm(dir, { recursive: true, force: true });
    });
    await waitFor(() => io2.frame().includes('enter: send'));
    io2.stdin.write('keep me');
    await waitFor(() => io2.frame().includes('keep me'));
    io2.stdin.write('\x07');
    await waitFor(() => io2.text().includes('editor exited with status 2'));
    assert.match(io2.frame(), /keep me/);
    io2.stdin.write('\x15/quit\r');
    await done2;
  });

  it('missing editor prints a notice without leaving the alternate screen', async (t) => {
    const io = makeIo();
    const done = runTui('', {
      ...baseOptions,
      editor: '',
      stdin: io.stdin,
      stdout: io.stdout,
    });
    t.after(async () => {
      io.stdin.write('\x03\x03\x03');
      await done;
    });
    await waitFor(() => io.frame().includes('enter: send'));
    io.stdin.write('\x07');
    await waitFor(() => io.text().includes('no editor configured'));
    assert.equal(io.raw().includes(TEARDOWN), false);
    io.stdin.write('/quit\r');
    await done;
  });

  it('renders streamed fenced code blocks with language/block numbers and verbatim comments/bullets', async (t) => {
    const stub = await startStubModel(
      () => {},
      (res) => {
        const content = [
          'First:',
          '```py',
          '# comment',
          '- item',
          '```',
          'Second:',
          '```',
          'plain',
          '```',
        ].join('\n');
        res.end(
          `data: ${JSON.stringify({ choices: [{ delta: { role: 'assistant', content } }] })}\n\ndata: [DONE]\n\n`,
        );
      },
    );
    const cwd = await mkdtemp(join(tmpdir(), 'kodr-tui-fence-'));
    const io = makeIo();
    Object.assign(io.stdout, { rows: 24, columns: 80 });
    const done = runTui('show blocks', {
      provider: 'lmstudio',
      baseUrl: stub.baseUrl,
      cwd,
      promptHistoryMax: 0,
      stdin: io.stdin,
      stdout: io.stdout,
    });
    t.after(async () => {
      io.stdin.write('\x03\x03');
      await done;
      await stub.close();
      await rm(cwd, { recursive: true, force: true });
    });
    await waitFor(() => io.text().includes('┌─ #2'), 5000);
    const frame = io.frame();
    assert.ok(frame.includes('┌─ py · #1'));
    assert.ok(frame.includes('│ # comment'));
    assert.ok(frame.includes('│ - item'));
    assert.ok(frame.includes('└─'));
    assert.ok(frame.includes('┌─ #2'));
    assert.ok(frame.includes('│ plain'));
    io.stdin.write('/quit\r');
    await done;
  });

  it('Ctrl+F searches scrollback, jumps and steps across matches, Enter keeps the scroll position, and Esc restores live output', async (t) => {
    const io = makeIo();
    Object.assign(io.stdout, { rows: 10, columns: 80 });
    const done = runTui('/help', {
      ...baseOptions,
      stdin: io.stdin,
      stdout: io.stdout,
    });
    t.after(async () => {
      io.stdin.write('\x03\x03\x03');
      await done;
    });
    await waitFor(() => io.frame().includes('/quit'));
    io.stdin.write('my draft');
    await waitFor(() => io.frame().includes('my draft'));

    io.stdin.write('\x06'); // Ctrl+F
    await waitFor(() => io.frame().includes('find: type to search'));
    io.stdin.write('command');
    await waitFor(() => /find: command \(\d+\/\d+\)/.test(io.frame()));
    const countMatch = /find: command \((\d+)\/(\d+)\)/.exec(io.frame());
    assert.ok(countMatch && Number(countMatch[2]) >= 2);
    const total = Number(countMatch[2]);
    assert.equal(Number(countMatch[1]), total);
    assert.match(io.frame(), /lines below · Ctrl\+End: live/);
    assert.match(io.frame(), /my draft/);

    // Ctrl+F steps to the older match; Down steps back to newer.
    io.stdin.write('\x06');
    await waitFor(() =>
      io.frame().includes(`find: command (${total - 1}/${total})`),
    );
    io.stdin.write('\x1b[B'); // Down
    await waitFor(() =>
      io.frame().includes(`find: command (${total}/${total})`),
    );

    // Esc restores live output and leaves the draft untouched.
    io.stdin.write('\x1b');
    await waitFor(() => !io.frame().includes('find:'));
    await waitFor(() => !io.frame().includes('lines below'));
    assert.match(io.frame(), /my draft/);

    // /find jumps and Enter stays at the jumped scroll position.
    io.stdin.write('\x15/find verify\r');
    await waitFor(() => io.frame().includes('find: verify (2/2)'));
    io.stdin.write('\x06');
    await waitFor(() => io.frame().includes('find: verify (1/2)'));
    io.stdin.write('\r');
    await waitFor(() => !io.frame().includes('find:'));
    assert.match(io.frame(), /lines below · Ctrl\+End: live/);

    io.stdin.write('/quit\r');
    await done;
  });

  it('toggling Ctrl+O during Ctrl+F searches inside expanded tool output', async (t) => {
    const stub = await startStubModel(
      () => {},
      (res, chat) => {
        if (chat === 1) {
          res.end(
            'data: {"choices":[{"delta":{"role":"assistant","tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"read_file","arguments":"{\\"path\\":\\"notes.md\\"}"}}]}}]}\n\ndata: [DONE]\n\n',
          );
          return;
        }
        res.end(
          'data: {"choices":[{"delta":{"role":"assistant","content":"all done"}}]}\n\ndata: [DONE]\n\n',
        );
      },
    );
    const cwd = await mkdtemp(join(tmpdir(), 'kodr-tui-find-expand-'));
    await writeFile(join(cwd, 'notes.md'), 'alpha\nhidden_needle\nomega\n');
    const io = makeIo();
    Object.assign(io.stdout, { rows: 14, columns: 80 });
    const done = runTui('read notes', {
      provider: 'lmstudio',
      baseUrl: stub.baseUrl,
      cwd,
      promptHistoryMax: 0,
      stdin: io.stdin,
      stdout: io.stdout,
    });
    t.after(async () => {
      io.stdin.write('\x03\x03');
      await done;
      await stub.close();
      await rm(cwd, { recursive: true, force: true });
    });
    await waitFor(() => io.text().includes('all done'), 5000);
    io.stdin.write('\x06'); // Ctrl+F
    await waitFor(() => io.frame().includes('find: type to search'));
    io.stdin.write('hidden_needle');
    await waitFor(() => io.frame().includes('find: hidden_needle · no match'));
    io.stdin.write('\x0f'); // Ctrl+O expands tool output
    await waitFor(() => io.frame().includes('find: hidden_needle (1/1)'));
    assert.match(io.frame(), /│ hidden_needle/);
    io.stdin.write('\x1b');
    await waitFor(() => !io.frame().includes('find:'));
    io.stdin.write('/quit\r');
    await done;
  });

  it('hitting the turn limit enables /continue, /context keeps it enabled, and /continue finishes without a new user message while keeping lastPrompt and full-turn /undo', async (t) => {
    const cwd = await gitWorkspace('kodr-tui-continue-');
    const seenRequests = [];
    const stub = await startStubModel(
      (body) => {
        seenRequests.push(JSON.parse(body));
      },
      (res, chat) => {
        if (chat === 1) {
          res.end(writeFileChunk('notes.md', 'segment 1\n'));
          return;
        }
        res.end(
          'data: {"choices":[{"delta":{"role":"assistant","content":"finished cleanly"}}]}\n\ndata: [DONE]\n\n',
        );
      },
    );
    const io = makeIo();
    Object.assign(io.stdout, { rows: 24, columns: 120 });
    const done = runTui('build notes.md', {
      ...baseOptions,
      cwd,
      baseUrl: stub.baseUrl,
      maxToolTurns: 1,
      contextWindow: 0,
      noSave: true,
      stdin: io.stdin,
      stdout: io.stdout,
    });
    t.after(async () => {
      io.stdin.write('\x03\x03');
      await done;
      await stub.close();
      await rm(cwd, { recursive: true, force: true });
    });

    await waitFor(() => io.text().includes('stopped after 1 tool turns'), 5000);
    await waitFor(
      () => io.frame().includes('/continue: keep going · enter: send'),
      5000,
    );
    assert.ok(io.text().includes('↳ /continue to keep going'));

    // Inspection command /context leaves /continue available.
    io.stdin.write('/context\r');
    await waitFor(() => io.text().includes('context window:'), 5000);
    assert.ok(io.frame().includes('/continue: keep going · enter: send'));

    // /continue finishes the turn without appending a new user message.
    io.stdin.write('/continue\r');
    await waitFor(() => io.text().includes('finished cleanly'), 5000);
    await waitFor(
      () =>
        !io.frame().includes('/continue: keep going') &&
        io.frame().includes('enter: send'),
      5000,
    );
    assert.equal(seenRequests.length, 2);
    const secondMessages = seenRequests[1].messages;
    const userMessages = secondMessages.filter((m) => m.role === 'user');
    assert.equal(userMessages.length, 1);
    assert.equal(userMessages[0].content, 'build notes.md');
    assert.equal(secondMessages.at(-1).role, 'tool');

    // /undo still reverts segment 1's file even though segment 2 made no writes.
    io.stdin.write('/undo\r');
    await waitFor(() => io.text().includes('delete notes.md'), 5000);
    io.stdin.write('y');
    await waitFor(() => io.text().includes('undid 1 file'), 5000);

    // /retry still replays the original prompt, not "/continue".
    io.stdin.write('/retry\r');
    await waitFor(() => seenRequests.length >= 3, 5000);
    const retryUsers = seenRequests[2].messages.filter(
      (m) => m.role === 'user',
    );
    assert.equal(retryUsers.length, 1);
    assert.match(retryUsers[0].content, /^build notes\.md/);

    io.stdin.write('/quit\r');
    await done;
  });

  it('starting the TUI or /resume on a saved tool-limit run enables /continue', async (t) => {
    const cwd = await mkdtemp(join(tmpdir(), 'kodr-tui-continue-resume-'));
    const runsDir = join(cwd, '.kodr', 'runs');
    await mkdir(runsDir, { recursive: true });
    const saved = {
      timestamp: '2026-12-06T00:00:00.000Z',
      stoppedReason: 'tool-limit',
      filesChanged: ['a.txt'],
      messages: [
        { role: 'system', content: 'sys' },
        { role: 'user', content: 'earlier task' },
        {
          role: 'assistant',
          content: '',
          tool_calls: [
            {
              id: 'c1',
              type: 'function',
              function: { name: 'list_files', arguments: '{"path":"."}' },
            },
          ],
        },
        { role: 'tool', tool_call_id: 'c1', content: '{"files":[]}' },
      ],
    };
    await writeFile(
      join(runsDir, '2026-12-06T00-00-00-000Z-aaaaaaaa.json'),
      JSON.stringify(saved),
    );

    const io1 = makeIo();
    Object.assign(io1.stdout, { rows: 24, columns: 120 });
    const done1 = runTui('', {
      ...baseOptions,
      cwd,
      runsDir,
      priorMessages: saved.messages.slice(1),
      priorStoppedReason: 'tool-limit',
      priorFilesChanged: ['a.txt'],
      stdin: io1.stdin,
      stdout: io1.stdout,
    });
    t.after(async () => {
      io1.stdin.write('\x03\x03');
      await done1;
      await rm(cwd, { recursive: true, force: true });
    });
    await waitFor(
      () => io1.frame().includes('/continue: keep going · enter: send'),
      5000,
    );
    io1.stdin.write('/quit\r');
    await done1;

    const io2 = makeIo();
    Object.assign(io2.stdout, { rows: 24, columns: 120 });
    const done2 = runTui('', {
      ...baseOptions,
      cwd,
      runsDir,
      stdin: io2.stdin,
      stdout: io2.stdout,
    });
    t.after(async () => {
      io2.stdin.write('\x03\x03');
      await done2;
    });
    await waitFor(() => io2.frame().includes('enter: send'), 5000);
    assert.ok(!io2.frame().includes('/continue: keep going'));
    io2.stdin.write('/resume\r');
    await waitFor(() => io2.text().includes('earlier task'), 5000);
    io2.stdin.write('/resume 1\r');
    await waitFor(
      () => io2.frame().includes('/continue: keep going · enter: send'),
      5000,
    );
    io2.stdin.write('/quit\r');
    await done2;
  });
});

function git(cwd, ...args) {
  const result = spawnSync(
    'git',
    ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args],
    { cwd, encoding: 'utf8' },
  );
  assert.equal(result.status, 0, result.stderr);
}

// A temp git repository with one commit.
async function gitWorkspace(prefix) {
  const cwd = await mkdtemp(join(tmpdir(), prefix));
  git(cwd, 'init', '-q');
  git(cwd, 'commit', '-q', '--allow-empty', '-m', 'init');
  return cwd;
}

// One streamed answer calling write_file with the content.
function writeFileChunk(path, content) {
  const args = JSON.stringify(JSON.stringify({ path, content }));
  return `data: {"choices":[{"delta":{"role":"assistant","tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"write_file","arguments":${args}}}]}}]}\n\ndata: [DONE]\n\n`;
}

// One streamed answer calling run_command with the command.
function runCommandChunk(command) {
  const args = JSON.stringify(JSON.stringify({ command }));
  return `data: {"choices":[{"delta":{"role":"assistant","tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"run_command","arguments":${args}}}]}}]}\n\ndata: [DONE]\n\n`;
}

// The stub model's first answer writes notes.md (a, b); every later one
// just answers.
function writeNotesThenAnswer(res, chat) {
  if (chat === 1) {
    res.end(
      'data: {"choices":[{"delta":{"role":"assistant","tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"write_file","arguments":"{\\"path\\":\\"notes.md\\",\\"content\\":\\"a\\\\nb\\\\n\\"}"}}]}}]}\n\ndata: [DONE]\n\n',
    );
    return;
  }
  res.end(
    'data: {"choices":[{"delta":{"role":"assistant","content":"done"}}]}\n\ndata: [DONE]\n\n',
  );
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * A local stand-in for the model server. onChat runs with each chat
 * request's body once it has arrived; respond, when given, answers it (with
 * the 1-based chat count) -- otherwise the request never ends unless it is
 * aborted.
 * @param {(body: string) => void} onChat
 * @param {(res: import('node:http').ServerResponse, chat: number) => void} [respond]
 */
async function startStubModel(onChat, respond) {
  let requests = 0;
  let chats = 0;
  const server = createServer((req, res) => {
    requests += 1;
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"data":[{"id":"stub-loaded"}]}');
      return;
    }
    if (req.url !== '/v1/chat/completions') {
      res.writeHead(404);
      res.end('not found');
      return;
    }
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      chats += 1;
      onChat(body);
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      if (respond) {
        respond(res, chats);
      }
    });
  });
  await new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve(undefined)),
  );
  const { port } = /** @type {import('node:net').AddressInfo} */ (
    server.address()
  );
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests: () => requests,
    chats: () => chats,
    close: () => {
      server.closeAllConnections();
      return new Promise((resolve) => server.close(resolve));
    },
  };
}
