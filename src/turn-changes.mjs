/**
 * The files a TUI turn changed, for the line printed after it
 * (specs/tui-turn-changes.yaml): a git snapshot of the workspace before the
 * turn, the tracked and new files that differ from it afterwards, and the
 * formatted line. Never throws; a failed git call degrades to names only.
 */

import { execFile } from 'node:child_process';
import { readFile, stat } from 'node:fs/promises';
import { isAbsolute, relative, resolve } from 'node:path';

export const DEFAULT_TURN_SUMMARY_MAX_FILES = 8;
export const DEFAULT_TURN_SUMMARY_TIMEOUT_MS = 5000;
// New files over this size are listed without a line count.
export const DEFAULT_MAX_COUNT_BYTES = 1024 * 1024;
// New files past this many (in path order) are listed without a line count,
// so a turn that unpacks thousands of files doesn't read them all.
export const DEFAULT_MAX_COUNTED_FILES = 50;
// Bound on one git call's output.
export const DEFAULT_MAX_GIT_OUTPUT_BYTES = 64 * 1024 * 1024;

const DIM = '\x1b[2m';
const GREEN = '\x1b[32m';
const RED = '\x1b[31m';
const RESET = '\x1b[0m';

/**
 * @typedef {object} TurnSnapshot
 * @property {string} base - A commit holding the working tree before the turn
 * @property {Set<string>} untracked - Untracked, not-ignored files then
 */

/**
 * @typedef {object} FileChange
 * @property {string} path - Relative to the workspace
 * @property {number} [added]
 * @property {number} [removed]
 * @property {boolean} [isNew]
 * @property {boolean} [binary]
 */

/**
 * Snapshot the workspace before a turn without changing it. null outside a
 * git repository, with no commits, or when git fails.
 * @param {string} cwd
 * @param {{ timeoutMs?: number, maxGitOutputBytes?: number }} [options]
 * @returns {Promise<TurnSnapshot|null>}
 */
export async function snapshotTurn(cwd, options = {}) {
  const [stash, head, others] = await Promise.all([
    git(cwd, ['stash', 'create'], options),
    git(cwd, ['rev-parse', '--verify', '-q', 'HEAD'], options),
    git(cwd, ['ls-files', '-z', '--others', '--exclude-standard'], options),
  ]);
  // A failed stash can't fall back to HEAD: changes from before the turn
  // would be counted as the turn's.
  if (stash === null || head === null || others === null) {
    return null;
  }
  let base = stash.trim();
  if (!base) {
    base = head.trim(); // nothing to stash: the tree is HEAD's
  }
  return { base, untracked: new Set(splitNul(others)) };
}

/**
 * The files changed since the snapshot, in path order -- or, without one,
 * the run's filesChanged by name.
 * @param {string} cwd
 * @param {TurnSnapshot|null} snapshot
 * @param {string[]} [filesChanged] - The run's own list (any path form)
 * @param {{ timeoutMs?: number, maxGitOutputBytes?: number, maxCountBytes?: number, maxCountedFiles?: number }} [options]
 * @returns {Promise<FileChange[]>}
 */
export async function turnChanges(
  cwd,
  snapshot,
  filesChanged = [],
  options = {},
) {
  const named = workspacePaths(cwd, filesChanged);
  const byName = named.sort().map((path) => ({ path }));
  if (!snapshot) {
    return byName.filter(isWorkFile);
  }
  const [numstat, others] = await Promise.all([
    git(
      cwd,
      ['diff', '--numstat', '-z', '--relative', '--no-renames', snapshot.base],
      options,
    ),
    git(cwd, ['ls-files', '-z', '--others', '--exclude-standard'], options),
  ]);
  if (numstat === null || others === null) {
    return byName.filter(isWorkFile);
  }
  const changes = new Map();
  for (const change of parseNumstat(numstat)) {
    changes.set(change.path, change);
  }
  const untrackedNow = new Set(splitNul(others));
  const created = [...untrackedNow]
    .filter((path) => !snapshot.untracked.has(path))
    .sort();
  for (const change of await describeNewFiles(cwd, created, options)) {
    changes.set(change.path, change);
  }
  // Untracked before and after: git can't count it, but the run wrote it.
  for (const path of named) {
    if (!changes.has(path) && untrackedNow.has(path)) {
      changes.set(path, { path });
    }
  }
  return [...changes.values()].filter(isWorkFile).sort(byPath);
}

