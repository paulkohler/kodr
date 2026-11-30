/**
 * /undo for the TUI (specs/tui-undo.yaml): put the files the last turn
 * changed back to their content in the turn's snapshot
 * (src/turn-changes.mjs), delete the files it created, and leave files that
 * were untracked before the turn, which the snapshot has no copy of. Only
 * working-tree files change -- never the index, commits, or branches.
 */

import { lstat, unlink } from 'node:fs/promises';
import { resolve } from 'node:path';

import { git } from './turn-changes.mjs';

const DIM = '\x1b[2m';
const RED = '\x1b[31m';
const GREEN = '\x1b[32m';
const YELLOW = '\x1b[33m';
const RESET = '\x1b[0m';

/**
 * @typedef {object} UndoPlan
 * @property {string[]} restore - In the snapshot: put back its content
 * @property {string[]} remove - Created by the turn: delete
 * @property {string[]} keep - Untracked before the turn: no copy to restore
 */

/**
 * What undoing the turn would do to each file it changed. null when git
 * can't say which files the snapshot holds.
 * @param {string} cwd
 * @param {import('./turn-changes.mjs').TurnSnapshot} snapshot
 * @param {import('./turn-changes.mjs').FileChange[]} changes
 * @param {{ timeoutMs?: number, maxGitOutputBytes?: number }} [options]
 * @returns {Promise<UndoPlan|null>}
 */
export async function planUndo(cwd, snapshot, changes, options = {}) {
  const paths = changes.map((change) => change.path);
  const inBase = await snapshotPaths(cwd, snapshot.base, paths, options);
  if (!inBase) {
    return null;
  }
  /** @type {UndoPlan} */
  const plan = { restore: [], remove: [], keep: [] };
  for (const path of paths) {
    if (inBase.has(path)) {
      plan.restore.push(path);
    } else if (snapshot.untracked.has(path)) {
      plan.keep.push(path);
    } else {
      plan.remove.push(path);
    }
  }
  return plan;
}

/**
 * Carry out a plan. Every file is attempted; the ones that failed come back
 * in `failed`.
 * @param {string} cwd
 * @param {import('./turn-changes.mjs').TurnSnapshot} snapshot
 * @param {UndoPlan} plan
 * @param {{ timeoutMs?: number, maxGitOutputBytes?: number }} [options]
 * @returns {Promise<{ restored: string[], removed: string[], failed: string[] }>}
 */
export async function applyUndo(cwd, snapshot, plan, options = {}) {
  const restored = [];
  const removed = [];
  const failed = [];
  if (plan.restore.length > 0) {
    const out = await git(
      cwd,
      [
        '--literal-pathspecs',
        'restore',
        `--source=${snapshot.base}`,
        '--worktree',
        '--',
        ...plan.restore,
      ],
      options,
    );
    if (out === null) {
      failed.push(...plan.restore);
    } else {
      restored.push(...plan.restore);
    }
  }
  for (const path of plan.remove) {
    if (await removeFile(resolve(cwd, path))) {
      removed.push(path);
    } else {
      failed.push(path);
    }
  }
  return { restored, removed, failed };
}

/**
 * The plan as scrollback lines, one per file.
 * @param {UndoPlan} plan
 * @returns {string[]}
 */
export function undoPlanLines(plan) {
  return [
    ...plan.restore.map((path) => `  ${GREEN}restore${RESET} ${path}`),
    ...plan.remove.map((path) => `  ${RED}delete${RESET} ${path}`),
    ...plan.keep.map(
      (path) =>
        `  ${YELLOW}can't restore${RESET} ${path} ${DIM}-- untracked before the turn${RESET}`,
    ),
  ];
}

/**
 * The note the next prompt carries after an undo, so the model knows its
 * edits are gone.
 * @param {{ restored: string[], removed: string[] }} done
 * @returns {string}
 */
export function undoNote(done) {
  const parts = [];
  if (done.restored.length > 0) {
    parts.push(
      `restored to their content before that turn: ${done.restored.join(', ')}`,
    );
  }
  if (done.removed.length > 0) {
    parts.push(`deleted (that turn created them): ${done.removed.join(', ')}`);
  }
  if (parts.length === 0) {
    return '';
  }
  return `\n\nThe user undid the file changes of your previous turn. Files ${parts.join('; ')}. The conversation above still shows those edits, but they are no longer in the workspace.`;
}

// The given paths (relative to cwd) that the snapshot's tree holds.
async function snapshotPaths(cwd, base, paths, options) {
  if (paths.length === 0) {
    return new Set();
  }
  const out = await git(
    cwd,
    [
      '--literal-pathspecs',
      'ls-tree',
      '-r',
      '-z',
      '--name-only',
      base,
      '--',
      ...paths,
    ],
    options,
  );
  if (out === null) {
    return null;
  }
  return new Set(out.split('\0').filter(Boolean));
}

// Delete a file or symlink the turn created; never a directory.
async function removeFile(absolute) {
  try {
    const info = await lstat(absolute);
    if (info.isDirectory()) {
      return false;
    }
    await unlink(absolute);
    return true;
  } catch (err) {
    return err?.code === 'ENOENT';
  }
}
