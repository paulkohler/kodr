/**
 * Plain (ANSI-free) terminal output -- specs/plain-output.yaml.
 *
 * The incident: an unattended `kodr loop` redirected to a file, monitored with
 * grep, and every notice still carried colour codes -- `grep 'verify: pass'`
 * found nothing. These tests hold the colour decision (colorEnabled), the
 * pure format.mjs builders with { color: false }, the terminal reporter, and
 * the CLI wiring end to end through a piped subprocess.
 */

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { buildRunOptions, parseArgs, streamColor } from '../src/cli.mjs';
import {
  colorEnabled,
  formatDoctorReport,
  formatHealTurn,
  formatHeartbeat,
  formatModelsList,
  formatNotice,
  formatSimpleModelsList,
  formatStats,
  formatSummary,
  formatToolCall,
  formatToolResult,
  formatVerification,
} from '../src/format.mjs';
import { runReviewPass } from '../src/harness.mjs';
import {
  createJsonReporter,
  createTerminalReporter,
} from '../src/reporter.mjs';
import { reviewStderrReporter } from '../src/review.mjs';
import { createFakeStream } from './capture-reporter.mjs';

const ESC = '\x1b[';
const CLI = fileURLToPath(new URL('../bin/kodr.mjs', import.meta.url));

