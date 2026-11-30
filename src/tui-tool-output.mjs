/**
 * What a tool call saw or did, as lines for the TUI's expanded view
 * (specs/tui-tool-output.yaml) -- pure. Shown under the call's one-line
 * summary when Ctrl+O expands tool output.
 */

import { shellOutputLines } from './tui-shell.mjs';

export const DEFAULT_TOOL_OUTPUT_MAX_LINES = 200;

const DIM = '\x1b[2m';
const RED = '\x1b[31m';
const GREEN = '\x1b[32m';
const RESET = '\x1b[0m';
const GUTTER = `${DIM}    │${RESET} `;

/**
 * Detail lines for one tool call, gutter included; [] for an error result.
 * @param {string} name
 * @param {any} args
 * @param {any} result
 * @param {number} [maxLines]
 * @returns {string[]}
 */
export function toolDetailLines(
  name,
  args,
  result,
  maxLines = DEFAULT_TOOL_OUTPUT_MAX_LINES,
) {
  if (!result || result.error) {
    return [];
  }
  const lines = capLines(rawDetails(name, args || {}, result), maxLines);
  return lines.map((line) => `${GUTTER}${line}`);
}

/**
 * Any text as detail lines: cleaned, capped, and guttered like a tool's.
 * @param {string} text
 * @param {number} [maxLines]
 * @returns {string[]}
 */
export function textDetailLines(
  text,
  maxLines = DEFAULT_TOOL_OUTPUT_MAX_LINES,
) {
  return capLines(clean(text), maxLines).map((line) => `${GUTTER}${line}`);
}

// Cleaned (but not yet capped or guttered) lines, by tool.
function rawDetails(name, args, result) {
  if (name === 'run_command') {
    return [...clean(result.stdout), ...clean(result.stderr)];
  }
  if (name === 'read_file') {
    return clean(result.content);
  }
  if (name === 'write_file') {
    return clean(args.content);
  }
  if (name === 'edit_file') {
    return [
      ...marked(args.old_string, `${RED}-${RESET} `),
      ...marked(args.new_string, `${GREEN}+${RESET} `),
    ];
  }
  if (name === 'list_files' && Array.isArray(result.files)) {
    return clean(result.files.join('\n'));
  }
  if (name === 'view_image') {
    return []; // the result is the image data itself
  }
  if (name === 'search' && Array.isArray(result.matches)) {
    return clean(
      result.matches.map((m) => `${m.file}:${m.line}: ${m.text}`).join('\n'),
    );
  }
  return clean(JSON.stringify(result, null, 2));
}

function clean(text) {
  if (typeof text !== 'string') {
    return [];
  }
  return shellOutputLines(text);
}

function marked(text, mark) {
  return clean(text).map((line) => `${mark}${line}`);
}

// The first and last half of a long list, with a count of what's between.
function capLines(lines, maxLines) {
  if (lines.length <= maxLines) {
    return lines;
  }
  const head = Math.ceil(maxLines / 2);
  const tail = maxLines - head;
  const hidden = lines.length - head - tail;
  return [
    ...lines.slice(0, head),
    `${DIM}… ${hidden} lines hidden …${RESET}`,
    ...lines.slice(lines.length - tail),
  ];
}
