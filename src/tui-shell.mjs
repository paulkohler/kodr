/**
 * `!command` lines in the TUI (specs/tui-shell-commands.yaml) -- pure parts:
 * recognising a shell line and turning the runner's result into scrollback
 * lines that can't corrupt the frame. src/tui.mjs runs the command.
 */

import { formatNotice } from './format.mjs';

const TAB_STOP = 8;
// CSI (ESC [ ... final), OSC (ESC ] ... BEL or ST), then any other ESC pair.
const ESCAPES =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: escape sequences start with the ESC control char
  /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?|\x1b[\s\S]?/g;
// C0 controls other than tab, plus DEL and C1 controls.
// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping control characters is the point
const CONTROLS = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g;

// Default budget for command output sent to the model with one prompt.
export const DEFAULT_SHELL_CONTEXT_MAX_CHARS = 8000;

/**
 * The command a submitted line asks for: the text after a leading `!`
 * (shared with the model) or `!!` (private), trimmed -- '' for a bare one --
 * or null when the line is not a shell line.
 * @param {string} text
 * @returns {{ command: string, shared: boolean } | null}
 */
export function parseShellLine(text) {
  if (text.startsWith('!!')) {
    return { command: text.slice(2).trim(), shared: false };
  }
  if (text.startsWith('!')) {
    return { command: text.slice(1).trim(), shared: true };
  }
  return null;
}

/**
 * Command output as plain scrollback lines: escapes and control characters
 * removed, only the text after the last `\r` on a line kept, tabs expanded.
 * A trailing newline doesn't make an empty last line.
 * @param {string} text
 * @returns {string[]}
 */
export function shellOutputLines(text) {
  if (!text) {
    return [];
  }
  const lines = text.split('\n');
  if (lines[lines.length - 1] === '') {
    lines.pop();
  }
  return lines.map(cleanLine);
}

function cleanLine(line) {
  const visible = line.replace(/\r+$/, '');
  const afterReturn = visible.slice(visible.lastIndexOf('\r') + 1);
  return expandTabs(afterReturn.replace(ESCAPES, '').replace(CONTROLS, ''));
}

function expandTabs(line) {
  if (!line.includes('\t')) {
    return line;
  }
  let out = '';
  for (const ch of line) {
    if (ch === '\t') {
      out += ' '.repeat(TAB_STOP - (out.length % TAB_STOP));
    } else {
      out += ch;
    }
  }
  return out;
}

/**
 * The scrollback lines for a finished command: stdout, stderr, then `exit N`
 * when it failed, or `(no output)` when it succeeded without printing.
 * @param {{ stdout: string, stderr: string, exitCode: number }} result
 * @returns {string[]}
 */
export function shellResultLines(result) {
  const lines = [
    ...shellOutputLines(result.stdout),
    ...shellOutputLines(result.stderr),
  ];
  if (result.exitCode !== 0) {
    lines.push(formatNotice(`exit ${result.exitCode}`));
  } else if (lines.length === 0) {
    lines.push('\x1b[2m(no output)\x1b[0m');
  }
  return lines;
}

/**
 * @typedef {object} HeldCommand
 * @property {string} command
 * @property {{ stdout: string, stderr: string, exitCode: number }} result
 */

/**
 * The note that carries held `!` commands to the model with a prompt
 * (specs/tui-shell-commands.yaml). Output is budgeted newest first, each
 * keeping its end. '' when there are none.
 * @param {HeldCommand[]} held
 * @param {number} [maxChars]
 * @returns {string}
 */
export function shellNote(held, maxChars = DEFAULT_SHELL_CONTEXT_MAX_CHARS) {
  if (held.length === 0) {
    return '';
  }
  let budget = maxChars;
  const blocks = [];
  for (let i = held.length - 1; i >= 0; i -= 1) {
    const { command, result } = held[i];
    const output = [
      ...shellOutputLines(result.stdout),
      ...shellOutputLines(result.stderr),
    ].join('\n');
    const kept = output.slice(Math.max(0, output.length - budget));
    budget -= kept.length;
    blocks.unshift(commandBlock(command, result.exitCode, output, kept));
  }
  return `\n\nShell commands the user ran in the workspace before this message (you did not run them):\n\n${blocks.join('\n\n')}`;
}

function commandBlock(command, exitCode, output, kept) {
  const lines = [`$ ${command}`];
  if (exitCode !== 0) {
    lines.push(`exit ${exitCode}`);
  }
  if (!output) {
    lines.push('(no output)');
    return lines.join('\n');
  }
  if (!kept) {
    lines.push(`(output left out: ${output.length} characters)`);
    return lines.join('\n');
  }
  let body = kept;
  if (kept.length < output.length) {
    body = `[${output.length - kept.length} earlier characters cut]\n${kept}`;
  }
  const fence = fenceFor(body);
  lines.push(`${fence}\n${body}\n${fence}`);
  return lines.join('\n');
}

// A fence longer than any backtick run in the text, so it can't close early.
function fenceFor(text) {
  let longest = 0;
  for (const run of text.match(/`+/g) || []) {
    longest = Math.max(longest, run.length);
  }
  return '`'.repeat(Math.max(3, longest + 1));
}