function strip(text) {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping ANSI
  return text.replace(/\x1b\[[0-9;]*m/g, '');
}

describe('colorEnabled', () => {
  it('is false when NO_COLOR is set to a non-empty value, even on a TTY', () => {
    assert.equal(colorEnabled({ env: { NO_COLOR: '1' }, isTTY: true }), false);
    assert.equal(
      colorEnabled({ env: { NO_COLOR: 'yes' }, isTTY: true }),
      false,
    );
  });

  it('treats an empty NO_COLOR as unset, so a TTY keeps colour', () => {
    assert.equal(colorEnabled({ env: { NO_COLOR: '' }, isTTY: true }), true);
  });

  it('is false when the stream is not a TTY (isTTY false or undefined)', () => {
    assert.equal(colorEnabled({ env: {}, isTTY: false }), false);
    assert.equal(colorEnabled({ env: {}, isTTY: undefined }), false);
    assert.equal(colorEnabled({ env: {} }), false);
  });

  it('is true on a TTY with NO_COLOR and FORCE_COLOR unset', () => {
    assert.equal(colorEnabled({ env: {}, isTTY: true }), true);
  });

  it('honours FORCE_COLOR on a non-TTY, ignores FORCE_COLOR=0 and empty, and lets NO_COLOR win', () => {
    assert.equal(
      colorEnabled({ env: { FORCE_COLOR: '1' }, isTTY: false }),
      true,
    );
    assert.equal(
      colorEnabled({ env: { FORCE_COLOR: '0' }, isTTY: false }),
      false,
    );
    assert.equal(
      colorEnabled({ env: { FORCE_COLOR: '' }, isTTY: false }),
      false,
    );
    // FORCE_COLOR=0 is not "force off": colour still follows the TTY.
    assert.equal(
      colorEnabled({ env: { FORCE_COLOR: '0' }, isTTY: true }),
      true,
    );
    assert.equal(
      colorEnabled({ env: { NO_COLOR: '1', FORCE_COLOR: '1' }, isTTY: true }),
      false,
    );
  });

  it('streamColor reads the given stream and env at the CLI boundary', () => {
    assert.equal(streamColor({ isTTY: true }, {}), true);
    assert.equal(streamColor({ isTTY: true }, { NO_COLOR: '1' }), false);
    assert.equal(streamColor({}, {}), false);
  });
});

// One call per exported builder, with the arguments it needs to reach every
// coloured branch (pass and fail, errors, commits, headroom, reviewers).
const stats = {
  total: 2,
  stoppedReasonCounts: { complete: 2 },
  noOpRate: 0,
  healAttemptedRate: 0.5,
  healSuccessRate: 1,
  compactionRate: 0,
  avgCompactions: 0,
  retryRate: 0,
  avgRetries: 0,
  verifyAttemptedRate: 1,
  verifyPassRate: 0.5,
  reviewAttemptedRate: 0.5,
  reviewPassRate: 1,
  reviewGroundedRate: 1,
  reviewVerdictMissingRate: 0,
  reviewModels: [
    {
      model: 'reviewer',
      attempted: 1,
      passRate: 1,
      groundedRate: 1,
      verdictMissingRate: 0,
    },
  ],
  avgToolTurns: 3,
  avgDurationMs: 1200,
  totalUsage: { prompt: 10, completion: 5, cost: 0.01 },
};

const builders = {
  formatToolCall: (o) => formatToolCall('read_file', { path: 'a.mjs' }, o),
  formatToolCallSearch: (o) =>
    formatToolCall('search', { pattern: 'x', glob: '*.mjs' }, o),
  formatToolResultOk: (o) =>
    formatToolResult('read_file', { content: 'a\nb' }, o),
  formatToolResultError: (o) =>
    formatToolResult('read_file', { error: 'nope' }, o),
  formatNotice: (o) => formatNotice('kodr loop: task 1/2 attempt 1/3', o),
  formatHeartbeat: (o) => formatHeartbeat('npm test', 31000, o),
  formatVerificationPass: (o) =>
    formatVerification({ passed: true, output: '', command: 'npm test' }, o),
  formatVerificationFail: (o) =>
    formatVerification({ passed: false, output: 'boom', command: 'npm t' }, o),
  formatHealTurn: (o) => formatHealTurn(1, 3, o),
  formatSummary: (o) =>
    formatSummary(
      {
        filesChanged: ['a.mjs'],
        verification: { passed: true },
        healed: false,
        retries: 1,
        commits: {
          raw: { committed: true, sha: '0123456789abcdef' },
          fix: { error: 'hook rejected' },
        },
        usage: { prompt: 10, completion: 5, cost: 0.01 },
      },
      o,
    ),
  formatModelsList: (o) =>
    formatModelsList(
      [
        {
          id: 'm',
          state: 'loaded',
          loaded_context_length: 4096,
          max_context_length: 32768,
        },
        { id: 'n', state: 'not-loaded', max_context_length: 8192 },
      ],
      'http://localhost:1234/v1',
      o,
    ),
  formatModelsListEmpty: (o) => formatModelsList([], undefined, o),
  formatSimpleModelsList: (o) =>
    formatSimpleModelsList([{ id: 'm' }], 'openrouter', 'http://x', o),
  formatSimpleModelsListEmpty: (o) =>
    formatSimpleModelsList([], 'openrouter', '', o),
  formatDoctorReport: (o) =>
    formatDoctorReport(
      {
        ok: false,
        checks: [
          { name: 'a', status: 'ok', detail: 'fine' },
          { name: 'b', status: 'warn', detail: 'hmm' },
          { name: 'c', status: 'fail', detail: 'bad' },
        ],
      },
      o,
    ),
  formatStats: (o) => formatStats(stats, o),
  formatStatsEmpty: (o) => formatStats({ ...stats, total: 0 }, o),
};

describe('format.mjs builders with { color: false }', () => {
  for (const [name, build] of Object.entries(builders)) {
    it(`${name} emits no escape sequence and the same text as its coloured form`, () => {
      const plain = build({ color: false });
      const coloured = build({ color: true });
      assert.ok(!plain.includes(ESC), `escape in ${JSON.stringify(plain)}`);
      assert.equal(plain, strip(coloured));
    });
  }

  it('called without options keep the historical coloured output', () => {
    for (const [name, build] of Object.entries(builders)) {
      assert.equal(build(undefined), build({ color: true }), name);
      assert.ok(build(undefined).includes(ESC), name);
    }
  });

  it('the summary reads `verify: pass` verbatim, the grep the monitor ran', () => {
    const plain = builders.formatSummary({ color: false });
    assert.match(plain, /^verify: pass$/m);
  });
});

function chrome(reporter) {
  reporter.notice('kodr loop: task 1/2 attempt 1/3');
  reporter.toolCall({ name: 'read_file', args: { path: 'a.mjs' } });
  reporter.toolResult({ name: 'read_file', result: { content: 'x' } });
  reporter.heartbeat({ label: 'npm test', elapsedMs: 31000 });
  reporter.compaction({ promptTokens: 9000, limit: 8000 });
  reporter.verification({ passed: true, output: '', command: 'npm test' });
  reporter.healTurn({ turn: 1, max: 3 });
  reporter.summary({ verification: { passed: true }, filesChanged: ['a'] });
}

describe('createTerminalReporter colour', () => {
  it('with color false writes every chrome line with no escape sequence', () => {
    const stdout = createFakeStream();
    const stderr = createFakeStream();
    chrome(createTerminalReporter({ stdout, stderr, color: false }));
    const text = stderr.text();
    assert.ok(!text.includes(ESC), JSON.stringify(text));
    assert.match(text, /^note kodr loop: task 1\/2 attempt 1\/3$/m);
    assert.match(text, /^verify: pass$/m);
    assert.match(text, /^verify pass npm test$/m);
    assert.match(text, /^tool read_file a\.mjs$/m);
  });

  it('with color true, or omitted, keeps the coloured bytes', () => {
    const plainErr = createFakeStream();
    chrome(
      createTerminalReporter({
        stdout: createFakeStream(),
        stderr: plainErr,
        color: false,
      }),
    );
    for (const color of [true, undefined]) {
      const stderr = createFakeStream();
      chrome(
        createTerminalReporter({ stdout: createFakeStream(), stderr, color }),
      );
      assert.ok(stderr.text().includes(ESC));
      assert.equal(strip(stderr.text()), plainErr.text());
    }
  });

  it('with color false still passes streamed tokens through untouched', () => {
    const stdout = createFakeStream();
    const reporter = createTerminalReporter({
      stdout,
      stderr: createFakeStream(),
      color: false,
    });
    reporter.token('model \x1b[1mtext\x1b[0m');
    reporter.turnEnd({ completed: true });
    assert.equal(stdout.text(), 'model \x1b[1mtext\x1b[0m\n');
  });
});

describe('createJsonReporter is unaffected by colour', () => {
  it('emits no escape sequence for the same events', () => {
    const out = createFakeStream();
    const reporter = createJsonReporter({ out });
    chrome(reporter);
    assert.ok(!out.text().includes(ESC));
    for (const line of out.text().trim().split('\n')) {
      JSON.parse(line);
    }
  });
});

describe('colour threading', () => {
  it('buildRunOptions carries the CLI colour decision into run() options', () => {
    const args = parseArgs(['loop']);
    assert.equal(buildRunOptions(args, '/tmp', false, false).color, false);
    assert.equal(buildRunOptions(args, '/tmp', false, true).color, true);
  });

  it('runReviewPass forwards color to the review', async () => {
    const seen = [];
    const client = /** @type {import('../src/provider.mjs').Provider} */ ({
      capabilities: { modelLifecycle: false },
    });
    for (const color of [false, undefined]) {
      await runReviewPass({
        cwd: '/tmp',
        client,
        reviewModel: 'reviewer',
        buildContextWindow: 8192,
        startedAt: new Date(),
        maxRunMs: 60000,
        filesChanged: ['a.mjs'],
        color,
        runReviewFn: async (params) => {
          seen.push(params.color);
          return { skipped: true };
        },
      });
    }
    assert.deepEqual(seen, [false, true]);
  });

  it("runReview's default stderr reporter honours color false", () => {
    const stream = createFakeStream();
    const reporter = reviewStderrReporter({ color: false, stream });
    reporter.token('looking');
    reporter.notice('review: pass');
    assert.equal(stream.text(), 'lookingnote review: pass\n');

    const coloured = createFakeStream();
    reviewStderrReporter({ stream: coloured }).notice('review: pass');
    assert.ok(coloured.text().includes(ESC));
  });
});

// --- subprocess: the real CLI, piped, the way the monitor saw it ---

const exec = promisify(execFile);

function childEnv(extra) {
  const env = { ...process.env, ...extra };
  for (const key of ['NO_COLOR', 'FORCE_COLOR']) {
    if (!(key in extra)) {
      delete env[key];
    }
  }
  return env;
}

describe('kodr subprocess output', () => {
  it('`kodr stats` piped prints no escape; NO_COLOR also suppresses it; FORCE_COLOR restores it', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'kodr-plain-stats-'));
    try {
      const args = [CLI, 'stats', '--cwd', cwd];
      const piped = await exec(process.execPath, args, { env: childEnv({}) });
      assert.equal(piped.stdout, 'note No run records found.\n');

      const noColor = await exec(process.execPath, args, {
        env: childEnv({ NO_COLOR: '1', FORCE_COLOR: '1' }),
      });
      assert.equal(noColor.stdout, 'note No run records found.\n');

      const forced = await exec(process.execPath, args, {
        env: childEnv({ FORCE_COLOR: '1' }),
      });
      assert.ok(forced.stdout.includes(ESC));
      assert.equal(strip(forced.stdout), piped.stdout);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it('`kodr run` piped writes its terminal chrome with no escape (run() honours color false)', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'kodr-plain-run-'));
    const model = await startTextOnlyModel();
    try {
      const args = [
        CLI,
        'run',
        'do work',
        '--cwd',
        cwd,
        '--provider',
        'lmstudio',
        '--base-url',
        model.baseUrl,
        '--model',
        'test',
        '--no-save',
      ];
      const piped = await exec(process.execPath, args, { env: childEnv({}) });
      assert.match(piped.stderr, /^---$/m);
      assert.ok(!piped.stderr.includes(ESC), JSON.stringify(piped.stderr));
      assert.equal(piped.stdout, 'done\n');

      const forced = await exec(process.execPath, args, {
        env: childEnv({ FORCE_COLOR: '1' }),
      });
      assert.ok(forced.stderr.includes(ESC));
    } finally {
      await model.close();
      await rm(cwd, { recursive: true, force: true });
    }
  });
});

// A local stand-in for an OpenAI-compatible endpoint that streams one text
// reply -- the same fixture test/harness.test.mjs uses for wiring tests.
async function startTextOnlyModel() {
  const server = createServer((req, res) => {
    if (req.url === '/api/v0/models') {
      res.writeHead(404);
      res.end('not found');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end(
      'data: {"choices":[{"delta":{"role":"assistant","content":"done"}}]}\n\n' +
        'data: [DONE]\n\n',
    );
  });
  await new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve(undefined)),
  );
  const { port } = /** @type {import('node:net').AddressInfo} */ (
    server.address()
  );
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