/**
 * The line printed after a turn: `changed path +A −R · …`, or '' when
 * nothing changed.
 * @param {FileChange[]} changes
 * @param {number} [maxFiles]
 * @returns {string}
 */
export function formatTurnChanges(
  changes,
  maxFiles = DEFAULT_TURN_SUMMARY_MAX_FILES,
) {
  if (changes.length === 0) {
    return '';
  }
  const shown = changes.slice(0, maxFiles).map(describeChange);
  let line = `${DIM}changed${RESET} ${shown.join(`${DIM} · ${RESET}`)}`;
  if (changes.length > maxFiles) {
    line += `${DIM} · +${changes.length - maxFiles} more${RESET}`;
  }
  return line;
}

function describeChange(change) {
  const parts = [`${DIM}${change.path}${RESET}`];
  if (change.binary) {
    parts.push('binary');
  }
  if (change.added !== undefined) {
    parts.push(`${GREEN}+${change.added}${RESET}`);
  }
  if (change.removed !== undefined) {
    parts.push(`${RED}−${change.removed}${RESET}`);
  }
  if (change.isNew) {
    parts.push('new');
  }
  return parts.join(' ');
}

function describeNewFiles(cwd, paths, options) {
  const maxCounted = options.maxCountedFiles ?? DEFAULT_MAX_COUNTED_FILES;
  const maxBytes = options.maxCountBytes ?? DEFAULT_MAX_COUNT_BYTES;
  return Promise.all(
    paths.map((path, i) => {
      if (i >= maxCounted) {
        return { path, isNew: true };
      }
      return describeNewFile(resolve(cwd, path), path, maxBytes);
    }),
  );
}

async function describeNewFile(absolute, path, maxBytes) {
  try {
    const info = await stat(absolute);
    if (!info.isFile() || info.size > maxBytes) {
      return { path, isNew: true };
    }
    const data = await readFile(absolute);
    if (data.includes(0)) {
      return { path, isNew: true, binary: true };
    }
    return { path, isNew: true, added: countLines(data) };
  } catch {
    return { path, isNew: true };
  }
}

function countLines(data) {
  let lines = 0;
  for (const byte of data) {
    if (byte === 0x0a) {
      lines += 1;
    }
  }
  if (data.length > 0 && data[data.length - 1] !== 0x0a) {
    lines += 1;
  }
  return lines;
}

// `git diff --numstat -z` without renames: "added\tremoved\tpath" per NUL,
// with "-" counts for a binary file.
function parseNumstat(output) {
  const changes = [];
  for (const record of splitNul(output)) {
    const match = /^(-|\d+)\t(-|\d+)\t([\s\S]+)$/.exec(record);
    if (!match) {
      continue;
    }
    if (match[1] === '-') {
      changes.push({ path: match[3], binary: true });
    } else {
      changes.push({
        path: match[3],
        added: Number(match[1]),
        removed: Number(match[2]),
      });
    }
  }
  return changes;
}

// filesChanged paths relative to the workspace, deduplicated; anything
// outside it is dropped.
function workspacePaths(cwd, paths) {
  const root = resolve(cwd);
  const out = new Set();
  for (const path of paths) {
    const rel = relative(root, resolve(root, path));
    if (rel && !rel.startsWith('..') && !isAbsolute(rel)) {
      out.add(rel);
    }
  }
  return [...out];
}

// kodr's own state (run records, prompt history) isn't the turn's work.
function isWorkFile(change) {
  return change.path !== '.kodr' && !change.path.startsWith('.kodr/');
}

function splitNul(output) {
  return output.split('\0').filter(Boolean);
}

function byPath(a, b) {
  if (a.path < b.path) {
    return -1;
  }
  return 1;
}

/**
 * stdout, or null when git fails or times out. GIT_OPTIONAL_LOCKS=0 keeps
 * these reads from taking the index lock a concurrent git command needs.
 * @param {string} cwd
 * @param {string[]} args
 * @param {{ timeoutMs?: number, maxGitOutputBytes?: number }} options
 * @returns {Promise<string|null>}
 */
export function git(cwd, args, options) {
  return new Promise((resolvePromise) => {
    execFile(
      'git',
      args,
      {
        cwd,
        timeout: options.timeoutMs || DEFAULT_TURN_SUMMARY_TIMEOUT_MS,
        maxBuffer: options.maxGitOutputBytes || DEFAULT_MAX_GIT_OUTPUT_BYTES,
        env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
      },
      (err, stdout) => {
        if (err) {
          resolvePromise(null);
          return;
        }
        resolvePromise(stdout);
      },
    );
  });
}
