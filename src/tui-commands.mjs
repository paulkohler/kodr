/**
 * TUI slash-command dispatch (see specs/tui-slash-commands.yaml) -- pure.
 *
 * A slash command is a session meta-command: it acts on the conversation, the
 * per-session config, or the view, rather than being sent to the model as a
 * prompt. This module is the parse-and-dispatch layer the TUI input loop calls
 * before submit(); it mutates the shared TUI state (scrollback, and a small
 * `session` config bag) and returns an `effect` telling the imperative shell
 * (src/tui.mjs) what to do next -- quit, start a run, cancel one, compact, or
 * shell out for a diff/doctor report. Kept free of terminal or async I/O so
 * the whole command set unit-tests without a TTY, mirroring the
 * tui-state / tui-render split.
 */

import { formatNotice } from './format.mjs';
import { copyChoice } from './tui-copy.mjs';
import {
  pushLine,
  pushLineWithDetails,
  resetContextTokens,
} from './tui-state.mjs';

/** Cyan caret an echoed prompt or command line carries in scrollback. */
export const PROMPT_ECHO = '\x1b[36m›\x1b[0m';

/**
 * Echo a submitted line into scrollback: every line of a multi-line input,
 * the first after the caret and the rest indented to match. Details go
 * under the last line, for Ctrl+O (a collapsed paste's text,
 * specs/tui-paste-collapse.yaml).
 * @param {import('./tui-state.mjs').TuiState} state
 * @param {string} text
 * @param {string[]} [details]
 */
export function echoPrompt(state, text, details = []) {
  const lines = text.split('\n');
  const last = lines.length - 1;
  lines.forEach((line, i) => {
    let shown = `  ${line}`;
    if (i === 0) {
      shown = `${PROMPT_ECHO} ${line}`;
    }
    if (i === last) {
      pushLineWithDetails(state, shown, details);
    } else {
      pushLine(state, shown);
    }
  });
}

/**
 * @typedef {object} TuiSession
 * @property {string} provider - Resolved provider name (display/print only)
 * @property {string} [model] - Chosen model id (--model or /model); unset resolves per run
 * @property {string} [testCommand] - Verify command (mutable via /test)
 * @property {boolean} approveCommands - Command-approval toggle (/approve)
 * @property {Set<string>} [allowedCommands] - Commands answered `a` (always) at an approval
 * @property {boolean} [mouse] - Mouse-capture toggle (/mouse)
 * @property {boolean} [notify] - Long-turn notifications toggle (/notify)
 * @property {boolean} reasoning - Reasoning-tokens toggle (/reasoning)
 * @property {boolean} reasoningSupported - Whether the provider supports it
 * @property {number} [contextWindow] - Configured window, if any (/context)
 * @property {object[]} messages - Current conversation, for /history
 * @property {string|null} lastPrompt - Last task prompt, for /retry
 */

/**
 * @typedef {object} CommandOutcome
 * @property {boolean} handled - True when a known command was dispatched
 * @property {string} effect - none | quit | clear | start-run | cancel-run | compact | continue | undo | resume-list | resume | model-list | model-pick | edit | find | copy | plan | diff | doctor | mouse
 * @property {string} [prompt] - Prompt to (re-)run, for effect start-run
 * @property {number} [number] - The listed item, for effect resume or model-pick
 * @property {string} [filter] - Substring filter, for effect model-list
 * @property {string} [text] - Initial seed text, for effect edit
 * @property {string} [query] - Initial search query, for effect find
 * @property {{ text: string, label: string, blocks: number }} [copy] - What to copy, for effect copy
 */

/**
 * The command table: primary name first, then aliases. Exported so /help and
 * tests enumerate the exact recognized set.
 */
