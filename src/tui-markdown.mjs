/**
 * Fence-aware Markdown rendering and CommonMark fence helpers shared between
 * live TUI rendering (src/tui-render.mjs, src/tui-reporter.mjs,
 * src/tui-resume.mjs) and `/copy <n>` block extraction (src/tui-copy.mjs).
 * See specs/tui-code-blocks.yaml and specs/tui-copy.yaml.
 */

const RESET = '\x1b[0m';
const DIM = '\x1b[2m';
const BOLD = '\x1b[1m';
const NOBOLD = '\x1b[22m';
const ITALIC = '\x1b[3m';
const NOITALIC = '\x1b[23m';
const CYAN = '\x1b[36m';
const DEFAULT_FG = '\x1b[39m';

const FENCE = /^( {0,3})(`{3,}|~{3,})/;

/**
 * Parse a CommonMark opening/closing fence line.
 * @param {string} line
 * @returns {{ indent: number, marker: string, info: string } | null}
 */
export function parseFence(line) {
  const match = FENCE.exec(line);
  if (!match) {
    return null;
  }
  return {
    indent: match[1].length,
    marker: match[2],
    info: line.slice(match[0].length).trim(),
  };
}

/**
 * Whether `line` closes an open fence with `marker` (same char, at least as
 * long, only trailing whitespace).
 * @param {string} line
 * @param {string} marker
 * @returns {boolean}
 */
export function isClosingFence(line, marker) {
  const fence = parseFence(line);
  if (!fence || fence.marker[0] !== marker[0]) {
    return false;
  }
  if (fence.marker.length < marker.length) {
    return false;
  }
  return fence.info === '';
}

/**
 * Strip up to `indent` leading spaces from a line inside a fenced block.
 * @param {string} line
 * @param {number} indent
 * @returns {string}
 */
export function unindentFenceLine(line, indent) {
  let cut = 0;
  while (cut < indent && line[cut] === ' ') {
    cut += 1;
  }
  return line.slice(cut);
}

/**
 * Render one line of simple inline Markdown to ANSI: **bold**, *italic* /
 * _italic_, `code`, `- `/`* ` bullets, and `#` headings.
 * @param {string} line
 * @returns {string}
 */
export function renderMarkdown(line) {
  const heading = /^\s*(#{1,6})\s+(.*)$/.exec(line);
  if (heading) {
    return `${BOLD}${inlineMarkdown(heading[2])}${NOBOLD}`;
  }
  const bullet = /^(\s*)[-*]\s+(.*)$/.exec(line);
  if (bullet) {
    return `${bullet[1]}${DIM}•${RESET} ${inlineMarkdown(bullet[2])}`;
  }
  return inlineMarkdown(line);
}

// Inline spans only. Code is substituted first so its contents aren't treated
// as emphasis; bold (**) before italic (*) so a double star isn't read as two
// empty italics. Italic requires non-space just inside the markers, and the
// underscore form requires word boundaries, so prose stars and identifiers
// like run_command are left alone.
function inlineMarkdown(text) {
  return text
    .replace(/`([^`]+)`/g, `${CYAN}$1${DEFAULT_FG}`)
    .replace(/\*\*([^*]+)\*\*/g, `${BOLD}$1${NOBOLD}`)
    .replace(/\*(\S(?:[^*\n]*\S)?)\*/g, `${ITALIC}$1${NOITALIC}`)
    .replace(/(^|\W)_(\S(?:[^_\n]*\S)?)_(?=\W|$)/g, `$1${ITALIC}$2${NOITALIC}`);
}

/**
 * Stateful line-by-line renderer for one assistant message: tracks fenced code
 * blocks, draws a numbered header/gutter/footer matching `/copy <n>`, and keeps
 * code lines verbatim without Markdown transforms.
 * @returns {(line: string) => string}
 */
export function createMarkdownRenderer() {
  /** @type {{ indent: number, marker: string } | null} */
  let open = null;
  let blockNum = 0;

  return (line) => {
    if (!open) {
      const fence = parseFence(line);
      if (!fence) {
        return renderMarkdown(line);
      }
      open = { indent: fence.indent, marker: fence.marker };
      blockNum += 1;
      const lang = fence.info.split(/\s+/)[0] || '';
      if (lang) {
        return `${DIM}  ┌─ ${RESET}${CYAN}${lang}${RESET}${DIM} · #${blockNum}${RESET}`;
      }
      return `${DIM}  ┌─ #${blockNum}${RESET}`;
    }
    if (isClosingFence(line, open.marker)) {
      open = null;
      return `${DIM}  └─${RESET}`;
    }
    return `${DIM}  │${RESET} ${unindentFenceLine(line, open.indent)}`;
  };
}

/**
 * Render an array of Markdown lines using a fresh fenced-block state.
 * @param {string[]} lines
 * @returns {string[]}
 */
export function renderMarkdownLines(lines) {
  const renderLine = createMarkdownRenderer();
  return lines.map((line) => renderLine(line));
}
