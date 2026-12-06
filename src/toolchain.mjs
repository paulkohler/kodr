/**
 * Deterministic workspace toolchain detection.
 * Inspects top-level manifests, lockfiles, and tool config markers at
 * system-prompt assembly time so the model knows available scripts, runners,
 * and verification configs on turn 0 without spending tool turns.
 */

import { readdir, readFile, stat } from 'node:fs/promises';
import { resolveExistingPath } from './path-jail.mjs';

export const DEFAULT_MAX_TOOLCHAIN_SCRIPTS = 30;
export const DEFAULT_MAX_MANIFEST_BYTES = 262_144;

const NODE_CONFIG_FILES = [
  'tsconfig.json',
  'jsconfig.json',
  'biome.json',
  'biome.jsonc',
  'eslint.config.js',
  'eslint.config.mjs',
  'eslint.config.cjs',
  '.eslintrc.json',
  '.prettierrc',
  'prettier.config.js',
  'prettier.config.mjs',
  'vitest.config.ts',
  'vitest.config.js',
  'vitest.config.mjs',
  'jest.config.js',
  'jest.config.ts',
];

const RUST_CONFIG_FILES = [
  'Cargo.lock',
  'rust-toolchain.toml',
  'rust-toolchain',
  'clippy.toml',
  '.clippy.toml',
  'rustfmt.toml',
  '.rustfmt.toml',
];

const PYTHON_CONFIG_FILES = [
  'ruff.toml',
  '.ruff.toml',
  'mypy.ini',
  'pyrightconfig.json',
  'pytest.ini',
  'tox.ini',
];

const PYTHON_KNOWN_TOOLS = [
  'pytest',
  'ruff',
  'mypy',
  'pyright',
  'black',
  'isort',
  'flake8',
  'coverage',
  'maturin',
];

const GO_CONFIG_FILES = [
  'go.work',
  '.golangci.yml',
  '.golangci.yaml',
  '.golangci.toml',
  '.golangci.json',
];

const NPM_LIFECYCLE_SCRIPTS = new Set([
  'prepare',
  'prepublish',
  'prepublishOnly',
  'prepack',
  'postpack',
  'publish',
  'postpublish',
  'preinstall',
  'install',
  'postinstall',
  'preuninstall',
  'uninstall',
  'postuninstall',
  'preversion',
  'version',
  'postversion',
]);

const KNOWN_ROOT_MARKERS = new Set([
  'package.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'yarn.lock',
  'bun.lock',
  'bun.lockb',
  'package-lock.json',
  'npm-shrinkwrap.json',
  ...NODE_CONFIG_FILES,
  'Cargo.toml',
  ...RUST_CONFIG_FILES,
  'pyproject.toml',
  'requirements.txt',
  'setup.py',
  'Pipfile',
  'Pipfile.lock',
  'uv.lock',
  'poetry.lock',
  '.venv',
  ...PYTHON_CONFIG_FILES,
  'go.mod',
  ...GO_CONFIG_FILES,
]);

/**
 * @typedef {{ path: string, isFile: boolean, isDirectory: boolean, size: number }} RootEntry
 */

/**
 * Resolve maximum package.json script names surfaced in <workspace-toolchain>.
 * @param {number} [option]
 * @returns {number}
 */
export function maxToolchainScripts(option) {
  if (Number.isInteger(option) && option > 0) {
    return option;
  }
  const fromEnv = Number.parseInt(
    process.env.KODR_MAX_TOOLCHAIN_SCRIPTS || '',
    10,
  );
  if (Number.isInteger(fromEnv) && fromEnv > 0) {
    return fromEnv;
  }
  return DEFAULT_MAX_TOOLCHAIN_SCRIPTS;
}

/**
 * Resolve maximum manifest file size in bytes read during toolchain detection.
 * @param {number} [option]
 * @returns {number}
 */
export function maxManifestBytes(option) {
  if (Number.isInteger(option) && option > 0) {
    return option;
  }
  const fromEnv = Number.parseInt(
    process.env.KODR_MAX_MANIFEST_BYTES || '',
    10,
  );
  if (Number.isInteger(fromEnv) && fromEnv > 0) {
    return fromEnv;
  }
  return DEFAULT_MAX_MANIFEST_BYTES;
}

/**
 * Inspect top-level workspace manifests, lockfiles, and config markers.
 * @param {string} cwd - Workspace root
 * @param {{ maxScripts?: number, maxManifestBytes?: number }} [options]
 * @returns {Promise<string|null>}
 */
