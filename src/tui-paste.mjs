/**
 * Big pastes in the TUI input as placeholders (specs/tui-paste-collapse.yaml)
 * -- pure. The pastes live in a per-session registry; a placeholder is
 * ordinary input text that is swapped for its paste when the line is sent.
 */

export const DEFAULT_PASTE_COLLAPSE_LINES = 10;
export const DEFAULT_PASTE_COLLAPSE_CHARS = 1000;

const PLACEHOLDER = /\[paste #(\d+) · \d+ (?:lines|characters)\]/g;

/**
 * @typedef {object} PasteRegistry
 * @property {Map<string, string>} byPlaceholder - Placeholder text to paste
 * @property {number} count - Pastes collapsed so far
 */

/** @returns {PasteRegistry} */
export function createPasteRegistry() {
  return { byPlaceholder: new Map(), count: 0 };
}

/**
 * The placeholder to insert for a big paste (registering it), or '' when the
 * paste is small enough to insert as it is.
 * @param {PasteRegistry} registry
 * @param {string} text - The cleaned paste
 * @param {{ maxLines?: number, maxChars?: number }} [limits]
 * @returns {string}
 */
export function collapsePaste(registry, text, limits = {}) {
  const maxLines = limits.maxLines || DEFAULT_PASTE_COLLAPSE_LINES;
  const maxChars = limits.maxChars || DEFAULT_PASTE_COLLAPSE_CHARS;
  const lines = text.split('\n').length;
  if (lines <= maxLines && text.length <= maxChars) {
    return '';
  }
  registry.count += 1;
  let size = `${lines} lines`;
  if (lines === 1) {
    size = `${text.length} characters`;
  }
  const placeholder = `[paste #${registry.count} · ${size}]`;
  registry.byPlaceholder.set(placeholder, text);
  return placeholder;
}

/**
 * The text with each registered placeholder replaced by its paste.
 * @param {string} text
 * @param {PasteRegistry} registry
 * @returns {string}
 */
export function expandPastes(text, registry) {
  if (registry.byPlaceholder.size === 0) {
    return text;
  }
  return text.replace(PLACEHOLDER, (match) => {
    const paste = registry.byPlaceholder.get(match);
    if (paste === undefined) {
      return match;
    }
    return paste;
  });
}

/**
 * The pastes behind the registered placeholders in the text, in order.
 * @param {string} text
 * @param {PasteRegistry} registry
 * @returns {string[]}
 */
export function pastesIn(text, registry) {
  const out = [];
  for (const match of text.matchAll(PLACEHOLDER)) {
    const paste = registry.byPlaceholder.get(match[0]);
    if (paste !== undefined) {
      out.push(paste);
    }
  }
  return out;
}

/**
 * Where a registered placeholder ending exactly at the cursor starts, or -1.
 * @param {string} input
 * @param {number} cursor
 * @param {PasteRegistry} registry
 * @returns {number}
 */
export function placeholderBefore(input, cursor, registry) {
  const before = input.slice(0, cursor);
  for (const placeholder of registry.byPlaceholder.keys()) {
    if (before.endsWith(placeholder)) {
      return cursor - placeholder.length;
    }
  }
  return -1;
}
