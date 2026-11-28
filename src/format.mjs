/**
 * Terminal output formatting.
 * Renders tool calls, model responses, diagnostics, and results
 * in a compact, readable format for the terminal.
 *
 * Every exported builder takes a trailing `{ color }` option
 * (specs/plain-output.yaml). color true (the default) is the historical ANSI
 * styling; color false is the same text with every escape omitted, for output
 * that is piped, redirected, or under NO_COLOR. The builders never read the
 * environment or a stream themselves -- the CLI decides once, with
 * colorEnabled(), and passes the answer down.
 */

import { hasContextHeadroom } from './model.mjs';

/** @typedef {import('./stats.mjs').Stats} Stats */
/** @typedef {{ color?: boolean }} FormatOptions */
/** @typedef {{ reset: string, dim: string, bold: string, green: string, red: string, yellow: string, cyan: string }} Palette */

/** @type {Palette} */
const ANSI = {
  reset: '\x1b[0m',
  dim: '\x1b[2m',
  bold: '\x1b[1m',
  green: '\x1b[32m',
  red: '\x1b[31m',
  yellow: '\x1b[33m',
  cyan: '\x1b[36m',
};

/** @type {Palette} */
const PLAIN = {
  reset: '',
  dim: '',
  bold: '',
  green: '',
  red: '',
  yellow: '',
  cyan: '',
};

/**
 * The palette for a builder call: ANSI unless color is explicitly false.
 * @param {FormatOptions} [options]
 * @returns {Palette}
 */
function palette(options = {}) {
  if (options.color === false) {
    return PLAIN;
  }
  return ANSI;
}

/**
 * Whether Kodr's human-readable output to a stream should carry ANSI colour
 * (specs/plain-output.yaml). Pure: the caller supplies the environment and
 * the stream's isTTY. NO_COLOR (non-empty) wins; then FORCE_COLOR (non-empty,
 * not "0") forces colour on; otherwise colour follows isTTY.
 * @param {{ env?: Record<string, string|undefined>, isTTY?: boolean }} params
 * @returns {boolean}
 */
export function colorEnabled({ env = {}, isTTY = false }) {
  if (env.NO_COLOR) {
    return false;
  }
  if (env.FORCE_COLOR && env.FORCE_COLOR !== '0') {
    return true;
  }
  return Boolean(isTTY);
}

/**
 * Format a tool call for terminal display (one compact line).
 * @param {string} name - Tool name
 * @param {object} args - Tool arguments
 * @param {FormatOptions} [options]
 * @returns {string}
 */
export function formatToolCall(name, args, options) {
  const s = palette(options);
  const summary = summariseArgs(name, args, s);
  return `${s.dim}tool${s.reset} ${s.cyan}${name}${s.reset} ${summary}`;
}

/**
 * Format a tool result for terminal display.
 * @param {string} name - Tool name
 * @param {{ error?: string, content?: string, files?: Array, matches?: Array, exitCode?: number, image?: { path: string } }} result - Tool result
 * @param {FormatOptions} [options]
 * @returns {string}
 */
export function formatToolResult(name, result, options) {
  const s = palette(options);
  if (result.error) {
    return `${s.dim}  -> ${s.red}error:${s.reset} ${result.error}`;
  }
  const preview = summariseResult(name, result, s);
  return `${s.dim}  -> ${s.green}ok${s.reset} ${preview}`;
}

/**
 * Format a one-line notice (warnings, non-fatal diagnostics).
 * @param {string} text
 * @param {FormatOptions} [options]
 * @returns {string}
 */
export function formatNotice(text, options) {
  const s = palette(options);
  return `${s.yellow}note${s.reset} ${text}`;
}

/**
 * Format a heartbeat notice for a long-running Stop hook, so a genuine long
 * wait (a slow test suite) is distinguishable from a stuck harness without
 * needing to inspect processes from outside.
 * @param {string} name - Hook name
 * @param {number} elapsedMs
 * @param {FormatOptions} [options]
 * @returns {string}
 */
export function formatHeartbeat(name, elapsedMs, options) {
  const s = palette(options);
  const seconds = Math.round(elapsedMs / 1000);
  return `${s.dim}… ${name} still running (${seconds}s)${s.reset}`;
}

/**
 * Format verification result.
 * @param {{ passed: boolean, output: string, command: string }} result
 * @param {FormatOptions} [options]
 * @returns {string}
 */
export function formatVerification(result, options) {
  const s = palette(options);
  const icon = passFail(result.passed, s);
  const lines = [
    `\n${s.bold}verify${s.reset} ${icon} ${s.dim}${result.command}${s.reset}`,
  ];
  if (!result.passed && result.output) {
    const trimmed = result.output.slice(0, 2000);
    lines.push(trimmed);
  }
  return lines.join('\n');
}

