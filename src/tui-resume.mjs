/**
 * Resumed conversations in the TUI (specs/tui-resume.yaml): the earlier
 * messages drawn as scrollback lines the way they looked live, and the
 * listing of recent conversations /resume picks from.
 */

import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { isRunRecordFilename, sanitizePriorMessages } from './cli.mjs';
import { formatToolCall, formatToolResult } from './format.mjs';
import { PROMPT_ECHO } from './tui-commands.mjs';
import { createMarkdownRenderer } from './tui-markdown.mjs';
import { PLAN_NOTE_START, PLAN_OFF_NOTE_START } from './tui-plan.mjs';
import { toolDetailLines } from './tui-tool-output.mjs';

export const DEFAULT_RESUME_MAX_MESSAGES = 200;
export const DEFAULT_RESUME_MAX_RECORDS = 50;
export const DEFAULT_RESUME_MAX_LISTED = 10;

const DIM = '\x1b[2m';
const RESET = '\x1b[0m';

// Where the notes kodr appends to a sent prompt begin (src/mentions.mjs,
// src/turn-undo.mjs, src/tui-shell.mjs, src/tui-plan.mjs); the earliest one
// found ends the typed text.
const NOTE_STARTS = [
  '\n\nPaths mentioned above, relative to the workspace',
  '\n\nThe user undid the file changes of your previous turn.',
  '\n\nShell commands the user ran in the workspace before this message',
  PLAN_NOTE_START,
  PLAN_OFF_NOTE_START,
];

/**
 * @typedef {object} ResumeLine
 * @property {string} line
 * @property {string[]} [details] - Ctrl+O lines under it
 */

/**
 * @typedef {object} Conversation
 * @property {string} path - The run record holding it
 * @property {string} timestamp - ISO time the record was saved
 * @property {number} count - Messages (no system message)
 * @property {string} firstPrompt
 * @property {string} lastPrompt
 */

/**
 * Scrollback lines for earlier messages: prompts echoed, answers rendered,
 * tool calls with their results and details.
 * @param {any[]} messages - Without the system message
 * @param {{ maxMessages?: number, toolOutputMaxLines?: number }} [options]
 * @returns {ResumeLine[]}
 */
export function conversationLines(messages, options = {}) {
  const max = options.maxMessages || DEFAULT_RESUME_MAX_MESSAGES;
  const shown = messages.slice(-max);
  /** @type {ResumeLine[]} */
  const out = [];
  if (shown.length < messages.length) {
    const hidden = messages.length - shown.length;
    out.push({ line: `${DIM}… ${hidden} earlier messages not shown${RESET}` });
  }
  // A call's args, by id, for its result's summary and details.
  const calls = new Map();
  let previous = null;
  for (const message of shown) {
    // view_image's pixels ride in a user message after its tool result
    // (src/tool-loop.mjs); that isn't a prompt.
    if (!(message?.role === 'user' && previous?.role === 'tool')) {
      out.push(...messageLines(message, calls, options.toolOutputMaxLines));
    }
    previous = message;
  }
  return out;
}

function messageLines(message, calls, maxLines) {
  if (message?.role === 'user') {
    return promptLines(typedPrompt(contentText(message.content)));
  }
  if (message?.role === 'assistant') {
    return assistantLines(message, calls);
  }
  if (message?.role === 'tool') {
    return [toolResultLine(message, calls, maxLines)];
  }
  return [];
}

function promptLines(text) {
  const [first, ...rest] = text.split('\n');
  return [
    { line: `${PROMPT_ECHO} ${first}` },
    ...rest.map((line) => ({ line: `  ${line}` })),
  ];
}

function assistantLines(message, calls) {
  const out = [];
  const text = contentText(message.content).trim();
  if (text) {
    const renderLine = createMarkdownRenderer();
    for (const line of text.split('\n')) {
      out.push({ line: renderLine(line) });
    }
  }
  for (const call of message.tool_calls || []) {
    const name = call?.function?.name || '?';
    const args = parseJson(call?.function?.arguments) || {};
    calls.set(call?.id, { name, args });
    out.push({ line: formatToolCall(name, args) });
  }
  return out;
}

function toolResultLine(message, calls, maxLines) {
  const call = calls.get(message.tool_call_id) || { name: '?', args: {} };
  const text = contentText(message.content);
  let result = parseJson(text);
  if (!result || typeof result !== 'object' || Array.isArray(result)) {
    result = { content: text }; // read_file's text, or anything not JSON
  }
  return {
    line: formatToolResult(call.name, result),
    details: toolDetailLines(call.name, call.args, result, maxLines),
  };
}

