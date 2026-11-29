/**
 * Prompt history for the TUI (specs/tui-prompt-history.yaml): every line the
 * user submits, with when, kept per workspace in .kodr/prompt-history.json so
 * Ctrl+P can recall it in a later session.
 *
 * A store is a plain object. openPromptHistory() loads it once; recordPrompt()
 * appends in memory and saves. Failures are returned, never thrown, so history
 * can't take the TUI down or block a submission.
 */

import { readFileSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

export const DEFAULT_PROMPT_HISTORY_MAX = 1000;
export const DEFAULT_PROMPT_HISTORY_MAX_CHARS = 20000;
const FILE_VERSION = 1;

/**
 * @typedef {object} PromptEntry
 * @property {string} text - The submitted line, trimmed
 * @property {string|null} at - ISO-8601 UTC submit time (null if unreadable)
 */

/**
 * @typedef {object} PromptHistoryStore
 * @property {string} path - The history file
 * @property {PromptEntry[]} entries - Oldest first
 * @property {number} maxEntries - 0 disables history entirely
 * @property {number} maxChars - Longer lines aren't recorded
 * @property {boolean} persist - false under --no-save, or after a bad file
 * @property {Promise<void>} saving - Serializes saves within a session
 */

/**
 * @param {string} cwd
 * @returns {string} The workspace's history file.
 */
export function promptHistoryPath(cwd) {
  return join(cwd, '.kodr', 'prompt-history.json');
}

/**
 * Entries kept on disk: option, then KODR_PROMPT_HISTORY_MAX, then the
 * default. 0 turns history off.
 * @param {number} [option]
 * @returns {number}
 */
export function promptHistoryMax(option) {
  if (Number.isInteger(option) && option >= 0) {
    return option;
  }
  const fromEnv = Number.parseInt(process.env.KODR_PROMPT_HISTORY_MAX, 10);
  if (Number.isInteger(fromEnv) && fromEnv >= 0) {
    return fromEnv;
  }
  return DEFAULT_PROMPT_HISTORY_MAX;
}

/**
 * Parse a history file's text. Entries without a string text are dropped; an
 * invalid date keeps the text with at: null.
 * @param {string} text
 * @returns {{ entries: PromptEntry[] } | { error: string }}
 */
export function parsePromptHistory(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch (err) {
    return { error: `not valid JSON (${err.message})` };
  }
  if (!data || typeof data !== 'object' || !Array.isArray(data.entries)) {
    return { error: 'expected an object with an entries array' };
  }
  const entries = [];
  for (const entry of data.entries) {
    if (entry && typeof entry.text === 'string') {
      entries.push({ text: entry.text, at: validDate(entry.at) });
    }
  }
  return { entries };
}

function validDate(value) {
  if (typeof value === 'string' && !Number.isNaN(Date.parse(value))) {
    return value;
  }
  return null;
}

/**
 * Load the workspace's history. Read synchronously, once, at TUI start so a
 * first prompt can't be submitted before the history exists. A missing file
 * is an empty history; an unreadable or malformed one is an empty history
 * with persist off, so the file is never silently replaced.
 * @param {{ cwd: string, maxEntries?: number, maxChars?: number, noSave?: boolean }} options
 * @returns {{ store: PromptHistoryStore, error?: string }}
 */
export function openPromptHistory(options) {
  const maxEntries = promptHistoryMax(options.maxEntries);
  const store = {
    path: promptHistoryPath(options.cwd),
    entries: [],
    maxEntries,
    maxChars: options.maxChars || DEFAULT_PROMPT_HISTORY_MAX_CHARS,
    persist: maxEntries > 0 && !options.noSave,
    saving: Promise.resolve(),
  };
  if (maxEntries === 0) {
    return { store };
  }
  const loaded = readHistorySync(store.path);
  if ('error' in loaded) {
    store.persist = false;
    return { store, error: loaded.error };
  }
  store.entries = loaded.entries.slice(-maxEntries);
  return { store };
}

function readHistorySync(path) {
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') {
      return { entries: [] };
    }
    return { error: `prompt history unreadable: ${err.message}` };
  }
  return describeParse(parsePromptHistory(text), path);
}

function describeParse(parsed, path) {
  if ('error' in parsed) {
    return {
      error: `prompt history ${path} ignored (${parsed.error}); it won't be overwritten this session`,
    };
  }
  return parsed;
}

/**
 * Record a submitted line: append it in memory now, and save it to disk
 * (re-reading the file first, so another session's entries survive). Repeats
 * are stored like anything else. Returns whether it was recorded and a
 * promise for the save, which resolves to an error message or null.
 * @param {PromptHistoryStore} store
 * @param {string} text
 * @param {Date} [now]
 * @returns {{ recorded: boolean, saved: Promise<string|null> }}
 */
export function recordPrompt(store, text, now = new Date()) {
  const line = text.trim();
  if (store.maxEntries === 0 || !line || line.length > store.maxChars) {
    return { recorded: false, saved: Promise.resolve(null) };
  }
  const entry = { text: line, at: now.toISOString() };
  store.entries.push(entry);
  if (store.entries.length > store.maxEntries) {
    store.entries.splice(0, store.entries.length - store.maxEntries);
  }
  if (!store.persist) {
    return { recorded: true, saved: Promise.resolve(null) };
  }
  const saved = store.saving.then(() => appendToFile(store, entry));
  store.saving = saved.then(() => {});
  return { recorded: true, saved };
}

/**
 * @param {PromptHistoryStore} store
 * @param {PromptEntry} entry
 * @returns {Promise<string|null>} An error message, or null on success.
 */
async function appendToFile(store, entry) {
  const current = await readHistory(store.path);
  if ('error' in current) {
    store.persist = false;
    return current.error;
  }
  const entries = [...current.entries, entry].slice(-store.maxEntries);
  const body = `${JSON.stringify({ version: FILE_VERSION, entries }, null, 2)}\n`;
  const temp = `${store.path}.${process.pid}.tmp`;
  try {
    await mkdir(dirname(store.path), { recursive: true });
    await writeFile(temp, body, 'utf8');
    await rename(temp, store.path);
  } catch (err) {
    return `prompt history not saved: ${err.message}`;
  }
  return null;
}

async function readHistory(path) {
  let text;
  try {
    text = await readFile(path, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') {
      return { entries: [] };
    }
    return { error: `prompt history unreadable: ${err.message}` };
  }
  return describeParse(parsePromptHistory(text), path);
}
