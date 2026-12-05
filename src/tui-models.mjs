/**
 * Provider-backed model picker helpers for the TUI (specs/tui-model-picker.yaml).
 * Pure normalization, filtering, and line formatting alongside the async
 * provider fetch wrapper that returns `{ error }` instead of throwing.
 */

export const DEFAULT_MODEL_LIST_MAX = 20;
export const DEFAULT_MODEL_LIST_TIMEOUT_MS = 5000;

const DIM = '\x1b[2m';
const GREEN = '\x1b[32m';
const CYAN = '\x1b[36m';
const RESET = '\x1b[0m';

/**
 * @typedef {object} NormalizedModel
 * @property {string} id
 * @property {'loaded'|null} state
 * @property {number|null} loadedContext
 * @property {number|null} maxContext
 */

/**
 * Normalize entries from either `provider.richModels()` (LM Studio) or
 * `provider.models()` (OpenRouter / Ollama), placing loaded models first
 * while preserving relative order within each group.
 * @param {any[]} rawModels
 * @returns {NormalizedModel[]}
 */
export function normalizeModels(rawModels) {
  if (!Array.isArray(rawModels)) {
    return [];
  }
  /** @type {NormalizedModel[]} */
  const loaded = [];
  /** @type {NormalizedModel[]} */
  const other = [];
  for (const item of rawModels) {
    if (!item || typeof item.id !== 'string' || !item.id.trim()) {
      continue;
    }
    const entry = toNormalizedModel(item);
    if (entry.state === 'loaded') {
      loaded.push(entry);
    } else {
      other.push(entry);
    }
  }
  return [...loaded, ...other];
}

function toNormalizedModel(item) {
  let state = null;
  if (item.state === 'loaded') {
    state = 'loaded';
  }
  return {
    id: item.id,
    state,
    loadedContext: intOrNull(item.loaded_context_length),
    maxContext: maxContextFor(item),
  };
}

function intOrNull(value) {
  if (Number.isInteger(value)) {
    return value;
  }
  return null;
}

function maxContextFor(item) {
  if (Number.isInteger(item.max_context_length)) {
    return item.max_context_length;
  }
  if (Number.isInteger(item.context_length)) {
    return item.context_length;
  }
  return null;
}

/**
 * Filter normalized models by case-insensitive substring and cap the result.
 * @param {NormalizedModel[]} models
 * @param {string} [filter]
 * @param {number} [maxListed]
 * @returns {{ shown: NormalizedModel[], total: number }}
 */
export function filterModels(
  models,
  filter = '',
  maxListed = DEFAULT_MODEL_LIST_MAX,
) {
  const needle = (filter || '').trim().toLowerCase();
  let matched = models;
  if (needle) {
    matched = models.filter((model) => model.id.toLowerCase().includes(needle));
  }
  let cap = DEFAULT_MODEL_LIST_MAX;
  if (Number.isInteger(maxListed) && maxListed > 0) {
    cap = maxListed;
  }
  return {
    shown: matched.slice(0, cap),
    total: matched.length,
  };
}

/**
 * Format one numbered model entry for TUI scrollback.
 * @param {NormalizedModel} model
 * @param {number} number
 * @param {string} [currentId]
 * @returns {string}
 */
export function formatModelChoice(model, number, currentId) {
  const parts = [];
  if (model.state === 'loaded') {
    parts.push(`${GREEN}loaded${RESET}`);
  }
  const ctx = formatContextTag(model);
  if (ctx) {
    parts.push(`${DIM}${ctx}${RESET}`);
  }
  if (currentId && model.id === currentId) {
    parts.push(`${CYAN}(current)${RESET}`);
  }
  let line = `  ${number}. ${model.id}`;
  if (parts.length > 0) {
    line += `  ${parts.join(` ${DIM}·${RESET} `)}`;
  }
  return line;
}

function formatContextTag(model) {
  if (
    model.state === 'loaded' &&
    model.loadedContext !== null &&
    model.maxContext !== null
  ) {
    return `${model.loadedContext} / ${model.maxContext} ctx`;
  }
  if (model.state === 'loaded' && model.loadedContext !== null) {
    return `${model.loadedContext} ctx`;
  }
  if (model.maxContext !== null) {
    return `${model.maxContext} ctx`;
  }
  return '';
}

/**
 * Query a provider for its models, preferring `richModels()` when non-empty
 * and falling back to `models()`. Never throws; returns `{ error }` on failure.
 * @param {{ models: () => Promise<any[]>, richModels?: () => Promise<any[]> }} provider
 * @param {{ filter?: string, maxListed?: number }} [options]
 * @returns {Promise<{ models: NormalizedModel[], total: number } | { error: string }>}
 */
export async function fetchAvailableModels(provider, options = {}) {
  try {
    let raw = [];
    if (typeof provider?.richModels === 'function') {
      raw = await provider.richModels();
    }
    if (!Array.isArray(raw) || raw.length === 0) {
      raw = await provider.models();
    }
    const normalized = normalizeModels(raw);
    const { shown, total } = filterModels(
      normalized,
      options.filter,
      options.maxListed,
    );
    return { models: shown, total };
  } catch (err) {
    let message = String(err);
    if (err instanceof Error && err.message) {
      message = err.message;
    }
    return { error: message };
  }
}
