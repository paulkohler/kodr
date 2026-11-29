/**
 * `@path` mentions for the TUI input (specs/tui-file-mentions.yaml): the
 * workspace's files and folders from git ls-files, ranked suggestions for a
 * partly typed mention, Tab completion, and the note that tells the model
 * which paths a prompt mentioned. Paths only -- nothing here reads a file.
 */

import { execFile } from 'node:child_process';

export const DEFAULT_MENTION_MAX_FILES = 50000;
export const DEFAULT_MENTION_LIST_TIMEOUT_MS = 5000;
// git's output buffer allowance per listed file, so maxFiles bounds memory.
const BYTES_PER_FILE = 1024;
const TRAILING_PUNCTUATION = /[,.:;)]+$/;

/**
 * @typedef {object} MentionList
 * @property {string[]} entries - Files, and folders with a trailing `/`
 * @property {Set<string>} files
 * @property {Set<string>} folders - Each with its trailing `/`
 */

/** @type {MentionList} */
export const EMPTY_MENTIONS = Object.freeze({
  entries: [],
  files: new Set(),
  folders: new Set(),
});

/**
 * Turn `git ls-files -z` output into a mention list: whitespace paths
 * dropped, at most maxFiles files, every ancestor folder added.
 * @param {string} output
 * @param {number} [maxFiles]
 * @returns {MentionList}
 */
export function parseLsFiles(output, maxFiles = DEFAULT_MENTION_MAX_FILES) {
  const files = new Set();
  for (const path of output.split('\0')) {
    if (files.size >= maxFiles) {
      break;
    }
    if (path && !/\s/.test(path)) {
      files.add(path);
    }
  }
  const folders = new Set();
  for (const path of files) {
    let slash = path.indexOf('/');
    while (slash !== -1) {
      folders.add(path.slice(0, slash + 1));
      slash = path.indexOf('/', slash + 1);
    }
  }
  return { entries: [...folders, ...files], files, folders };
}

/**
 * List the workspace's tracked and untracked (not ignored) files. Resolves
 * to an empty list outside a git repo or when git fails or times out.
 * @param {string} cwd
 * @param {{ maxFiles?: number, timeoutMs?: number }} [options]
 * @returns {Promise<MentionList>}
 */
export function listMentionPaths(cwd, options = {}) {
  const maxFiles = options.maxFiles || DEFAULT_MENTION_MAX_FILES;
  const args = ['ls-files', '-z', '--cached', '--others', '--exclude-standard'];
  const settings = {
    cwd,
    timeout: options.timeoutMs || DEFAULT_MENTION_LIST_TIMEOUT_MS,
    maxBuffer: maxFiles * BYTES_PER_FILE,
  };
  return new Promise((resolve) => {
    execFile('git', args, settings, (err, stdout) => {
      if (err) {
        resolve(EMPTY_MENTIONS);
        return;
      }
      resolve(parseLsFiles(stdout, maxFiles));
    });
  });
}

/**
 * The mention the cursor is at the end of: an `@` token at the input's start
 * or after whitespace. null when there is none.
 * @param {string} input
 * @param {number} cursor
 * @returns {{ start: number, query: string } | null}
 */
export function activeMention(input, cursor) {
  if (cursor < input.length && !/\s/.test(input[cursor])) {
    return null;
  }
  let start = cursor;
  while (start > 0 && !/\s/.test(input[start - 1])) {
    start -= 1;
  }
  if (input[start] !== '@') {
    return null;
  }
  return { start, query: input.slice(start + 1, cursor) };
}

let cached = { list: null, query: '', matches: [] };

/**
 * Entries matching a query, best first (see the spec for the tiers). The
 * entry equal to the query is left out -- completing to it is no progress.
 * Cached for the last list and query.
 * @param {MentionList} list
 * @param {string} query
 * @returns {string[]}
 */
export function matchMentions(list, query) {
  if (cached.list === list && cached.query === query) {
    return cached.matches;
  }
  const q = query.toLowerCase();
  const scored = [];
  for (const entry of list.entries) {
    const lower = entry.toLowerCase();
    const tier = matchTier(lower, q);
    if (tier !== -1 && lower !== q) {
      scored.push({ entry, tier, depth: depthOf(entry) });
    }
  }
  scored.sort(byRank);
  const matches = scored.map((item) => item.entry);
  cached = { list, query, matches };
  return matches;
}

function byRank(a, b) {
  if (a.tier !== b.tier) {
    return a.tier - b.tier;
  }
  if (a.depth !== b.depth) {
    return a.depth - b.depth;
  }
  if (a.entry < b.entry) {
    return -1;
  }
  return 1;
}

// 0 path prefix, 1 last-segment prefix, 2 substring, 3 in-order characters,
// -1 no match.
function matchTier(path, q) {
  if (path.startsWith(q)) {
    return 0;
  }
  const lastQuery = q.slice(q.lastIndexOf('/') + 1);
  if (lastQuery && lastSegment(path).startsWith(lastQuery)) {
    return 1;
  }
  if (path.includes(q)) {
    return 2;
  }
  if (isSubsequence(q, path)) {
    return 3;
  }
  return -1;
}

function lastSegment(path) {
  const trimmed = path.replace(/\/$/, '');
  return trimmed.slice(trimmed.lastIndexOf('/') + 1);
}

function depthOf(entry) {
  return entry.replace(/\/$/, '').split('/').length - 1;
}

function isSubsequence(q, path) {
  let at = 0;
  for (const ch of q) {
    at = path.indexOf(ch, at);
    if (at === -1) {
      return false;
    }
    at += 1;
  }
  return true;
}

/**
 * Tab: replace the active mention with the first match. A file gets a space
 * after it (unless one follows); a folder keeps its `/` for drilling down.
 * null when there is no active mention or nothing matches.
 * @param {string} input
 * @param {number} cursor
 * @param {MentionList} list
 * @returns {{ input: string, cursor: number } | null}
 */
export function completeMention(input, cursor, list) {
  const mention = activeMention(input, cursor);
  if (!mention) {
    return null;
  }
  const pick = matchMentions(list, mention.query)[0];
  if (!pick) {
    return null;
  }
  const rest = input.slice(cursor);
  let insert = `@${pick}`;
  let after = mention.start + insert.length;
  if (!pick.endsWith('/')) {
    if (!rest.startsWith(' ')) {
      insert += ' ';
    }
    after += 1;
  }
  return {
    input: input.slice(0, mention.start) + insert + rest,
    cursor: after,
  };
}

/**
 * The note appended to a prompt sent to the model, naming each known path it
 * mentions once, in order. '' when it mentions none.
 * @param {string} text
 * @param {MentionList} list
 * @returns {string}
 */
export function mentionNote(text, list) {
  const named = [];
  for (const match of text.matchAll(/(?:^|\s)@(\S+)/g)) {
    const line = describeMention(
      match[1].replace(TRAILING_PUNCTUATION, ''),
      list,
    );
    if (line && !named.includes(line)) {
      named.push(line);
    }
  }
  if (named.length === 0) {
    return '';
  }
  const items = named.map((line) => `- ${line}`).join('\n');
  return `\n\nPaths mentioned above, relative to the workspace (read files with read_file and folders with list_files):\n${items}`;
}

function describeMention(path, list) {
  if (list.files.has(path)) {
    return path;
  }
  let folder = path;
  if (!folder.endsWith('/')) {
    folder += '/';
  }
  if (list.folders.has(folder)) {
    return `${folder} (folder)`;
  }
  return '';
}