export const COMMANDS = [
  { names: ['help', '?'], summary: 'list these commands', run: cmdHelp },
  {
    names: ['compact'],
    summary: 'compress the conversation and continue',
    run: cmdCompact,
  },
  {
    names: ['continue'],
    summary: 'resume a turn that hit the tool-turn limit',
    run: cmdContinue,
  },
  {
    names: ['clear', 'new'],
    summary: 'start a fresh conversation',
    run: cmdClear,
  },
  { names: ['retry'], summary: 're-run the last prompt fresh', run: cmdRetry },
  {
    names: ['resume'],
    summary: 'list recent conversations, or switch to one (/resume <n>)',
    run: cmdResume,
  },
  {
    names: ['undo'],
    summary: 'put back the files the last turn changed',
    run: cmdUndo,
  },
  {
    names: ['plan'],
    summary: 'toggle plan mode: read and plan, no file changes (shift+tab)',
    run: cmdPlan,
  },
  {
    names: ['stop', 'cancel'],
    summary: 'abort the running turn',
    run: cmdStop,
  },
  {
    names: ['model'],
    summary: 'list available models, or switch (/model <n|id> | list [filter])',
    run: cmdModel,
  },
  { names: ['provider'], summary: 'show the provider', run: cmdProvider },
  {
    names: ['context', 'tokens'],
    summary: 'show context window and token counts',
    run: cmdContext,
  },
  { names: ['cost'], summary: 'show accumulated cost', run: cmdCost },
  {
    names: ['diff'],
    summary: 'show the git diff of this session',
    run: cmdDiff,
  },
  {
    names: ['edit'],
    summary: 'open the prompt in your external editor (ctrl+g)',
    run: cmdEdit,
  },
  {
    names: ['find'],
    summary: 'search scrollback output (ctrl+f)',
    run: cmdFind,
  },
  {
    names: ['copy'],
    summary: 'copy the last answer, or its nth code block (/copy <n>)',
    run: cmdCopy,
  },
  {
    names: ['history', 'messages'],
    summary: 'show the conversation so far',
    run: cmdHistory,
  },
  {
    names: ['test'],
    summary: 'show or set the verify command (/test <cmd>)',
    run: cmdTest,
  },
  {
    names: ['approve'],
    summary: 'toggle per-command approval (/approve list | clear)',
    run: cmdApprove,
  },
  {
    names: ['mouse'],
    summary:
      'toggle mouse capture (off: select/copy text; on: wheel via mouse)',
    run: cmdMouse,
  },
  {
    names: ['reasoning'],
    summary: 'toggle reasoning tokens',
    run: cmdReasoning,
  },
  {
    names: ['notify'],
    summary: 'toggle the bell and notification when a long turn needs you',
    run: cmdNotify,
  },
  { names: ['doctor'], summary: 'run preflight checks', run: cmdDoctor },
  { names: ['quit', 'exit'], summary: 'leave the TUI', run: cmdQuit },
];

const BY_NAME = new Map();
for (const def of COMMANDS) {
  for (const name of def.names) {
    BY_NAME.set(name, def);
  }
}

/**
 * Parse the input's command shape. Recognizes a leading `/word`; the word
 * (lowercased, without the slash) is the name and the remainder (trimmed) is
 * the argument. Says nothing about whether the name is a known command.
 * @param {string} input
 * @returns {{ isCommand: boolean, name: string, arg: string }}
 */
export function parseCommand(input) {
  const trimmed = (input || '').trim();
  if (!trimmed.startsWith('/') || trimmed.length < 2) {
    return { isCommand: false, name: '', arg: '' };
  }
  const rest = trimmed.slice(1);
  const space = rest.search(/\s/);
  if (space === -1) {
    return { isCommand: true, name: rest.toLowerCase(), arg: '' };
  }
  return {
    isCommand: true,
    name: rest.slice(0, space).toLowerCase(),
    arg: rest.slice(space + 1).trim(),
  };
}

/**
 * Suggestions for a partially-typed command word: the primary command names
 * whose name begins with what has been typed so far, then the workspace skill
 * names that do (specs/skill-slash-commands.yaml). Empty unless the input is
 * a bare-or-partial `/word` with no argument yet -- once a space is typed the
 * command word is settled, so the hint reverts. Only primary names are
 * returned (aliases still work, they just aren't advertised), keeping the
 * suggestion list short. Command prefixes match case-insensitively, skill
 * prefixes case-sensitively (as each dispatches), and a skill sharing a
 * built-in name or alias is left out since the built-in would run instead.
 * Pure: used by tui-render.mjs to draw the hint area.
 * @param {string} input - The current input-box contents
 * @param {string[]} [skills] - Workspace skill names
 * @param {{ continuable?: boolean }} [options]
 * @returns {string[]} Matching names, without the leading slash
 */
