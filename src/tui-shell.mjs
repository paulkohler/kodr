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

/**
 * The command a submitted line asks for: the text after a leading `!`,
 * trimmed ('' for a bare `!`), or null when the line is not a shell line.
 * @param {string} text
 * @returns {string|null}
 */
export function parseShellLine(text) {
  if (!text.startsWith('!')) {
    return null;
  }
  return text.slice(1).trim();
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