export async function detectToolchain(cwd, options = {}) {
  const scriptCap = maxToolchainScripts(options.maxScripts);
  const byteCap = maxManifestBytes(options.maxManifestBytes);
  const rootMap = await collectRootEntries(cwd);
  if (!rootMap) {
    return null;
  }

  const blocks = [];
  const nodeBlock = await detectNode(rootMap, byteCap, scriptCap);
  if (nodeBlock) {
    blocks.push(nodeBlock);
  }
  const rustBlock = await detectRust(rootMap, byteCap);
  if (rustBlock) {
    blocks.push(rustBlock);
  }
  const pythonBlock = await detectPython(rootMap, byteCap);
  if (pythonBlock) {
    blocks.push(pythonBlock);
  }
  const goBlock = await detectGo(rootMap, byteCap);
  if (goBlock) {
    blocks.push(goBlock);
  }

  if (blocks.length === 0) {
    return null;
  }
  return blocks.join('\n\n');
}

/**
 * Resolve only known root marker entries, path-jailed to cwd.
 * @param {string} cwd
 * @returns {Promise<Map<string, RootEntry>|null>}
 */
async function collectRootEntries(cwd) {
  let entries;
  try {
    entries = await readdir(cwd, { withFileTypes: true });
  } catch {
    return null;
  }

  /** @type {Map<string, RootEntry>} */
  const map = new Map();
  for (const entry of entries) {
    if (!KNOWN_ROOT_MARKERS.has(entry.name)) {
      continue;
    }
    const resolved = await resolveRootMarker(cwd, entry.name);
    if (resolved) {
      map.set(entry.name, resolved);
    }
  }
  return map;
}

/**
 * @param {string} cwd
 * @param {string} name
 * @returns {Promise<RootEntry|null>}
 */
async function resolveRootMarker(cwd, name) {
  try {
    const resolved = await resolveExistingPath(cwd, name);
    if (!resolved) {
      return null;
    }
    const st = await stat(resolved);
    return {
      path: resolved,
      isFile: st.isFile(),
      isDirectory: st.isDirectory(),
      size: st.size,
    };
  } catch {
    return null;
  }
}

/**
 * @param {RootEntry|undefined} entry
 * @param {number} byteCap
 * @returns {Promise<string|null>}
 */
async function readBoundedText(entry, byteCap) {
  if (!entry?.isFile || entry.size > byteCap) {
    return null;
  }
  try {
    return await readFile(entry.path, 'utf8');
  } catch {
    return null;
  }
}

/**
 * @param {Map<string, RootEntry>} rootMap
 * @param {string} name
 * @returns {boolean}
 */
function hasFile(rootMap, name) {
  const entry = rootMap.get(name);
  return Boolean(entry?.isFile);
}

/**
 * @param {Map<string, RootEntry>} rootMap
 * @param {string[]} names
 * @returns {string[]}
 */
function presentConfigs(rootMap, names) {
  const found = [];
  for (const name of names) {
    if (hasFile(rootMap, name)) {
      found.push(name);
    }
  }
  return found;
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function isSafeIdentifier(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_:./@-]{1,64}$/.test(value);
}

/**
 * @param {unknown} value
 * @returns {string|null}
 */
function sanitizeVersionSpec(value) {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 40) {
    return null;
  }
  if (!/^[A-Za-z0-9_.+<>=^~*|, -]+$/.test(trimmed)) {
    return null;
  }
  return trimmed;
}

/**
 * @param {string} label
 * @param {string[]} details
 * @param {string} suffix
 * @returns {string}
 */
function formatHeader(label, details, suffix) {
  if (details.length > 0) {
    return `${label} (${details.join(', ')}) · ${suffix}`;
  }
  return `${label} · ${suffix}`;
}

/**
 * @param {Map<string, RootEntry>} rootMap
 * @param {number} byteCap
 * @param {number} scriptCap
 * @returns {Promise<string|null>}
 */
async function detectNode(rootMap, byteCap, scriptCap) {
  const text = await readBoundedText(rootMap.get('package.json'), byteCap);
  if (text === null) {
    return null;
  }
  const pkg = parseJsonObject(text);
  if (!pkg) {
    return null;
  }

  const details = nodeDetails(pkg, rootMap);
  const pm = resolveNodePackageManager(pkg, rootMap);
  const lines = [formatHeader('Node.js', details, `package manager: ${pm}`)];

  const scriptsLine = extractNodeScripts(pkg.scripts, scriptCap);
  if (scriptsLine) {
    lines.push(`scripts: ${scriptsLine}`);
  }
  const configs = presentConfigs(rootMap, NODE_CONFIG_FILES);
  if (configs.length > 0) {
    lines.push(`configs: ${configs.join(', ')}`);
  }
  return lines.join('\n');
}

/**
 * @param {string} text
 * @returns {Record<string, unknown>|null}
 */
function parseJsonObject(text) {
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    return /** @type {Record<string, unknown>} */ (parsed);
  } catch {
    return null;
  }
}