export function matchCommands(input, skills = [], options = {}) {
  const text = input || '';
  if (!text.startsWith('/') || /\s/.test(text)) {
    return [];
  }
  const typed = text.slice(1);
  const prefix = typed.toLowerCase();
  const out = [];
  for (const def of COMMANDS) {
    if (def.names[0] === 'continue' && !options.continuable) {
      continue;
    }
    if (def.names[0].startsWith(prefix)) {
      out.push(def.names[0]);
    }
  }
  for (const name of skills) {
    if (name.startsWith(typed) && !BY_NAME.has(name.toLowerCase())) {
      out.push(name);
    }
  }
  return out;
}

/**
 * Complete a partially-typed command on Tab. Returns the input rewritten to the
 * best completion: to the sole matching command (with a trailing space, ready
 * for an argument) when exactly one matches, otherwise to the longest prefix
 * the matches share -- which may equal the input (nothing more to complete;
 * the hint row keeps listing the candidates). Non-command input is returned
 * unchanged. Pure, like matchCommands.
 * @param {string} input - The current input-box contents
 * @param {string[]} [skills] - Workspace skill names
 * @param {{ continuable?: boolean }} [options]
 * @returns {string} The completed input
 */
export function completeCommand(input, skills = [], options = {}) {
  const matches = matchCommands(input, skills, options);
  if (matches.length === 0) {
    return input;
  }
  if (matches.length === 1) {
    return `/${matches[0]} `;
  }
  return `/${commonPrefix(matches)}`;
}

/** The longest string that every name begins with. */
function commonPrefix(names) {
  let prefix = names[0];
  for (const name of names) {
    while (!name.startsWith(prefix)) {
      prefix = prefix.slice(0, -1);
    }
  }
  return prefix;
}

/**
 * Dispatch a slash command. Returns handled=false for a non-command or an
 * unknown `/word` (the shell then submits it to the model as an ordinary
 * prompt -- unknown commands are never swallowed). A handled command echoes
 * its own line into scrollback, mutates state/session, and returns an effect.
 * @param {string} input - Raw input-box contents at submit time
 * @param {import('./tui-state.mjs').TuiState} state - Mutated
 * @param {TuiSession} session - Mutated for config commands
 * @returns {CommandOutcome}
 */
export function dispatchCommand(input, state, session) {
  const parsed = parseCommand(input);
  if (!parsed.isCommand) {
    return { handled: false, effect: 'none' };
  }
  const def = BY_NAME.get(parsed.name);
  if (!def) {
    return { handled: false, effect: 'none' };
  }
  echoPrompt(state, input.trim());
  const result = def.run(state, parsed.arg, session) || {};
  const outcome = {
    handled: true,
    effect: result.effect || 'none',
    prompt: result.prompt,
    number: result.number,
    copy: result.copy,
  };
  if (result.filter !== undefined) {
    outcome.filter = result.filter;
  }
  if (result.text !== undefined) {
    outcome.text = result.text;
  }
  if (result.query !== undefined) {
    outcome.query = result.query;
  }
  return outcome;
}

function cmdHelp(state) {
  pushLine(state, 'commands:');
  for (const def of COMMANDS) {
    const names = def.names.map((name) => `/${name}`).join(', ');
    pushLine(state, `  ${names} — ${def.summary}`);
  }
  const skills = (state.skills || []).filter(
    (name) => !BY_NAME.has(name.toLowerCase()),
  );
  if (skills.length > 0) {
    pushLine(state, 'skills:');
    pushLine(state, `  ${skills.map((name) => `/${name}`).join('  ')}`);
  }
  return { effect: 'none' };
}

function cmdCompact(state) {
  if (state.running) {
    return rejectWhileBusy(state, '/compact');
  }
  return { effect: 'compact' };
}

function cmdContinue(state, arg) {
  if (state.running) {
    return rejectWhileBusy(state, '/continue');
  }
  if (arg) {
    note(
      state,
      'usage: /continue (no arguments) · use /resume to load an earlier conversation, or type a prompt to steer the model',
    );
    return { effect: 'none' };
  }
  if (!state.continuable) {
    note(
      state,
      '/continue is only available after a turn stops at the turn limit',
    );
    return { effect: 'none' };
  }
  return { effect: 'continue' };
}