/**
 * A sent prompt as the user typed it: without the notes kodr appended.
 * @param {string} text
 * @returns {string}
 */
export function typedPrompt(text) {
  let end = text.length;
  for (const start of NOTE_STARTS) {
    const at = text.indexOf(start);
    if (at !== -1 && at < end) {
      end = at;
    }
  }
  return text.slice(0, end);
}

function contentText(content) {
  if (typeof content === 'string') {
    return content;
  }
  if (!Array.isArray(content)) {
    return '';
  }
  return content.map(partText).join('');
}

function partText(part) {
  if (typeof part === 'string') {
    return part;
  }
  if (part?.type === 'image_url') {
    return '[image]';
  }
  return part?.text || '';
}

function parseJson(text) {
  if (typeof text !== 'string') {
    return null;
  }
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * The conversations in the newest run records, newest first, each once at
 * its newest record.
 * @param {string} runsDir
 * @param {{ maxRecords?: number, maxListed?: number }} [options]
 * @returns {Promise<Conversation[]>}
 */
export async function listConversations(runsDir, options = {}) {
  const maxRecords = options.maxRecords || DEFAULT_RESUME_MAX_RECORDS;
  const maxListed = options.maxListed || DEFAULT_RESUME_MAX_LISTED;
  let names = [];
  try {
    names = (await readdir(runsDir)).filter(isRunRecordFilename).sort();
  } catch {
    return [];
  }
  const newest = names.slice(-maxRecords).reverse();
  const kept = [];
  for (const name of newest) {
    const record = await loadConversation(join(runsDir, name));
    if (!record || record.messages.length === 0) {
      continue;
    }
    if (!kept.some((later) => continues(later.messages, record.messages))) {
      kept.push(record);
    }
  }
  return kept.slice(0, maxListed).map(describeConversation);
}

/**
 * A run record's conversation, or null when it can't be read.
 * @param {string} path
 * @returns {Promise<{ path: string, timestamp: string, messages: any[], stoppedReason: string|null, filesChanged: string[] }|null>}
 */
export async function loadConversation(path) {
  try {
    const data = JSON.parse(await readFile(path, 'utf8'));
    if (!Array.isArray(data.messages)) {
      return null;
    }
    const messages = sanitizePriorMessages(
      data.messages.filter((message) => message?.role !== 'system'),
    );
    let stoppedReason = null;
    if (typeof data.stoppedReason === 'string') {
      stoppedReason = data.stoppedReason;
    }
    let filesChanged = [];
    if (Array.isArray(data.filesChanged)) {
      filesChanged = data.filesChanged;
    }
    return {
      path,
      timestamp: String(data.timestamp || ''),
      messages,
      stoppedReason,
      filesChanged,
    };
  } catch {
    return null;
  }
}

// Whether `later` carries on the conversation `earlier` holds.
function continues(later, earlier) {
  const last = earlier.length - 1;
  return (
    later.length >= earlier.length &&
    same(later[0], earlier[0]) &&
    same(later[last], earlier[last])
  );
}

function same(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

function describeConversation(record) {
  const prompts = record.messages
    .filter((message) => message.role === 'user')
    .map((message) => typedPrompt(contentText(message.content)));
  return {
    path: record.path,
    timestamp: record.timestamp,
    count: record.messages.length,
    firstPrompt: prompts[0] || '',
    lastPrompt: prompts.at(-1) || '',
  };
}

/**
 * One listing line: `  1  2026-12-01 14:02 · 12 messages · first → last`.
 * @param {Conversation} conversation
 * @param {number} number
 * @returns {string}
 */
export function conversationListLine(conversation, number) {
  const first = clip(conversation.firstPrompt);
  let prompts = first;
  if (conversation.lastPrompt !== conversation.firstPrompt) {
    prompts += ` ${DIM}→${RESET} ${clip(conversation.lastPrompt)}`;
  }
  return `  ${number}  ${DIM}${localTime(conversation.timestamp)} · ${conversation.count} messages ·${RESET} ${prompts}`;
}

/**
 * `YYYY-MM-DD HH:MM` in local time, or the text as given when it isn't a
 * time.
 * @param {string} iso
 * @returns {string}
 */
export function localTime(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return iso;
  }
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

// A prompt on one short line.
function clip(text) {
  const flat = text.replace(/\s+/g, ' ').trim();
  const chars = [...flat];
  if (chars.length <= 40) {
    return flat;
  }
  return `${chars.slice(0, 39).join('')}…`;
}