/**
 * @param {Record<string, unknown>} pkg
 * @param {Map<string, RootEntry>} rootMap
 * @returns {string[]}
 */
function nodeDetails(pkg, rootMap) {
  const details = [];
  if (pkg.type === 'module') {
    details.push('ESM');
  } else if (pkg.type === 'commonjs') {
    details.push('CJS');
  }
  if (
    pkg.engines &&
    typeof pkg.engines === 'object' &&
    !Array.isArray(pkg.engines)
  ) {
    const engines = /** @type {Record<string, unknown>} */ (pkg.engines);
    const nodeVer = sanitizeVersionSpec(engines.node);
    if (nodeVer) {
      details.push(`node ${nodeVer}`);
    }
  }
  const hasWorkspacesField =
    Array.isArray(pkg.workspaces) ||
    (Boolean(pkg.workspaces) && typeof pkg.workspaces === 'object');
  if (hasWorkspacesField || hasFile(rootMap, 'pnpm-workspace.yaml')) {
    details.push('workspaces');
  }
  return details;
}

/**
 * @param {Record<string, unknown>} pkg
 * @param {Map<string, RootEntry>} rootMap
 * @returns {string}
 */
function resolveNodePackageManager(pkg, rootMap) {
  if (typeof pkg.packageManager === 'string') {
    const match = pkg.packageManager
      .trim()
      .match(/^(pnpm|yarn|bun|npm)(?:@|$)/);
    if (match) {
      return match[1];
    }
  }
  if (hasFile(rootMap, 'pnpm-lock.yaml')) {
    return 'pnpm';
  }
  if (hasFile(rootMap, 'yarn.lock')) {
    return 'yarn';
  }
  if (hasFile(rootMap, 'bun.lock') || hasFile(rootMap, 'bun.lockb')) {
    return 'bun';
  }
  if (
    hasFile(rootMap, 'package-lock.json') ||
    hasFile(rootMap, 'npm-shrinkwrap.json')
  ) {
    return 'npm';
  }
  return 'npm (no lockfile)';
}

/**
 * @param {unknown} rawScripts
 * @param {number} scriptCap
 * @returns {string|null}
 */
function extractNodeScripts(rawScripts, scriptCap) {
  if (
    !rawScripts ||
    typeof rawScripts !== 'object' ||
    Array.isArray(rawScripts)
  ) {
    return null;
  }
  const scripts = /** @type {Record<string, unknown>} */ (rawScripts);
  const kept = [];
  for (const [name, cmd] of Object.entries(scripts)) {
    if (typeof cmd !== 'string' || !cmd.trim()) {
      continue;
    }
    if (!isSafeIdentifier(name)) {
      continue;
    }
    if (isSkippedLifecycleScript(name, scripts)) {
      continue;
    }
    kept.push(name);
  }
  if (kept.length === 0) {
    return null;
  }
  if (kept.length > scriptCap) {
    const shown = kept.slice(0, scriptCap).join(', ');
    return `${shown} (+${kept.length - scriptCap} more)`;
  }
  return kept.join(', ');
}

/**
 * @param {string} name
 * @param {Record<string, unknown>} scripts
 * @returns {boolean}
 */
function isSkippedLifecycleScript(name, scripts) {
  if (NPM_LIFECYCLE_SCRIPTS.has(name)) {
    return true;
  }
  if (
    name.startsWith('pre') &&
    name.length > 3 &&
    Object.hasOwn(scripts, name.slice(3))
  ) {
    return true;
  }
  if (
    name.startsWith('post') &&
    name.length > 4 &&
    Object.hasOwn(scripts, name.slice(4))
  ) {
    return true;
  }
  return false;
}

/**
 * @param {Map<string, RootEntry>} rootMap
 * @param {number} byteCap
 * @returns {Promise<string|null>}
 */
async function detectRust(rootMap, byteCap) {
  const text = await readBoundedText(rootMap.get('Cargo.toml'), byteCap);
  if (text === null) {
    return null;
  }
  const parsed = parseCargoToml(text);
  const details = [];
  if (parsed.edition) {
    details.push(`edition ${parsed.edition}`);
  }
  if (parsed.rustVersion) {
    details.push(`rust-version ${parsed.rustVersion}`);
  }
  if (parsed.hasWorkspace) {
    details.push('workspace');
  }

  const lines = [formatHeader('Rust', details, 'build/test: cargo')];
  const configs = presentConfigs(rootMap, RUST_CONFIG_FILES);
  if (configs.length > 0) {
    lines.push(`configs: ${configs.join(', ')}`);
  }
  return lines.join('\n');
}

/**
 * @param {string} text
 * @returns {{ edition: string|null, rustVersion: string|null, hasWorkspace: boolean }}
 */