function cmdClear(state, _arg, session) {
  if (state.running) {
    return rejectWhileBusy(state, '/clear');
  }
  session.messages = [];
  state.continuable = false;
  resetContextTokens(state);
  note(state, 'conversation cleared; the next prompt starts fresh');
  return { effect: 'clear' };
}

function cmdRetry(state, _arg, session) {
  if (state.running) {
    return rejectWhileBusy(state, '/retry');
  }
  if (!session.lastPrompt) {
    note(state, 'nothing to retry yet');
    return { effect: 'none' };
  }
  return { effect: 'start-run', prompt: session.lastPrompt };
}

// specs/tui-resume.yaml: the shell lists, loads, and checks the number
// against its last listing.
function cmdResume(state, arg) {
  if (state.running) {
    return rejectWhileBusy(state, '/resume');
  }
  if (!arg) {
    return { effect: 'resume-list' };
  }
  if (!/^\d+$/.test(arg)) {
    note(
      state,
      'usage: /resume (list) · /resume <n> (switch to the nth listed)',
    );
    return { effect: 'none' };
  }
  return { effect: 'resume', number: Number(arg) };
}

function cmdUndo(state) {
  if (state.running) {
    return rejectWhileBusy(state, '/undo');
  }
  return { effect: 'undo' };
}

function cmdStop(state) {
  if (!state.running) {
    note(state, 'nothing is running');
    return { effect: 'none' };
  }
  note(state, 'stopping the current run…');
  return { effect: 'cancel-run' };
}

function cmdModel(state, arg, session) {
  if (!arg) {
    if (session.model) {
      note(state, `model: ${session.model}`);
    } else {
      note(
        state,
        "model: auto -- each run uses the provider's loaded/default model (/model <id> to pin one)",
      );
    }
    if (state.running) {
      return { effect: 'none' };
    }
    return { effect: 'model-list', filter: '' };
  }
  if (state.running) {
    return rejectWhileBusy(state, '/model');
  }
  const listMatch = /^list(?:\s+(.*))?$/i.exec(arg);
  if (listMatch) {
    return { effect: 'model-list', filter: (listMatch[1] || '').trim() };
  }
  if (/^\d+$/.test(arg)) {
    return { effect: 'model-pick', number: Number(arg) };
  }
  session.model = arg;
  state.model = arg;
  note(state, `model set to ${arg}`);
  return { effect: 'none' };
}

function cmdProvider(state, _arg, session) {
  note(state, `provider: ${session.provider}`);
  return { effect: 'none' };
}

function cmdContext(state, _arg, session) {
  // A --context-window/session setting, else what the last run resolved.
  const known = session.contextWindow || state.contextWindow;
  const window = known ? String(known) : 'auto-detected';
  const tokens = `${state.lastPromptTokens} in / ${state.lastCompletionTokens} out`;
  note(
    state,
    `context window: ${window} · last call: ${tokens}${windowShare(state.lastPromptTokens, known)}`,
  );
  return { effect: 'none' };
}

/** " · N% of window" for a known window, or '' when it's auto-detected. */
function windowShare(tokens, contextWindow) {
  if (!contextWindow) {
    return '';
  }
  return ` · ${Math.round((tokens / contextWindow) * 100)}% of window`;
}

function cmdCost(state) {
  note(state, `cost: $${state.cost.toFixed(4)}`);
  return { effect: 'none' };
}

function cmdDiff() {
  return { effect: 'diff' };
}

function cmdHistory(state, _arg, session) {
  const messages = (session.messages || []).filter(
    (message) => message.role !== 'system',
  );
  if (messages.length === 0) {
    note(state, 'no conversation yet');
    return { effect: 'none' };
  }
  for (const message of messages) {
    pushLine(state, formatHistoryEntry(message));
  }
  return { effect: 'none' };
}

function cmdTest(state, arg, session) {
  if (!arg) {
    note(state, `verify command: ${session.testCommand || '(none)'}`);
    return { effect: 'none' };
  }
  if (state.running) {
    return rejectWhileBusy(state, '/test');
  }
  session.testCommand = arg;
  note(state, `verify command set to ${arg}`);
  return { effect: 'none' };
}

