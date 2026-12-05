/**
 * External editor support for the TUI prompt (specs/tui-external-editor.yaml).
 * Resolves $VISUAL / $EDITOR (or options.editor), splits the command safely
 * without a shell, writes a temp prompt.md, runs the editor synchronously with
 * inherited stdio, and returns normalized text or `{ error }`.
 */

import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { cleanPaste, DEFAULT_MAX_PASTE_CHARS } from './tui-input.mjs';

/**
 * Resolve the editor command: explicit `option` (when a string; empty string
 * disables it), then `env.VISUAL`, then `env.EDITOR`.
 * @param {string} [option]
 * @param {Record<string, string|undefined>} [env]
 * @returns {string|null}
 */
export function resolveEditor(option, env = process.env) {
  if (typeof option === 'string') {
    const trimmed = option.trim();
    if (trimmed) {
      return trimmed;
    }
    return null;
  }
  const visual = (env?.VISUAL || '').trim();
  if (visual) {
    return visual;
  }
  const editor = (env?.EDITOR || '').trim();
  if (editor) {
    return editor;
  }
  return null;
}

/**
 * Split an editor command string into `{ file, args }`, respecting single/double
 * quotes and backslash escapes without invoking a shell.
 * @param {string} command
 * @returns {{ file: string, args: string[] } | null}
 */
export function parseEditorCommand(command) {
  if (typeof command !== 'string') {
    return null;
  }
  const trimmed = command.trim();
  if (!trimmed) {
    return null;
  }
  const tokens = [];
  let current = '';
  let quote = null;
  let hasToken = false;

  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (ch === '\\' && quote !== "'" && i + 1 < trimmed.length) {
      i += 1;
      current += trimmed[i];
      hasToken = true;
    } else if (quote !== null) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      hasToken = true;
    } else if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(current);
        current = '';
        hasToken = false;
      }
    } else {
      current += ch;
      hasToken = true;
    }
  }
  if (hasToken) {
    tokens.push(current);
  }
  if (tokens.length === 0 || !tokens[0]) {
    return null;
  }
  return { file: tokens[0], args: tokens.slice(1) };
}

/**
 * Normalize text read back from an external editor: CRLF/CR become LF,
 * disallowed control characters are dropped, and one trailing newline added by
 * the editor is stripped.
 * @param {string} raw
 * @returns {string}
 */
export function normalizeEditedText(raw) {
  const cleaned = cleanPaste(raw);
  if (cleaned.endsWith('\n')) {
    return cleaned.slice(0, -1);
  }
  return cleaned;
}

/**
 * Open `initialText` in the configured external editor on a temp `prompt.md`
 * file and return `{ text }` or `{ error }`. Never throws on spawn/exit errors.
 * @param {string} command
 * @param {string} initialText
 * @param {{ cwd?: string, maxChars?: number }} [options]
 * @returns {{ text: string } | { error: string }}
 */
export function runExternalEditor(command, initialText, options = {}) {
  const parsed = parseEditorCommand(command);
  if (!parsed) {
    return { error: 'no editor configured -- set VISUAL or EDITOR' };
  }
  const maxChars = options.maxChars ?? DEFAULT_MAX_PASTE_CHARS;
  const dir = mkdtempSync(join(tmpdir(), 'kodr-edit-'));
  const filePath = join(dir, 'prompt.md');
  try {
    writeFileSync(filePath, initialText || '', 'utf8');
    const result = spawnSync(parsed.file, [...parsed.args, filePath], {
      stdio: 'inherit',
      cwd: options.cwd || '.',
    });
    if (result.error) {
      return { error: `editor failed: ${result.error.message}` };
    }
    if (result.signal) {
      return { error: `editor stopped by ${result.signal}` };
    }
    if (result.status !== 0) {
      return { error: `editor exited with status ${result.status}` };
    }
    const text = normalizeEditedText(readFileSync(filePath, 'utf8'));
    if (text.length > maxChars) {
      return {
        error: `editor result of ${text.length} characters discarded (limit ${maxChars})`,
      };
    }
    return { text };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