/**
 * The coloured pass/fail word shared by the verify line and the summary.
 * @param {boolean} passed
 * @param {Palette} s
 * @returns {string}
 */
function passFail(passed, s) {
  if (passed) {
    return `${s.green}pass${s.reset}`;
  }
  return `${s.red}fail${s.reset}`;
}

/**
 * Format heal turn header.
 * @param {number} turn - Current turn number
 * @param {number} max - Maximum turns
 * @param {FormatOptions} [options]
 * @returns {string}
 */
export function formatHealTurn(turn, max, options) {
  const s = palette(options);
  return `\n${s.yellow}heal${s.reset} turn ${turn}/${max}`;
}

/**
 * Format a run summary.
 * @param {{ filesChanged?: string[], verification?: { passed: boolean }, healed?: boolean, retries?: number, commits?: { raw?: object, fix?: object }, usage?: { prompt: number, completion: number, cost: number }, lastCall?: { prompt: number, completion: number } }} result
 * @param {FormatOptions} [options]
 * @returns {string}
 */
export function formatSummary(result, options) {
  const s = palette(options);
  const lines = [`\n${s.bold}---${s.reset}`];

  if (result.filesChanged && result.filesChanged.length > 0) {
    lines.push(`${s.dim}files:${s.reset} ${result.filesChanged.join(', ')}`);
  }

  if (result.verification) {
    const icon = passFail(result.verification.passed, s);
    lines.push(`${s.dim}verify:${s.reset} ${icon}`);
  }

  if (result.healed !== undefined) {
    lines.push(`${s.dim}healed:${s.reset} ${result.healed}`);
  }

  if (result.retries) {
    lines.push(`${s.dim}retries:${s.reset} ${result.retries}`);
  }

  if (result.commits) {
    lines.push(...formatCommitLines(result.commits, s));
  }

  // The last call, not the run's sums: summing every call's prompt re-counts
  // the whole history each turn, so it says nothing about the context's size.
  const last = result.lastCall;
  if (last) {
    lines.push(
      `${s.dim}tokens (last call):${s.reset} ${last.prompt} in / ${last.completion} out`,
    );
  }
  const cost = result.usage?.cost;
  if (cost) {
    lines.push(`${s.dim}cost:${s.reset} ${formatCost(cost)}`);
  }

  return lines.join('\n');
}

/**
 * Format a USD cost value (OpenRouter's usage.cost; always 0 for a local
 * backend like LM Studio, which has none). Four decimal places -- a single
 * turn is commonly a fraction of a cent, and rounding to 2dp would show
 * "$0.00" for real, nonzero spend.
 * @param {number} cost
 * @returns {string}
 */
export function formatCost(cost) {
  return `$${cost.toFixed(4)}`;
}

/**
 * Lines for raw-then-fix commit mode's result -- a rejected hook or a
 * failed `git add`/`git commit` is actionable and must not be silently
 * absorbed into the result object with no visible signal. A clean skip
 * (no files changed, nothing to commit) stays quiet.
 * @param {{ raw?: { committed?: boolean, sha?: string, error?: string }, fix?: { committed?: boolean, sha?: string, error?: string } }} commits
 * @param {Palette} s
 * @returns {string[]}
 */
function formatCommitLines(commits, s) {
  const lines = [];
  for (const [label, commit] of Object.entries(commits)) {
    if (!commit) {
      continue;
    }
    if (commit.committed) {
      lines.push(
        `${s.dim}commit (${label}):${s.reset} ${s.green}${commit.sha.slice(0, 8)}${s.reset}`,
      );
    } else if (commit.error) {
      lines.push(
        `${s.dim}commit (${label}):${s.reset} ${s.red}failed${s.reset} ${commit.error}`,
      );
    }
  }
  return lines;
}

/**
 * Format the model listing for `kodr models`: each model with its load state
 * and loaded/max context windows, flagging any loaded model that has unused
 * context headroom.
 * @param {Array} models - The `data` array from /api/v0/models
 * @param {string} [baseUrl]
 * @param {FormatOptions} [options]
 * @returns {string}
 */