// specs/tui-always-allow.yaml for list and clear.
function cmdApprove(state, arg, session) {
  const allowed = session.allowedCommands || new Set();
  if (arg === 'list') {
    listAllowed(state, allowed);
  } else if (arg === 'clear') {
    const count = allowed.size;
    allowed.clear();
    note(state, `always-allowed commands cleared (${count})`);
  } else if (arg) {
    note(state, 'usage: /approve (toggle) · /approve list · /approve clear');
  } else {
    session.approveCommands = !session.approveCommands;
    note(state, `command approval ${onOff(session.approveCommands)}`);
  }
  return { effect: 'none' };
}

function listAllowed(state, allowed) {
  if (allowed.size === 0) {
    note(state, 'no commands are always allowed (answer a at an approval)');
    return;
  }
  pushLine(state, 'always allowed this session:');
  for (const command of allowed) {
    pushLine(state, `  ${command.replace(/\s+/g, ' ')}`);
  }
}

// Mouse capture trades terminal text selection for direct wheel reports
// (specs/tui.yaml); the notice says which one you now have.
function cmdMouse(state, _arg, session) {
  session.mouse = !session.mouse;
  if (session.mouse) {
    note(
      state,
      "mouse capture on: wheel scrolls via mouse reports; select text with your terminal's bypass (Option-drag in iTerm2, Shift-drag in most others)",
    );
  } else {
    note(
      state,
      'mouse capture off: drag to select and copy text; the wheel scrolls via arrow keys',
    );
  }
  return { effect: 'mouse' };
}

function cmdReasoning(state, _arg, session) {
  if (!session.reasoningSupported) {
    note(state, `reasoning is not supported by provider ${session.provider}`);
    return { effect: 'none' };
  }
  session.reasoning = !session.reasoning;
  note(state, `reasoning ${onOff(session.reasoning)}`);
  return { effect: 'none' };
}

// specs/tui-notify.yaml
function cmdNotify(state, _arg, session) {
  session.notify = !session.notify;
  if (session.notify) {
    note(
      state,
      'notifications on: a long turn rings the bell when it ends or asks for approval while you look elsewhere',
    );
  } else {
    note(state, 'notifications off');
  }
  return { effect: 'none' };
}

// specs/tui-plan-mode.yaml: the shell toggles it, as Shift+Tab does.
function cmdPlan() {
  return { effect: 'plan' };
}

// specs/tui-external-editor.yaml: the shell suspends and opens the editor.
function cmdEdit(state, arg) {
  if (state.running) {
    return rejectWhileBusy(state, '/edit');
  }
  return { effect: 'edit', text: arg };
}

// specs/tui-scroll-search.yaml: the shell opens scrollback search.
function cmdFind(_state, arg) {
  return { effect: 'find', query: arg };
}

// specs/tui-copy.yaml: the shell sends the text to the clipboard.
function cmdCopy(state, arg, session) {
  const choice = copyChoice(session.messages || [], arg);
  if ('error' in choice) {
    note(state, choice.error);
    return { effect: 'none' };
  }
  return { effect: 'copy', copy: choice };
}

function cmdDoctor() {
  return { effect: 'doctor' };
}

function cmdQuit() {
  return { effect: 'quit' };
}

/** Reject a config command that can't run while a turn is active. */
function rejectWhileBusy(state, what) {
  note(state, `${what} is unavailable while a run is active`);
  return { effect: 'none' };
}

function note(state, text) {
  pushLine(state, formatNotice(text));
}

function onOff(value) {
  if (value) {
    return 'on';
  }
  return 'off';
}

/** One compact scrollback line for a conversation message. */
function formatHistoryEntry(message) {
  const role = message.role || '?';
  const text = historyText(message);
  const clipped = text.length > 100 ? `${text.slice(0, 100)}…` : text;
  return `${role}: ${clipped}`;
}

function historyText(message) {
  if (typeof message.content === 'string' && message.content.trim()) {
    return collapse(message.content);
  }
  if (Array.isArray(message.content)) {
    const joined = message.content
      .map((part) => partText(part))
      .join(' ')
      .trim();
    if (joined) {
      return collapse(joined);
    }
  }
  if (message.tool_calls?.length) {
    const n = message.tool_calls.length;
    return `(${n} tool call${n === 1 ? '' : 's'})`;
  }
  return '(empty)';
}

function partText(part) {
  if (typeof part === 'string') {
    return part;
  }
  return part?.text || '';
}

function collapse(text) {
  return text.replace(/\s+/g, ' ').trim();
}
