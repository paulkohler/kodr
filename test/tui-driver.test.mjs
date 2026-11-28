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
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { describe, it } from 'node:test';

import { runTui } from '../src/tui.mjs';
import {
  ALT_SCROLL_OFF,
  ALT_SCROLL_ON,
  MOUSE_OFF,
  MOUSE_ON,
} from '../src/tui-input.mjs';

const TEARDOWN = `${MOUSE_OFF}${ALT_SCROLL_OFF}\x1b[?25h\x1b[r\x1b[?1049l`;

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

const baseOptions = { provider: 'lmstudio', model: 'test-model', cwd: '.' };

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
    await waitFor(() => io.frame().includes('/help, /?'));
    io.stdin.write('\x1b[1;5F');
    await waitFor(() => !io.frame().includes('lines below'));
    io.stdin.write('\x1b[1;5H');
    await waitFor(() => io.frame().includes('lines below'));
    io.stdin.write('\x1b[6~');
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
        runTui('/help', { stdin: new PassThrough(), stdout: process.stdout, mouse: true });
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
    io.stdin.write('\x03\x03');
    await done;
    assert.ok(io.raw().endsWith(TEARDOWN));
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
});