function parseCargoToml(text) {
  let section = '';
  let edition = null;
  let rustVersion = null;
  let hasWorkspace = false;

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) {
      continue;
    }
    const header = line.match(/^\[([^\]]+)\]/);
    if (header) {
      section = header[1].trim();
      if (section === 'workspace' || section.startsWith('workspace.')) {
        hasWorkspace = true;
      }
      continue;
    }
    if (section !== 'package' && section !== 'workspace.package') {
      continue;
    }
    if (!edition) {
      const m = line.match(/^edition\s*=\s*["'](\d{4})["']/);
      if (m) {
        edition = m[1];
      }
    }
    if (!rustVersion) {
      const m = line.match(/^rust-version\s*=\s*["']([0-9.]+)["']/);
      if (m) {
        rustVersion = m[1];
      }
    }
  }
  return { edition, rustVersion, hasWorkspace };
}

/**
 * @param {Map<string, RootEntry>} rootMap
 * @param {number} byteCap
 * @returns {Promise<string|null>}
 */
async function detectPython(rootMap, byteCap) {
  const hasPyproject = hasFile(rootMap, 'pyproject.toml');
  const hasFallback =
    hasFile(rootMap, 'requirements.txt') ||
    hasFile(rootMap, 'setup.py') ||
    hasFile(rootMap, 'Pipfile');
  if (!hasPyproject && !hasFallback) {
    return null;
  }

  let pyprojectText = null;
  if (hasPyproject) {
    pyprojectText = await readBoundedText(
      rootMap.get('pyproject.toml'),
      byteCap,
    );
    if (pyprojectText === null && !hasFallback) {
      return null;
    }
  }

  const details = [];
  /** @type {string[]} */
  let tools = [];
  if (pyprojectText) {
    const parsed = parsePyprojectToml(pyprojectText);
    if (parsed.requiresPython) {
      details.push(`python ${parsed.requiresPython}`);
    }
    tools = parsed.tools;
  }

  const runner = resolvePythonRunner(rootMap);
  const lines = [formatHeader('Python', details, `runner: ${runner}`)];
  if (tools.length > 0) {
    lines.push(`tools: ${tools.join(', ')}`);
  }
  const configs = presentConfigs(rootMap, PYTHON_CONFIG_FILES);
  if (configs.length > 0) {
    lines.push(`configs: ${configs.join(', ')}`);
  }
  return lines.join('\n');
}

/**
 * @param {Map<string, RootEntry>} rootMap
 * @returns {string}
 */
function resolvePythonRunner(rootMap) {
  if (hasFile(rootMap, 'uv.lock')) {
    return 'uv (uv run)';
  }
  if (hasFile(rootMap, 'poetry.lock')) {
    return 'poetry (poetry run)';
  }
  if (hasFile(rootMap, 'Pipfile.lock') || hasFile(rootMap, 'Pipfile')) {
    return 'pipenv (pipenv run)';
  }
  const venv = rootMap.get('.venv');
  if (venv?.isDirectory) {
    return '.venv (.venv/bin/python)';
  }
  return 'python / pip';
}

/**
 * @param {string} text
 * @returns {{ requiresPython: string|null, tools: string[] }}
 */
function parsePyprojectToml(text) {
  let requiresPython = null;
  const reqMatch = text.match(/^\s*requires-python\s*=\s*["']([^"']+)["']/m);
  if (reqMatch) {
    requiresPython = sanitizeVersionSpec(reqMatch[1]);
  }

  const foundTools = new Set();
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) {
      continue;
    }
    const m = line.match(/^\[tool\.([A-Za-z0-9_-]+)(?:\.|\])/);
    if (m) {
      foundTools.add(m[1]);
    }
  }

  const tools = [];
  for (const known of PYTHON_KNOWN_TOOLS) {
    if (foundTools.has(known)) {
      tools.push(known);
    }
  }
  return { requiresPython, tools };
}

/**
 * @param {Map<string, RootEntry>} rootMap
 * @param {number} byteCap
 * @returns {Promise<string|null>}
 */
async function detectGo(rootMap, byteCap) {
  const text = await readBoundedText(rootMap.get('go.mod'), byteCap);
  if (text === null) {
    return null;
  }
  const details = [];
  const goMatch = text.match(/^\s*go\s+([0-9]+\.[0-9]+(?:\.[0-9]+)?)\s*$/m);
  if (goMatch) {
    details.push(`go ${goMatch[1]}`);
  }
  if (hasFile(rootMap, 'go.work')) {
    details.push('workspace');
  }

  const lines = [formatHeader('Go', details, 'build/test: go')];
  const configs = presentConfigs(rootMap, GO_CONFIG_FILES);
  if (configs.length > 0) {
    lines.push(`configs: ${configs.join(', ')}`);
  }
  return lines.join('\n');
}
