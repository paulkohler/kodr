/**
 * Skill discovery, loading, and slash-command expansion.
 * A skill is a SKILL.md file with YAML frontmatter (name, description)
 * and a markdown body of instructions. Skills live under <root>/<dir>/SKILL.md
 * for each root in SKILL_ROOTS. Discovery surfaces the name, description, and
 * directory; the body is loaded on demand via the load_skill tool, or injected
 * directly when the user invokes `/<skill-name> [arguments]`
 * (specs/skill-slash-commands.yaml).
 */

import { readdir, readFile } from 'node:fs/promises';
import { posix } from 'node:path';
import { resolveExistingPath } from './path-jail.mjs';

/**
 * Workspace skill roots, highest precedence first. A name defined in more than
 * one root resolves to the first root's copy.
 */
export const SKILL_ROOTS = ['.kodr/skills', '.agents/skills', '.claude/skills'];

/**
 * @typedef {object} SkillFile
 * @property {string} name
 * @property {string} description
 * @property {string} path - Workspace-relative skill directory
 * @property {string} body - Markdown after the frontmatter, verbatim
 */

/**
 * List available skills in a workspace, deduplicated by name.
 * @param {string} cwd - Workspace root
 * @returns {Promise<Array<{name: string, description: string, path: string}>>}
 */
export async function discoverSkills(cwd) {
  const seen = new Set();
  const skills = [];
  for await (const skill of eachSkill(cwd)) {
    if (seen.has(skill.name)) {
      continue;
    }
    seen.add(skill.name);
    skills.push({
      name: skill.name,
      description: skill.description,
      path: skill.path,
    });
  }
  return skills;
}

/**
 * Load a single skill's full instructions by name.
 * Matches the frontmatter name, falling back to the directory name. Roots are
 * walked in precedence order and the first match wins, so a shadowed
 * duplicate is never returned.
 * @param {string} cwd - Workspace root
 * @param {string} name - Skill name as listed by discoverSkills
 * @returns {Promise<{name: string, description: string, path: string, instructions: string}|null>}
 */
export async function loadSkill(cwd, name) {
  for await (const skill of eachSkill(cwd)) {
    if (skill.name === name) {
      return {
        name: skill.name,
        description: skill.description,
        path: skill.path,
        instructions: skill.body,
      };
    }
  }
  return null;
}

/**
 * Parse `/<name> [arguments]`. Returns null for anything else, including a
 * bare slash and an absolute path (`/Users/x/notes.md ...`), whose first word
 * contains a further slash.
 * @param {string} prompt
 * @returns {{name: string, args: string}|null}
 */
export function parseSkillCommand(prompt) {
  if (typeof prompt !== 'string') {
    return null;
  }
  const match = /^\/([A-Za-z0-9][A-Za-z0-9._-]*)(?:\s+([\s\S]*))?$/.exec(
    prompt.trim(),
  );
  if (!match) {
    return null;
  }
  return { name: match[1], args: (match[2] || '').trim() };
}

/**
 * Expand a `/<skill-name> [arguments]` prompt into the user message the model
 * sees. Returns null when the prompt isn't an invocation of a discovered
 * skill, so the caller sends the prompt verbatim. SKILL.md is read fresh here,
 * not from a discovery cache, so an edited skill takes effect on the next run.
 * @param {string} cwd - Workspace root
 * @param {string} prompt - Raw task prompt
 * @returns {Promise<{skill: string, path: string, args: string, content: string}|null>}
 */
export async function expandSkillCommand(cwd, prompt) {
  const parsed = parseSkillCommand(prompt);
  if (!parsed) {
    return null;
  }
  const skill = await loadSkill(cwd, parsed.name);
  if (!skill) {
    return null;
  }
  return {
    skill: skill.name,
    path: skill.path,
    args: parsed.args,
    content: formatSkillInvocation(skill, parsed.args),
  };
}

/**
 * Build the user message for an invoked skill: the body wrapped with its name
 * and directory (so bundled files can be located), then the arguments.
 * @param {{name: string, path: string, instructions: string}} skill
 * @param {string} args
 * @returns {string}
 */
export function formatSkillInvocation(skill, args) {
  let body = skill.instructions;
  if (!body.endsWith('\n')) {
    body += '\n';
  }
  let task = `ARGUMENTS: ${args}`;
  if (!args) {
    task = 'No arguments were given; carry out the skill as written.';
  }
  return [
    `The user invoked the \`${skill.name}\` skill. Its full instructions are below -- do not call load_skill for it; follow them directly.`,
    '',
    `<skill name="${skill.name}" path="${skill.path}">`,
    `${body}</skill>`,
    '',
    task,
  ].join('\n');
}

/**
 * Yield every parseable skill across all roots, in precedence order and,
 * within a root, sorted directory order. Duplicates are yielded; callers
 * decide (first wins).
 * @param {string} cwd
 * @returns {AsyncGenerator<SkillFile>}
 */
async function* eachSkill(cwd) {
  for (const root of SKILL_ROOTS) {
    for (const dirName of await skillDirNames(cwd, root)) {
      const skill = await readSkill(cwd, root, dirName);
      if (skill) {
        yield skill;
      }
    }
  }
}

/**
 * List skill directory names under one root, sorted. A missing, unreadable,
 * or out-of-workspace root yields none.
 * @param {string} cwd
 * @param {string} root
 * @returns {Promise<string[]>}
 */
async function skillDirNames(cwd, root) {
  let dir;
  try {
    dir = await resolveExistingPath(cwd, root);
  } catch {
    return [];
  }
  if (!dir) {
    return [];
  }

  try {
    const entries = await readdir(dir, { withFileTypes: true });
    return entries
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort();
  } catch {
    return [];
  }
}

/**
 * Read and parse one skill directory's SKILL.md.
 * @param {string} cwd
 * @param {string} root - Skill root, e.g. .claude/skills
 * @param {string} dirName - Skill directory name under the root
 * @returns {Promise<SkillFile|null>}
 */
async function readSkill(cwd, root, dirName) {
  const path = posix.join(root, dirName);

  let resolved;
  try {
    resolved = await resolveExistingPath(cwd, posix.join(path, 'SKILL.md'));
  } catch {
    return null;
  }
  if (!resolved) {
    return null;
  }

  let raw;
  try {
    raw = await readFile(resolved, 'utf8');
  } catch {
    return null;
  }

  const { frontmatter, body } = parseFrontmatter(raw);
  return {
    name: frontmatter.name || dirName,
    description: frontmatter.description || '',
    path,
    body,
  };
}

/**
 * Parse a leading YAML frontmatter block of simple key:value pairs.
 * The body after the closing --- is preserved verbatim \u2014 indentation and
 * intentional whitespace in skill instructions are left intact.
 * @param {string} raw
 * @returns {{frontmatter: Record<string, string>, body: string}}
 */
export function parseFrontmatter(raw) {
  const text = raw.replace(/^\uFEFF/, '');
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  if (!match) {
    return { frontmatter: {}, body: text };
  }

  const frontmatter = {};
  for (const line of match[1].split('\n')) {
    const pair = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (!pair) {
      continue;
    }
    frontmatter[pair[1]] = stripQuotes(pair[2].trim());
  }

  return { frontmatter, body: text.slice(match[0].length) };
}

function stripQuotes(value) {
  if (value.length < 2) {
    return value;
  }
  const first = value[0];
  const last = value[value.length - 1];
  if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
    return value.slice(1, -1);
  }
  return value;
}