export function formatModelsList(models, baseUrl, options) {
  const s = palette(options);
  const url = baseUrl || 'http://localhost:1234/v1';
  if (!models || models.length === 0) {
    return `${formatNotice(`No models reported by ${url} — is LM Studio running with its /api/v0/models endpoint available?`, options)}`;
  }

  const lines = [
    `${s.bold}LM Studio models${s.reset} ${s.dim}${url}${s.reset}`,
    '',
  ];
  let anyHeadroom = false;

  for (const model of models) {
    const loaded = model.state === 'loaded';
    const dot = loaded ? `${s.green}●${s.reset}` : `${s.dim}○${s.reset}`;
    lines.push(`  ${dot} ${model.id}  ${modelContextSummary(model, s)}`);
    if (
      loaded &&
      hasContextHeadroom(model.loaded_context_length, model.max_context_length)
    ) {
      anyHeadroom = true;
    }
  }

  if (anyHeadroom) {
    lines.push('');
    lines.push(
      `${s.yellow}⚠${s.reset} ${s.dim}A loaded model below its max can be reloaded with a larger context length in LM Studio. A bigger window means longer sessions and fewer compactions, at the cost of more memory.${s.reset}`,
    );
  }
  return lines.join('\n');
}

/**
 * Format the model listing for `kodr models` on a provider with no
 * richModels/context-probing capability (e.g. OpenRouter) -- just the
 * model ids, no load state or context window (nothing to report).
 * @param {Array<{ id: string }>} models
 * @param {string} providerName
 * @param {string} [baseUrl]
 * @param {FormatOptions} [options]
 * @returns {string}
 */
export function formatSimpleModelsList(models, providerName, baseUrl, options) {
  const s = palette(options);
  const url = baseUrl || '';
  if (!models || models.length === 0) {
    return `${formatNotice(`No models reported by ${providerName}${url ? ` at ${url}` : ''}.`, options)}`;
  }

  const lines = [
    `${s.bold}${providerName} models${s.reset}${url ? ` ${s.dim}${url}${s.reset}` : ''}`,
    '',
  ];
  for (const model of models) {
    lines.push(`  ${s.dim}○${s.reset} ${model.id}`);
  }
  return lines.join('\n');
}

/**
 * @param {{ state?: string, loaded_context_length?: number, max_context_length?: number }} model
 * @param {Palette} s
 * @returns {string}
 */
function modelContextSummary(model, s) {
  const max = Number.isInteger(model.max_context_length)
    ? model.max_context_length
    : null;

  if (
    model.state === 'loaded' &&
    Number.isInteger(model.loaded_context_length)
  ) {
    const loaded = model.loaded_context_length;
    let summary = `${s.dim}loaded ${s.reset}${loaded}${s.dim} / ${max ?? '?'} max${s.reset}`;
    if (hasContextHeadroom(loaded, max)) {
      summary += ` ${s.yellow}⚠ ${Math.floor(max / loaded)}× headroom${s.reset}`;
    }
    return summary;
  }
  return `${s.dim}${max ?? '?'} max${s.reset}`;
}

/**
 * Format a `kodr doctor` report.
 * @param {{ checks: Array<{ name: string, status: string, detail: string }>, ok: boolean }} report
 * @param {FormatOptions} [options]
 * @returns {string}
 */
export function formatDoctorReport(report, options) {
  const s = palette(options);
  const lines = [`${s.bold}kodr doctor${s.reset}`, ''];
  for (const check of report.checks) {
    lines.push(
      `  ${statusIcon(check.status, s)} ${check.name}${s.dim} -- ${check.detail}${s.reset}`,
    );
  }
  lines.push('');
  lines.push(
    report.ok
      ? `${s.green}ok${s.reset}`
      : `${s.red}failed -- see the checks above${s.reset}`,
  );
  return lines.join('\n');
}

/**
 * @param {string} status
 * @param {Palette} s
 * @returns {string}
 */
function statusIcon(status, s) {
  if (status === 'ok') {
    return `${s.green}✓${s.reset}`;
  }
  if (status === 'warn') {
    return `${s.yellow}⚠${s.reset}`;
  }
  return `${s.red}✗${s.reset}`;
}

/**
 * Format a `kodr stats` report.
 * @param {Stats} stats
 * @param {FormatOptions} [options]
 * @returns {string}
 */
export function formatStats(stats, options) {
  if (stats.total === 0) {
    return formatNotice('No run records found.', options);
  }
  const s = palette(options);

  const lines = [
    `${s.bold}kodr stats${s.reset} ${s.dim}${stats.total} runs${s.reset}`,
    '',
  ];

  const reasons = Object.entries(stats.stoppedReasonCounts)
    .map(([reason, count]) => `${reason}: ${count}`)
    .join(', ');
  lines.push(`  ${s.dim}stopped reasons:${s.reset} ${reasons}`);
  lines.push(`  ${s.dim}no-op completions:${s.reset} ${pct(stats.noOpRate)}`);
  lines.push(
    `  ${s.dim}heal attempted:${s.reset} ${pct(stats.healAttemptedRate)}${s.dim}  succeeded:${s.reset} ${pctOrNA(stats.healSuccessRate)}`,
  );
  lines.push(
    `  ${s.dim}compaction rate:${s.reset} ${pct(stats.compactionRate)}${s.dim}  avg per run:${s.reset} ${stats.avgCompactions.toFixed(2)}`,
  );
  lines.push(
    `  ${s.dim}retry rate:${s.reset} ${pct(stats.retryRate)}${s.dim}  avg per run:${s.reset} ${stats.avgRetries.toFixed(2)}`,
  );
  lines.push(
    `  ${s.dim}verify attempted:${s.reset} ${pct(stats.verifyAttemptedRate)}${s.dim}  passed:${s.reset} ${pctOrNA(stats.verifyPassRate)}`,
  );
  lines.push(
    `  ${s.dim}review attempted:${s.reset} ${pct(stats.reviewAttemptedRate)}${s.dim}  passed:${s.reset} ${pctOrNA(stats.reviewPassRate)}${s.dim}  grounded:${s.reset} ${pctOrNA(stats.reviewGroundedRate)}${s.dim}  no verdict:${s.reset} ${pctOrNA(stats.reviewVerdictMissingRate)}`,
  );
  lines.push(...reviewerLines(stats.reviewModels, s));
  lines.push(
    `  ${s.dim}avg tool turns:${s.reset} ${stats.avgToolTurns.toFixed(1)}`,
  );
  lines.push(
    `  ${s.dim}avg duration:${s.reset} ${stats.avgDurationMs === null ? 'n/a' : `${Math.round(stats.avgDurationMs)}ms`}`,
  );
  const totalCostSuffix = stats.totalUsage.cost
    ? ` (${formatCost(stats.totalUsage.cost)})`
    : '';
  lines.push(
    `  ${s.dim}total tokens:${s.reset} ${stats.totalUsage.prompt} in / ${stats.totalUsage.completion} out${totalCostSuffix}`,
  );

  return lines.join('\n');
}

// One line per reviewer under the aggregate, naming the model. Two reviewers
// over the same workspace otherwise blend into a single rate -- which defeats
// the comparison docs/usage.md tells operators to make when picking one.
/**
 * @param {Array<import('./stats.mjs').ReviewerStats>|undefined} reviewModels
 * @param {Palette} s
 * @returns {string[]}
 */
function reviewerLines(reviewModels, s) {
  if (!reviewModels) {
    return [];
  }
  return reviewModels.map(
    (entry) =>
      `    ${s.dim}${entry.model}:${s.reset} ${entry.attempted} reviewed${s.dim}  passed:${s.reset} ${pctOrNA(entry.passRate)}${s.dim}  grounded:${s.reset} ${pctOrNA(entry.groundedRate)}${s.dim}  no verdict:${s.reset} ${pctOrNA(entry.verdictMissingRate)}`,
  );
}

function pct(fraction) {
  return `${Math.round(fraction * 100)}%`;
}

function pctOrNA(fraction) {
  return fraction === null ? 'n/a' : pct(fraction);
}

// --- helpers ---

/**
 * @param {string} name
 * @param {{ path?: string, glob?: string, pattern?: string, command?: string }} args
 * @param {Palette} s
 * @returns {string}
 */
function summariseArgs(name, args, s) {
  if (!args) {
    return '';
  }
  if (name === 'read_file' || name === 'write_file' || name === 'edit_file') {
    return s.dim + (args.path || '') + s.reset;
  }
  if (name === 'list_files') {
    return s.dim + (args.path || '.') + s.reset;
  }
  if (name === 'search') {
    const scope = [args.path, args.glob].filter(Boolean).join(' ');
    const text = scope
      ? `${args.pattern || ''} (${scope})`
      : args.pattern || '';
    return s.dim + text + s.reset;
  }
  if (name === 'run_command') {
    return s.dim + (args.command || '') + s.reset;
  }
  return s.dim + JSON.stringify(args) + s.reset;
}

/**
 * @param {string} name
 * @param {{ content?: string, files?: Array, matches?: Array, exitCode?: number, image?: { path: string } }} result
 * @param {Palette} s
 * @returns {string}
 */
function summariseResult(name, result, s) {
  if (name === 'read_file' && result.content) {
    const lines = result.content.split('\n').length;
    return `${s.dim}${lines} lines${s.reset}`;
  }
  if (name === 'list_files' && result.files) {
    return `${s.dim}${result.files.length} entries${s.reset}`;
  }
  if (name === 'write_file') {
    return `${s.dim}written${s.reset}`;
  }
  if (name === 'search' && result.matches) {
    return `${s.dim}${result.matches.length} matches${s.reset}`;
  }
  if (name === 'run_command') {
    const code = result.exitCode === 0 ? 'exit 0' : `exit ${result.exitCode}`;
    return s.dim + code + s.reset;
  }
  if (name === 'view_image' && result.image) {
    return `${s.dim}viewing ${result.image.path}${s.reset}`;
  }
  return '';
}
