/**
 * The interactive TUI runtime (see specs/tui.yaml) — the imperative shell
 * around the pure state (tui-state.mjs) and rendering (tui-render.mjs).
 *
 * Responsibilities: enter/leave the alternate screen, read raw keypresses,
 * drive one harness run() per turn (queuing follow-ups, never running two at
 * once), dispatch slash commands (src/tui-commands.mjs), surface
 * command-approval prompts, and always restore the terminal -- including
 * before incident.mjs's crash-stack write, so a trace isn't lost into the alt
 * buffer.
 */

import { runDoctorChecks } from './doctor.mjs';
import { formatDoctorReport, formatNotice } from './format.mjs';
import { resolveRunsDir, run } from './harness.mjs';
import { completeMention, listMentionPaths, mentionNote } from './mentions.mjs';
import { openPromptHistory, recordPrompt } from './prompt-history.mjs';
import { createProvider, resolveProviderName } from './provider.mjs';
import { runShell } from './shell.mjs';
import { discoverSkills } from './skills.mjs';
import {
  completeCommand,
  dispatchCommand,
  echoPrompt,
} from './tui-commands.mjs';
import {
  blockCount,
  copySequence,
  defaultClipboardCommand,
  pipeToCommand,
} from './tui-copy.mjs';
import { resolveEditor, runExternalEditor } from './tui-editor.mjs';
import {
  cancelHistorySearch,
  searchBackspace,
  searchOlder,
  searchType,
  startHistorySearch,
  takeSearchMatch,
} from './tui-history-search.mjs';
import {
  ALT_SCROLL_OFF,
  ALT_SCROLL_ON,
  attachTuiInput,
  FOCUS_OFF,
  FOCUS_ON,
  KEYS_OFF,
  KEYS_ON,
  MOUSE_OFF,
  MOUSE_ON,
  maxPasteChars,
  PASTE_OFF,
  PASTE_ON,
} from './tui-input.mjs';
import {
  DEFAULT_MODEL_LIST_MAX,
  DEFAULT_MODEL_LIST_TIMEOUT_MS,
  fetchAvailableModels,
  formatModelChoice,
} from './tui-models.mjs';
import { DEFAULT_NOTIFY_AFTER_MS, notifySequence } from './tui-notify.mjs';
import {
  collapsePaste,
  createPasteRegistry,
  expandPastes,
  pastesIn,
  placeholderBefore,
} from './tui-paste.mjs';
import { planNote, planOffNote } from './tui-plan.mjs';
import { renderFrame, scrollOutput } from './tui-render.mjs';
import { createTuiReporter } from './tui-reporter.mjs';
import {
  conversationLines,
  conversationListLine,
  listConversations,
  loadConversation,
  localTime,
} from './tui-resume.mjs';
import {
  acceptScrollSearch,
  cancelScrollSearch,
  refreshScrollSearch,
  scrollSearchBackspace,
  scrollSearchStep,
  scrollSearchType,
  startScrollSearch,
} from './tui-scroll-search.mjs';
import { parseShellLine, shellNote, shellResultLines } from './tui-shell.mjs';
import {
  backspace,
  clearApproval,
  createTuiState,
  cursorEnd,
  cursorHome,
  deleteToLineStart,
  deleteWordBack,
  dequeue,
  enqueue,
  historyNext,
  historyPrev,
  insertChar,
  insertText,
  moveCursor,
  moveWordLeft,
  moveWordRight,
  pushLine,
  pushLineWithDetails,
  resetHistoryNav,
  setApproval,
  setInput,
  setPhase,
  setQuitPending,
  setRunning,
  takeInput,
  toggleExpanded,
} from './tui-state.mjs';
import { textDetailLines } from './tui-tool-output.mjs';
import {
  formatTurnChanges,
  snapshotTurn,
  turnChanges,
} from './turn-changes.mjs';
import { applyUndo, planUndo, undoNote, undoPlanLines } from './turn-undo.mjs';

// How long a first Ctrl-C waits for a confirming second press before standing
// down. Overridable per session via options.quitConfirmMs.
const QUIT_CONFIRM_MS = 3000;
// How long quitting mid-run waits for the aborted run to unwind before giving
// up on it. Overridable per session via options.quitStopTimeoutMs.
const QUIT_STOP_TIMEOUT_MS = 3000;

/**
 * TUI options: everything run() takes, plus TUI-only settings consumed here and
 * never forwarded to run(). stdin/stdout default to the process streams and are
 * injected only by the in-process driver test (test/tui-driver.test.mjs).
 * @typedef {import('./harness.mjs').RunOptions & {
 *   quitConfirmMs?: number,
 *   quitStopTimeoutMs?: number,
 *   maxSuggestionRows?: number,
 *   wheelScrollLines?: number,
 *   arrowScrollLines?: number,
 *   mouse?: boolean,
 *   mouseEscapeTimeoutMs?: number,
 *   escapeKeyTimeoutMs?: number,
 *   maxMouseSequenceLength?: number,
 *   maxInputRows?: number,
 *   maxPasteChars?: number,
 *   promptHistoryMax?: number,
 *   promptHistoryMaxChars?: number,
 *   mentionMaxFiles?: number,
 *   mentionMaxSuggestions?: number,
 *   mentionListTimeoutMs?: number,
 *   shellCommandTimeoutMs?: number,
 *   shellCommandMaxOutput?: number,
 *   shellContextMaxChars?: number,
 *   turnSummaryMaxFiles?: number,
 *   turnSummaryTimeoutMs?: number,
 *   toolOutputMaxLines?: number,
 *   notifyAfterMs?: number,
 *   resumeMaxMessages?: number,
 *   resumeMaxRecords?: number,
 *   resumeMaxListed?: number,
 *   modelListMax?: number,
 *   modelListTimeoutMs?: number,
 *   pasteCollapseLines?: number,
 *   pasteCollapseChars?: number,
 *   clipboardCommand?: string,
 *   clipboardTimeoutMs?: number,
 *   editor?: string,
 *   priorStoppedReason?: string|null,
 *   stdin?: NodeJS.ReadableStream,
 *   stdout?: NodeJS.WritableStream,
 * }} TuiOptions
 */

/**
 * Run the interactive TUI. Resolves when the user quits, once a run that was
 * active has unwound -- runStopped false if it didn't within quitStopTimeoutMs.
 * @param {string} firstPrompt - Initial prompt (may be empty)
 * @param {TuiOptions} options - The same options run() takes, plus approveCommands and quitConfirmMs
 * @returns {Promise<{ runStopped: boolean }>}
 */
export function runTui(firstPrompt, options) {
  // Cast back to the tty stream types: production passes process.stdin/stdout,
  // and the driver test injects streams that duck-type a TTY.
  const stdin = /** @type {import('node:tty').ReadStream} */ (
    options.stdin || process.stdin
  );
  const stdout = /** @type {import('node:tty').WriteStream} */ (
    options.stdout || process.stdout
  );
  const state = createTuiState({
    model: options.model,
    continuable:
      Boolean(options.priorMessages?.length) &&
      options.priorStoppedReason === 'tool-limit',
    maxSuggestionRows: options.maxSuggestionRows,
    maxMentionSuggestions: options.mentionMaxSuggestions,
    maxInputRows: options.maxInputRows,
  });

  let lastMessages = options.priorMessages || null;
  // Multi-segment turn tracking (specs/tui-continue.yaml): the original
  // prompt's pre-turn git snapshot and accumulated filesChanged across
  // /continue segments so verification, review, and /undo cover the whole turn.
  let turnSnapshot = null;
  let turnFilesChanged = [];
  if (Array.isArray(options.priorFilesChanged)) {
    turnFilesChanged = [...options.priorFilesChanged];
  }
  let busy = false;
  let ticker = null;
  let renderScheduled = false;
  let renderTimer = null;
  let detachInput = () => {};
  let approvalResolve = null;
  let cleaned = false;
  /** @type {(result: { runStopped: boolean }) => void} */
  let resolveSession;
  /** @type {Promise<{ runStopped: boolean }>} */
  const sessionDone = new Promise((resolve) => {
    resolveSession = resolve;
  });
  let currentAbort = null;
  // Finished `!` commands waiting to go to the model with the next prompt
  // (specs/tui-shell-commands.yaml).
  /** @type {import('./tui-shell.mjs').HeldCommand[]} */
  let heldCommands = [];
  // Notes for the model that the next prompt carries, like an undo
  // (specs/tui-undo.yaml).
  /** @type {string[]} */
  let heldNotes = [];
  // What /undo would put back: the last turn's snapshot and changed files,
  // or why there is nothing (specs/tui-undo.yaml).
  let undoable = { turn: null, reason: 'no turn has changed any files yet' };
  // Whether the model was last told plan mode is on, so leaving it tells
  // the model it can write again (specs/tui-plan-mode.yaml).
  let toldPlanMode = false;
  // The last /resume listing, which /resume <n> picks from
  // (specs/tui-resume.yaml).
  /** @type {import('./tui-resume.mjs').Conversation[]} */
  let resumeChoices = [];
  // The last /model listing, which /model <n> picks from
  // (specs/tui-model-picker.yaml).
  /** @type {import('./tui-models.mjs').NormalizedModel[]} */
  let modelChoices = [];
  // Big pastes behind their input placeholders, for the session
  // (specs/tui-paste-collapse.yaml).
  const pastes = createPasteRegistry();
  // Settles when the active run has unwound; null while idle.
  let runDone = null;
  let quitTimer = null;
  const quitConfirmMs = options.quitConfirmMs || QUIT_CONFIRM_MS;
  // Long-turn notifications (specs/tui-notify.yaml): when the job holding
  // the run slot started, and the window focus once the terminal reports it.
  const notifyAfterMs = options.notifyAfterMs || DEFAULT_NOTIFY_AFTER_MS;
  let jobStartedAt = 0;
  let focusReported = false;
  let focused = false;

  // Submitted lines, per workspace (specs/tui-prompt-history.yaml). Loaded
  // before the first prompt can be submitted; a bad file is one notice.
  const promptHistory = openPromptHistory({
    cwd: options.cwd || '.',
    maxEntries: options.promptHistoryMax,
    maxChars: options.promptHistoryMaxChars,
    noSave: options.noSave,
  });
  let historyWarned = false;
  state.history = promptHistory.store.entries.map((entry) => entry.text);
  if (promptHistory.error) {
    historyWarned = true;
    pushLine(state, formatNotice(promptHistory.error));
  }

  // Live per-session config the slash commands read and mutate (see
  // specs/tui-slash-commands.yaml). buildRunOptions() reads the mutable fields
  // so /model, /test, /approve, and /reasoning take effect on the next turn.
  const session = {
    provider: resolveProviderName(options.provider),
    // Only a chosen model (--model or /model). Unset, each run resolves the
    // provider's loaded/default model; the header's placeholder is display
    // only and must never be sent as a model id (specs/tui.yaml).
    model: options.model,
    testCommand: options.testCommand,
    approveCommands: Boolean(options.approveCommands),
    // Commands answered `a` at an approval (specs/tui-always-allow.yaml).
    allowedCommands: new Set(),
    mouse: Boolean(options.mouse),
    notify: options.notifyAfterMs !== 0,
    reasoning: Boolean(options.reasoning),
    reasoningSupported: resolveProviderName(options.provider) === 'openrouter',
    contextWindow: options.contextWindow,
    messages: options.priorMessages || [],
    lastPrompt: null,
  };

  function draw() {
    if (cleaned) {
      return;
    }
    const rows = stdout.rows || 24;
    const cols = stdout.columns || 80;
    stdout.write(renderFrameSafe(state, rows, cols));
  }

  function requestRender() {
    if (cleaned || renderScheduled) {
      return;
    }
    renderScheduled = true;
    renderTimer = setTimeout(() => {
      renderScheduled = false;
      draw();
    }, 16);
  }

  const reporter = createTuiReporter(state, requestRender, {
    toolOutputMaxLines: options.toolOutputMaxLines,
  });

  // Skill names for /help and the slash autocomplete
  // (specs/tui-slash-commands.yaml). Re-read after every run so a skill added
  // mid-session appears after the next turn; a failed read keeps the old list.
  // Workspace paths for @ mentions (specs/tui-file-mentions.yaml); never
  // rejects, so a failed listing just means no suggestions.
  function refreshMentions() {
    listMentionPaths(options.cwd || '.', {
      maxFiles: options.mentionMaxFiles,
      timeoutMs: options.mentionListTimeoutMs,
    }).then((mentions) => {
      state.mentions = mentions;
      requestRender();
    });
  }

  function refreshSkills() {
    discoverSkills(options.cwd || '.')
      .then((skills) => {
        state.skills = skills.map((skill) => skill.name);
        requestRender();
      })
      .catch(() => {});
  }

  // A run_command approval; a command answered `a` earlier runs without
  // asking (specs/tui-always-allow.yaml).
  function confirm(call) {
    const command = callCommand(call);
    if (session.allowedCommands.has(command)) {
      pushLine(state, '\x1b[2m↳ allowed (always this session)\x1b[0m');
      requestRender();
      return Promise.resolve({ approved: true });
    }
    return ask(command, 'command');
  }

  // A plan turn's approval: every command asks (specs/tui-plan-mode.yaml).
  function confirmEvery(call) {
    return ask(callCommand(call), 'command');
  }

  function callCommand(call) {
    return (call.args?.command || JSON.stringify(call.args)).trim();
  }

  // A y/n question in the approval prompt; resolves { approved }.
  function ask(text, kind) {
    if (kind === 'command') {
      notifyIfAway('waiting for approval', text);
    }
    return new Promise((resolve) => {
      approvalResolve = resolve;
      setApproval(state, text, kind);
      requestRender();
    });
  }

  function buildRunOptions(planTurn, extra = {}) {
    let confirmCall = confirm;
    if (planTurn) {
      confirmCall = confirmEvery;
    }
    return {
      ...options,
      model: session.model,
      testCommand: session.testCommand,
      reasoning: session.reasoning,
      reporter,
      confirm: confirmCall,
      approveCommands: session.approveCommands,
      readOnly: planTurn,
      priorMessages: lastMessages,
      priorFilesChanged: extra.priorFilesChanged || [],
      continueTurn: Boolean(extra.continueTurn),
      quiet: false,
      signal: currentAbort.signal,
    };
  }

  // Ring the bell and post a notification (specs/tui-notify.yaml) when the
  // job has run long enough and the terminal hasn't said it has focus.
  function notifyIfAway(event, subject) {
    if (!session.notify || cleaned || (focusReported && focused)) {
      return;
    }
    if (Date.now() - jobStartedAt < notifyAfterMs) {
      return;
    }
    stdout.write(notifySequence(event, subject));
  }

  function onFocus(isFocused) {
    focusReported = true;
    focused = isFocused;
  }

  // One job holds the run slot at a time -- a model turn or a `!` command
  // (specs/tui-shell-commands.yaml) -- sharing the busy flag, the abort that
  // /stop, Ctrl-C, and quit use, and the single-slot queue. work returns
  // true when it failed; with a subject, the job's end notifies.
  async function runJob(work, subject = '') {
    busy = true;
    jobStartedAt = Date.now();
    currentAbort = new AbortController();
    const signal = currentAbort.signal;
    /** @type {(value?: unknown) => void} */
    let settle = () => {};
    runDone = new Promise((resolve) => {
      settle = resolve;
    });
    setRunning(state, true);
    ticker = setInterval(requestRender, 1000);
    let failed = false;
    try {
      failed = Boolean(await work(signal));
    } finally {
      clearInterval(ticker);
      ticker = null;
      busy = false;
      currentAbort = null;
      runDone = null;
      settle();
      setRunning(state, false);
      // Quit mid-run: the job was aborted, and a queued follow-up is dropped.
      if (!cleaned) {
        if (subject) {
          notifyIfAway(jobEvent(signal, failed), subject);
        }
        refreshSkills();
        refreshMentions();
        requestRender();
        const queued = dequeue(state);
        if (queued) {
          startLine(queued);
        }
      }
    }
  }

  // A queued or first line: a `!` command or a prompt for the model.
  function startLine(text) {
    const shell = parseShellLine(text);
    if (shell?.command) {
      startShell(text, shell);
      return;
    }
    startRun(text);
  }

  // The prompt as run() receives it: collapsed pastes put back, the mention
  // note, then any held notes and `!` commands, which this prompt takes (not
  // /compact, which isn't a prompt), and the plan-mode note last.
  function promptToSend(prompt, planTurn) {
    const full = expandPastes(prompt, pastes);
    let sent = full + mentionNote(full, state.mentions);
    if (prompt !== '/compact') {
      sent += heldNotes.join('');
      sent += shellNote(heldCommands, options.shellContextMaxChars);
      heldNotes = [];
      heldCommands = [];
      toldPlanMode = planTurn;
    }
    if (planTurn) {
      sent += planNote();
    }
    return sent;
  }

  // Shift+Tab and /plan (specs/tui-plan-mode.yaml). Leaving after a plan
  // turn holds a note that the model may write again; coming back before
  // the next prompt drops it.
  function togglePlan() {
    state.planMode = !state.planMode;
    heldNotes = heldNotes.filter((note) => note !== planOffNote());
    if (!state.planMode && toldPlanMode) {
      heldNotes.push(planOffNote());
    }
    let message = 'plan mode off: prompts can change files again';
    if (state.planMode) {
      message =
        'plan mode on: the model reads and plans; file changes are refused and every command asks · shift+tab to leave';
    }
    if (busy) {
      message += ' (from the next prompt)';
    }
    pushLine(state, formatNotice(message));
    requestRender();
  }

  function startRun(prompt) {
    return runJob(async () => {
      echoTyped(prompt);
      // Remember the task prompt for /retry (but not the /compact
      // meta-command, which isn't a task to re-run).
      const isTask = prompt !== '/compact';
      const wasContinuable = state.continuable;
      if (isTask) {
        session.lastPrompt = prompt;
        state.continuable = false;
      }
      requestRender();
      // A turn keeps the mode it started in (specs/tui-plan-mode.yaml).
      const planTurn = isTask && state.planMode;
      let segmentSnapshot = null;
      if (isTask) {
        segmentSnapshot = await snapshotTurn(
          options.cwd || '.',
          summaryOptions(),
        );
        turnSnapshot = segmentSnapshot;
        turnFilesChanged = [];
      }
      let stoppedReason = null;
      let failed = false;
      try {
        // The model is told which known paths the prompt @mentions and what
        // `!` commands ran; the echo, history, queue, and /retry keep the
        // text as typed.
        const result = await run(
          promptToSend(prompt, planTurn),
          buildRunOptions(planTurn),
        );
        lastMessages = result.messages;
        session.messages = result.messages || [];
        stoppedReason = result.stoppedReason || null;
        if (isTask) {
          turnFilesChanged = result.filesChanged || [];
          state.continuable = stoppedReason === 'tool-limit';
        } else {
          state.continuable = wasContinuable;
        }
        // Show the model the run actually used; leave session.model unset so
        // the next run resolves again (a model swapped in LM Studio is
        // picked up).
        if (result.metadata?.model) {
          state.model = result.metadata.model;
        }
      } catch (err) {
        failed = true;
        if (!isTask) {
          state.continuable = wasContinuable;
        }
        pushLine(state, formatNotice(`run failed: ${err.message}`));
      }
      if (isTask) {
        await showTurnChanges(
          segmentSnapshot,
          turnFilesChanged,
          turnSnapshot,
          turnFilesChanged,
          planTurn,
        );
        if (stoppedReason === 'tool-limit' && !cleaned) {
          pushLine(state, '\x1b[2m↳ /continue to keep going\x1b[0m');
          requestRender();
        }
      }
      return failed;
    }, prompt);
  }

  // /continue (specs/tui-continue.yaml): resume a turn that stopped on
  // tool-limit with no new user message, preserving lastPrompt, heldNotes,
  // heldCommands, accumulated priorFilesChanged, and full-turn /undo.
  function startContinue() {
    return runJob(async () => {
      state.continuable = false;
      requestRender();
      const planTurn = state.planMode;
      const segmentSnapshot = await snapshotTurn(
        options.cwd || '.',
        summaryOptions(),
      );
      if (!turnSnapshot) {
        turnSnapshot = segmentSnapshot;
      }
      const priorSet = new Set(turnFilesChanged);
      const priorNonSystem = countNonSystem(lastMessages);
      let segmentFiles = [];
      let stoppedReason = null;
      let failed = false;
      try {
        const result = await run(
          '/continue',
          buildRunOptions(planTurn, {
            continueTurn: true,
            priorFilesChanged: turnFilesChanged,
          }),
        );
        lastMessages = result.messages;
        session.messages = result.messages || [];
        turnFilesChanged = result.filesChanged || [];
        segmentFiles = segmentChangedFiles(
          turnFilesChanged,
          priorSet,
          result.messages,
          priorNonSystem,
        );
        stoppedReason = result.stoppedReason || null;
        state.continuable = stoppedReason === 'tool-limit';
        if (result.metadata?.model) {
          state.model = result.metadata.model;
        }
      } catch (err) {
        failed = true;
        pushLine(state, formatNotice(`run failed: ${err.message}`));
      }
      await showTurnChanges(
        segmentSnapshot,
        segmentFiles,
        turnSnapshot,
        turnFilesChanged,
        planTurn,
      );
      if (stoppedReason === 'tool-limit' && !cleaned) {
        pushLine(state, '\x1b[2m↳ /continue to keep going\x1b[0m');
        requestRender();
      }
      return failed;
    }, '/continue');
  }

  function summaryOptions() {
    return { timeoutMs: options.turnSummaryTimeoutMs };
  }

  // The files the turn changed (specs/tui-turn-changes.yaml), also after a
  // failed or stopped turn; skipped once the TUI has quit. Each /continue
  // segment prints its own changed line against segmentSnapshot, while /undo
  // targets the full multi-segment turn from fullSnapshot (specs/tui-continue.yaml).
  async function showTurnChanges(
    segmentSnapshot,
    segmentFiles,
    fullSnapshot,
    fullFiles,
    planTurn,
  ) {
    if (cleaned) {
      return;
    }
    const before = undoable;
    undoable = { turn: null, reason: 'the last turn changed no files' };
    try {
      const cwd = options.cwd || '.';
      const segmentChanges = await turnChanges(
        cwd,
        segmentSnapshot,
        segmentFiles,
        summaryOptions(),
      );
      let fullChanges = segmentChanges;
      if (fullSnapshot !== segmentSnapshot || fullFiles !== segmentFiles) {
        fullChanges = await turnChanges(
          cwd,
          fullSnapshot,
          fullFiles,
          summaryOptions(),
        );
      }
      rememberUndoable(fullSnapshot, fullChanges);
      if (planTurn && fullChanges.length === 0) {
        undoable = before;
      }
      const line = formatTurnChanges(
        segmentChanges,
        options.turnSummaryMaxFiles,
      );
      if (line && !cleaned) {
        pushLine(state, line);
        requestRender();
      }
    } catch (err) {
      pushLine(state, formatNotice(`changed files unknown: ${err.message}`));
    }
  }

  function rememberUndoable(snapshot, changes) {
    if (changes.length === 0) {
      return;
    }
    if (!snapshot) {
      undoable = {
        turn: null,
        reason:
          'the last turn had no git snapshot (it needs a git repository with a commit)',
      };
      return;
    }
    undoable = { turn: { snapshot, changes }, reason: '' };
  }

  // /undo (specs/tui-undo.yaml): list what would be put back, ask, then do
  // it. Holds the run slot so a prompt sent meanwhile waits.
  function startUndo() {
    const turn = undoable.turn;
    if (!turn) {
      pushLine(state, formatNotice(`nothing to undo: ${undoable.reason}`));
      return;
    }
    runJob(async (signal) => {
      setPhase(state, 'undo');
      try {
        await undoTurn(turn, signal);
      } catch (err) {
        pushLine(state, formatNotice(`undo failed: ${err.message}`));
      }
      setPhase(state, '');
    });
  }

  async function undoTurn(turn, signal) {
    const cwd = options.cwd || '.';
    const plan = await planUndo(
      cwd,
      turn.snapshot,
      turn.changes,
      summaryOptions(),
    );
    if (!plan) {
      pushLine(
        state,
        formatNotice('undo failed: git could not read the snapshot'),
      );
      return;
    }
    pushLine(state, 'undo the last turn:');
    for (const line of undoPlanLines(plan)) {
      pushLine(state, line);
    }
    if (plan.restore.length + plan.remove.length === 0) {
      pushLine(state, formatNotice('nothing here can be undone'));
      return;
    }
    const { approved } = await ask('', 'undo');
    if (!approved || signal.aborted || cleaned) {
      pushLine(state, formatNotice('undo cancelled; the files are unchanged'));
      return;
    }
    const done = await applyUndo(cwd, turn.snapshot, plan, summaryOptions());
    state.continuable = false;
    turnFilesChanged = [];
    turnSnapshot = null;
    undoable = { turn: null, reason: 'the last turn was already undone' };
    reportUndo(done);
  }

  function reportUndo(done) {
    const count = done.restored.length + done.removed.length;
    pushLine(state, formatNotice(`undid ${count} file${plural(count)}`));
    if (done.failed.length > 0) {
      pushLine(
        state,
        formatNotice(`could not undo: ${done.failed.join(', ')}`),
      );
    }
    const note = undoNote(done);
    if (note) {
      heldNotes.push(note);
      pushLine(
        state,
        '\x1b[2m↳ the model is told with your next prompt\x1b[0m',
      );
    }
  }

  // The user's own command: shown, held for the next prompt unless it is
  // `!!` or was stopped, and stopped by the same abort as a turn (its process
  // group is killed).
  function startShell(text, shell) {
    const command = expandPastes(shell.command, pastes);
    const shared = shell.shared;
    return runJob(async (signal) => {
      echoTyped(text);
      setPhase(state, 'shell');
      requestRender();
      let failed = false;
      try {
        const result = await runShell(command, options.cwd || '.', {
          timeout: options.shellCommandTimeoutMs,
          maxOutput: options.shellCommandMaxOutput,
          signal,
        });
        for (const line of shellResultLines(result)) {
          pushLine(state, line);
        }
        failed = result.exitCode !== 0;
        if (shared && !signal.aborted) {
          heldCommands.push({ command, result });
          pushLine(
            state,
            '\x1b[2m↳ the model sees this with your next prompt\x1b[0m',
          );
        }
      } catch (err) {
        failed = true;
        pushLine(state, formatNotice(`command failed: ${err.message}`));
      }
      setPhase(state, '');
      return failed;
    }, command);
  }

  // The echo keeps a collapsed paste's placeholder, with the paste behind
  // Ctrl+O (specs/tui-paste-collapse.yaml).
  function echoTyped(text) {
    const shown = pastesIn(text, pastes);
    let details = [];
    if (shown.length > 0) {
      details = textDetailLines(shown.join('\n'), options.toolOutputMaxLines);
    }
    echoPrompt(state, text, details);
  }

  function submit(prompt) {
    if (busy) {
      enqueue(state, prompt);
      requestRender();
      return;
    }
    startLine(prompt);
  }

  function resolveApproval(approved) {
    if (!approvalResolve) {
      return;
    }
    const resolve = approvalResolve;
    approvalResolve = null;
    clearApproval(state);
    requestRender();
    resolve({ approved });
  }

  // Ctrl-C no longer quits on the first press. A first press interrupts an
  // active run (like /stop, settling any pending approval) and arms a quit
  // confirmation; a second press within the window quits -- the escape hatch
  // even mid-run. So a stray Ctrl-C never drops you out of the session.
  function onCtrlC() {
    if (state.quitPending) {
      quit();
      return;
    }
    if (busy) {
      if (approvalResolve) {
        resolveApproval(false);
      }
      if (currentAbort) {
        currentAbort.abort();
      }
    }
    armQuit();
  }

  // Esc (specs/tui-esc-interrupt.yaml): stop a running turn or `!` command
  // like /stop, once, keeping the draft. Nothing while idle.
  function interruptRun() {
    if (!currentAbort || currentAbort.signal.aborted) {
      return;
    }
    pushLine(state, formatNotice('stopping the current run…'));
    currentAbort.abort();
    requestRender();
  }

  function armQuit() {
    setQuitPending(state, true);
    requestRender();
    if (quitTimer) {
      clearTimeout(quitTimer);
    }
    quitTimer = setTimeout(standDownQuit, quitConfirmMs);
  }

  function standDownQuit() {
    if (quitTimer) {
      clearTimeout(quitTimer);
      quitTimer = null;
    }
    setQuitPending(state, false);
    requestRender();
  }

  function onKey(str, key = {}) {
    if (key.ctrl && key.name === 'c') {
      if (state.search && !state.approval) {
        cancelHistorySearch(state);
        requestRender();
        return;
      }
      if (state.find && !state.approval) {
        cancelScrollSearch(state);
        requestRender();
        return;
      }
      onCtrlC();
      return;
    }
    // Any other key stands down a pending quit -- you changed your mind.
    if (state.quitPending) {
      standDownQuit();
    }
    // Any time, even at an approval prompt (specs/tui-tool-output.yaml).
    if (key.ctrl && key.name === 'o') {
      toggleExpanded(state);
      if (state.find) {
        refreshScrollSearch(state);
      }
      requestRender();
      return;
    }
    if (state.find && !state.approval && handleFindKey(str, key)) {
      requestRender();
      return;
    }
    if (handleScrollKey(key)) {
      return;
    }
    if (state.approval) {
      handleApprovalKey(str, key);
      return;
    }
    if (key.ctrl && key.name === 'r') {
      if (state.search) {
        searchOlder(state);
      } else {
        startHistorySearch(state);
      }
      requestRender();
      return;
    }
    if (state.search) {
      handleSearchKey(str, key);
      requestRender();
      return;
    }
    if (key.ctrl && key.name === 'f') {
      startScrollSearch(state);
      requestRender();
      return;
    }
    if (key.ctrl && key.name === 'g') {
      openExternalEditor(expandPastes(state.input, pastes), true);
      return;
    }
    if (key.name === 'escape') {
      interruptRun();
      return;
    }
    if (key.ctrl && (key.name === 'p' || key.name === 'n')) {
      recallHistory(key.name);
      return;
    }
    if (isNewlineKey(key)) {
      insertText(state, '\n');
      requestRender();
      return;
    }
    if (key.name === 'return') {
      const text = takeInput(state).trim();
      resetHistoryNav(state);
      requestRender();
      if (text) {
        submitLine(text);
      }
      return;
    }
    handleEditKey(str, key);
  }

  // A bracketed paste (specs/tui-multiline-input.yaml): inserted whole, never
  // sent; dropped during an approval so a pasted "y" can't answer it.
  function onPaste(paste) {
    if (cleaned) {
      return;
    }
    if (state.quitPending) {
      standDownQuit();
    }
    if (state.approval) {
      return;
    }
    if (state.search) {
      if ('text' in paste) {
        searchType(state, paste.text.replace(/\s+/g, ' '));
      }
    } else if (state.find) {
      if ('text' in paste) {
        scrollSearchType(state, paste.text.replace(/\s+/g, ' '));
      }
    } else if ('tooLarge' in paste) {
      pushLine(
        state,
        formatNotice(
          `paste of ${paste.tooLarge} characters discarded (limit ${maxPasteChars(options.maxPasteChars)})`,
        ),
      );
    } else {
      insertText(state, collapsedPaste(paste.text));
    }
    requestRender();
  }

  // A big paste's placeholder, or the paste itself.
  function collapsedPaste(text) {
    const placeholder = collapsePaste(pastes, text, {
      maxLines: options.pasteCollapseLines,
      maxChars: options.pasteCollapseChars,
    });
    if (placeholder) {
      return placeholder;
    }
    return text;
  }

  function recallHistory(name) {
    let changed = false;
    if (name === 'p') {
      changed = historyPrev(state);
    } else {
      changed = historyNext(state);
    }
    if (changed) {
      requestRender();
    }
  }

  // Record a submission; a failed save is reported once per session.
  function rememberLine(text) {
    const { recorded, saved } = recordPrompt(promptHistory.store, text);
    if (!recorded) {
      return;
    }
    state.history = promptHistory.store.entries.map((entry) => entry.text);
    saved.then((error) => {
      if (error && !historyWarned) {
        historyWarned = true;
        pushLine(state, formatNotice(error));
        requestRender();
      }
    });
  }

  function scroll(delta) {
    if (cleaned) {
      return;
    }
    const cols = Math.max(stdout.columns || 80, 8);
    const height = Math.max((stdout.rows || 24) - 4, 1);
    scrollOutput(state, cols, height, delta);
    requestRender();
  }

  function handleScrollKey(key) {
    const page = Math.max((stdout.rows || 24) - 4, 1);
    if (key.name === 'pageup') {
      scroll(-page);
    } else if (key.name === 'pagedown') {
      scroll(page);
    } else if (key.ctrl && key.name === 'home') {
      scroll(-Infinity);
    } else if (key.ctrl && key.name === 'end') {
      scroll(Infinity);
    } else if (key.name === 'up') {
      // Also the wheel, via alternate-scroll mode while mouse capture is off.
      scroll(-(options.arrowScrollLines ?? 1));
    } else if (key.name === 'down') {
      scroll(options.arrowScrollLines ?? 1);
    } else {
      return false;
    }
    return true;
  }

  // A slash command is dispatched locally (immediately, even mid-run, since it
  // acts on the session, not the model); anything else is a prompt for the
  // model -- including an unknown /word, which is never swallowed -- or, with
  // a leading `!`, a shell command, which waits for the run slot like one.
  function submitLine(text) {
    // History and slash commands get collapsed pastes put back; a prompt or
    // `!` command keeps the placeholders until it is sent.
    const full = expandPastes(text, pastes);
    rememberLine(full);
    if (parseShellLine(text)?.command === '') {
      pushLine(
        state,
        formatNotice(
          'type a command after ! (or !! to keep its output from the model)',
        ),
      );
      requestRender();
      return;
    }
    const outcome = dispatchCommand(full, state, session);
    if (!outcome.handled) {
      submit(text);
      return;
    }
    applyEffect(outcome);
    requestRender();
  }

  function applyEffect(outcome) {
    if (outcome.effect === 'quit') {
      quit();
    } else if (outcome.effect === 'clear') {
      lastMessages = null;
      turnFilesChanged = [];
      turnSnapshot = null;
    } else if (outcome.effect === 'cancel-run') {
      if (currentAbort) {
        currentAbort.abort();
      }
    } else if (outcome.effect === 'compact') {
      startRun('/compact');
    } else if (outcome.effect === 'continue') {
      startContinue();
    } else if (outcome.effect === 'undo') {
      startUndo();
    } else if (outcome.effect === 'resume-list') {
      listResume();
    } else if (outcome.effect === 'resume') {
      resumeConversation(outcome.number);
    } else if (outcome.effect === 'model-list') {
      listModels(outcome.filter || '');
    } else if (outcome.effect === 'model-pick') {
      pickModel(outcome.number);
    } else if (outcome.effect === 'edit') {
      openExternalEditor(outcome.text || '', false);
    } else if (outcome.effect === 'find') {
      startScrollSearch(state, outcome.query || '');
    } else if (outcome.effect === 'start-run') {
      // /retry re-runs the prompt fresh (no continuation), like `kodr replay`.
      state.continuable = false;
      lastMessages = null;
      turnFilesChanged = [];
      turnSnapshot = null;
      startRun(outcome.prompt);
    } else if (outcome.effect === 'plan') {
      togglePlan();
    } else if (outcome.effect === 'copy') {
      copyText(outcome.copy);
    } else if (outcome.effect === 'diff') {
      showDiff();
    } else if (outcome.effect === 'doctor') {
      showDoctor();
    } else if (outcome.effect === 'mouse') {
      stdout.write(mouseMode());
    }
  }

  // OSC 52 always, the local command when there is one (specs/tui-copy.yaml).
  async function copyText(copy) {
    stdout.write(copySequence(copy.text));
    let how = 'OSC 52';
    const command = clipboardCommand();
    if (command) {
      const piped = await pipeToCommand(command, copy.text, {
        cwd: options.cwd || '.',
        timeoutMs: options.clipboardTimeoutMs,
      });
      if ('error' in piped) {
        how = `OSC 52 (${command} ${piped.error})`;
      } else {
        how = `${command} + OSC 52`;
      }
    }
    let message = `copied ${copy.label} (${copy.text.length} characters) · ${how}`;
    if (copy.blocks > 0) {
      message += ` · ${blockCount(copy.blocks)}: /copy <n>`;
    }
    pushLine(state, formatNotice(message));
    requestRender();
  }

  function clipboardCommand() {
    if (typeof options.clipboardCommand === 'string') {
      return options.clipboardCommand.trim();
    }
    return defaultClipboardCommand(process.platform, process.env);
  }

  // Earlier messages drawn the way they looked live (specs/tui-resume.yaml).
  function drawConversation(messages) {
    const lines = conversationLines(messages, {
      maxMessages: options.resumeMaxMessages,
      toolOutputMaxLines: options.toolOutputMaxLines,
    });
    for (const { line, details } of lines) {
      pushLineWithDetails(state, line, details || []);
    }
    pushLine(state, '\x1b[2m── earlier conversation above ──\x1b[0m');
  }

  function listResume() {
    runJob(async () => {
      try {
        const conversations = await listConversations(
          resolveRunsDir(options.cwd || '.', options.runsDir),
          {
            maxRecords: options.resumeMaxRecords,
            maxListed: options.resumeMaxListed,
          },
        );
        resumeChoices = conversations;
        showResumeList(conversations);
      } catch (err) {
        pushLine(state, formatNotice(`resume failed: ${err.message}`));
      }
    });
  }

  function showResumeList(conversations) {
    if (conversations.length === 0) {
      pushLine(state, formatNotice('no saved conversations in this workspace'));
      return;
    }
    pushLine(state, 'recent conversations (/resume <n> to continue one):');
    conversations.forEach((conversation, i) => {
      pushLine(state, conversationListLine(conversation, i + 1));
    });
  }

  // /resume <n>: the listed conversation becomes the one the next prompt
  // continues, drawn below a `resumed` line.
  function resumeConversation(number) {
    const choice = resumeChoices[number - 1];
    if (!choice) {
      pushLine(
        state,
        formatNotice(
          `no conversation ${number} in the last listing (/resume lists them)`,
        ),
      );
      return;
    }
    runJob(async () => {
      const record = await loadConversation(choice.path);
      if (!record) {
        pushLine(state, formatNotice(`could not read ${choice.path}`));
        return;
      }
      lastMessages = record.messages;
      session.messages = record.messages;
      turnFilesChanged = record.filesChanged || [];
      turnSnapshot = null;
      state.continuable = record.stoppedReason === 'tool-limit';
      pushLine(state, formatNotice(`resumed ${localTime(record.timestamp)}`));
      drawConversation(record.messages);
    });
  }

  // /model and /model list [filter] (specs/tui-model-picker.yaml).
  function listModels(filter) {
    runJob(async () => {
      let provider;
      try {
        provider = createProvider({
          ...options,
          reasoning: false,
          timeout: options.modelListTimeoutMs ?? DEFAULT_MODEL_LIST_TIMEOUT_MS,
        });
      } catch (err) {
        pushLine(state, formatNotice(`could not list models: ${err.message}`));
        return;
      }
      const result = await fetchAvailableModels(provider, {
        filter,
        maxListed: options.modelListMax ?? DEFAULT_MODEL_LIST_MAX,
      });
      if ('error' in result) {
        pushLine(state, formatNotice(`could not list models: ${result.error}`));
        return;
      }
      showModelList(result.models, result.total, filter);
    });
  }

  function showModelList(models, total, filter) {
    if (models.length === 0) {
      let message = `no models reported by ${session.provider}`;
      if (filter) {
        message = `no models matching "${filter}"`;
      }
      pushLine(state, formatNotice(message));
      return;
    }
    modelChoices = models;
    let current = session.model || '';
    if (!current && state.model !== 'model') {
      current = state.model;
    }
    pushLine(state, 'available models (/model <n> to switch):');
    models.forEach((model, i) => {
      pushLine(state, formatModelChoice(model, i + 1, current));
    });
    if (total > models.length) {
      const hidden = total - models.length;
      pushLine(
        state,
        `\x1b[2m  … ${hidden} more (/model list <filter> to narrow)\x1b[0m`,
      );
    }
  }

  // /model <n>: switch to the nth model from the latest listing.
  function pickModel(number) {
    const choice = modelChoices[number - 1];
    if (!choice) {
      pushLine(
        state,
        formatNotice(
          `no model ${number} in the last listing (/model lists them)`,
        ),
      );
      return;
    }
    session.model = choice.id;
    state.model = choice.id;
    pushLine(state, formatNotice(`model set to ${choice.id}`));
  }

  // Fire-and-forget from applyEffect, so both guard against a thrown error --
  // an unhandled rejection while idle would trip onFatal and tear the session
  // down. A failure just prints a notice instead.
  async function showDiff() {
    try {
      const result = await runShell('git diff', options.cwd || '.', {
        timeout: 10000,
      });
      const output = result.stdout.trim();
      if (result.exitCode !== 0 && !output) {
        pushLine(
          state,
          formatNotice(`git diff failed: ${result.stderr.trim()}`),
        );
      } else if (!output) {
        pushLine(state, formatNotice('no changes'));
      } else {
        for (const line of output.split('\n')) {
          pushLine(state, line);
        }
      }
    } catch (err) {
      pushLine(state, formatNotice(`git diff failed: ${err.message}`));
    }
    requestRender();
  }

  async function showDoctor() {
    try {
      const report = await runDoctorChecks({
        provider: options.provider,
        baseUrl: options.baseUrl,
        model: session.model,
      });
      for (const line of formatDoctorReport(report).split('\n')) {
        pushLine(state, line);
      }
    } catch (err) {
      pushLine(state, formatNotice(`doctor failed: ${err.message}`));
    }
    requestRender();
  }

  // Escape for the current mouse-capture setting: reporting on, or off with
  // the wheel left to alternate-scroll (specs/tui.yaml).
  function mouseMode() {
    if (session.mouse) {
      return MOUSE_ON;
    }
    return MOUSE_OFF;
  }

  function handleApprovalKey(str, key) {
    if (str === 'y' || str === 'Y') {
      resolveApproval(true);
      return;
    }
    if ((str === 'a' || str === 'A') && state.approval.kind === 'command') {
      const command = state.approval.command;
      session.allowedCommands.add(command);
      pushLine(
        state,
        `\x1b[2m↳ always allowed this session: ${oneLine(command)}\x1b[0m`,
      );
      resolveApproval(true);
      return;
    }
    if (isNewlineKey(key)) {
      return; // a newline is not an answer
    }
    if (
      str === 'n' ||
      str === 'N' ||
      key.name === 'return' ||
      key.name === 'escape'
    ) {
      resolveApproval(false);
    }
  }

  // Keys during a Ctrl+R search (specs/tui-history-search.yaml): Enter and
  // the cursor keys take the match without sending; Esc/Ctrl+G cancel.
  function handleSearchKey(str, key) {
    if (key.name === 'escape' || (key.ctrl && key.name === 'g')) {
      cancelHistorySearch(state);
    } else if (TAKE_SEARCH_KEYS.has(key.name) && !isNewlineKey(key)) {
      takeSearchMatch(state);
    } else if (key.name === 'backspace' && !key.meta && !key.ctrl) {
      searchBackspace(state);
    } else if (isPrintable(str, key)) {
      searchType(state, str);
    }
  }

  // Keys during a Ctrl+F scrollback search (specs/tui-scroll-search.yaml):
  // Enter keeps the jumped anchor; Esc/Ctrl+G cancel and restore; page scroll
  // keys still fall through to handleScrollKey.
  function handleFindKey(str, key) {
    if (
      key.name === 'pageup' ||
      key.name === 'pagedown' ||
      (key.ctrl && (key.name === 'home' || key.name === 'end'))
    ) {
      return false;
    }
    if (key.name === 'escape' || (key.ctrl && key.name === 'g')) {
      cancelScrollSearch(state);
    } else if (key.name === 'return' && !isNewlineKey(key)) {
      acceptScrollSearch(state);
    } else if (
      (key.ctrl && key.name === 'f') ||
      key.name === 'up' ||
      (key.ctrl && key.name === 'p')
    ) {
      scrollSearchStep(state, -1);
    } else if (key.name === 'down' || (key.ctrl && key.name === 'n')) {
      scrollSearchStep(state, 1);
    } else if (key.name === 'backspace' && !key.meta && !key.ctrl) {
      scrollSearchBackspace(state);
    } else if (isPrintable(str, key)) {
      scrollSearchType(state, str);
    }
    return true;
  }

  function handleEditKey(str, key) {
    if (key.name === 'tab' && key.shift) {
      togglePlan();
    } else if (key.name === 'tab') {
      completeInput();
    } else if (isWordDeleteKey(key)) {
      deleteWordBack(state);
    } else if (key.ctrl && key.name === 'u') {
      deleteToLineStart(state);
    } else if (key.name === 'backspace') {
      deleteBack();
    } else if (isWordLeftKey(key)) {
      moveWordLeft(state);
    } else if (isWordRightKey(key)) {
      moveWordRight(state);
    } else if (key.name === 'left') {
      moveCursor(state, -1);
    } else if (key.name === 'right') {
      moveCursor(state, 1);
    } else if (key.name === 'home') {
      cursorHome(state);
    } else if (key.name === 'end') {
      cursorEnd(state);
    } else if (isPrintable(str, key)) {
      insertChar(state, str);
    } else {
      return;
    }
    requestRender();
  }

  // Backspace; right after a whole paste placeholder, all of it.
  function deleteBack() {
    const start = placeholderBefore(state.input, state.cursor, pastes);
    if (start === -1) {
      backspace(state);
      return;
    }
    setInput(
      state,
      state.input.slice(0, start) + state.input.slice(state.cursor),
      start,
    );
  }

  // Tab completes a partially-typed slash command in place (see
  // src/tui-commands.mjs completeCommand); a no-op for anything else.
  function completeInput() {
    if (parseShellLine(state.input) !== null) {
      return; // a shell command takes plain paths, not @mentions
    }
    const mention = completeMention(state.input, state.cursor, state.mentions);
    if (mention) {
      setInput(state, mention.input, mention.cursor);
      return;
    }
    const completed = completeCommand(state.input, state.skills, {
      continuable: state.continuable,
    });
    if (completed !== state.input) {
      setInput(state, completed);
    }
  }

  // Suspend the alt screen, edit prompt.md in $VISUAL / $EDITOR, and restore.
  function openExternalEditor(initialText, preserveDraft) {
    if (busy) {
      pushLine(
        state,
        formatNotice('/edit is unavailable while a run is active'),
      );
      requestRender();
      return;
    }
    const command = resolveEditor(options.editor, process.env);
    if (!command) {
      pushLine(
        state,
        formatNotice('no editor configured -- set VISUAL or EDITOR'),
      );
      requestRender();
      return;
    }
    const previous = { input: state.input, cursor: state.cursor };
    leaveScreen();
    let result;
    try {
      result = runExternalEditor(command, initialText, {
        cwd: options.cwd || '.',
        maxChars: maxPasteChars(options.maxPasteChars),
      });
    } finally {
      if (!cleaned) {
        enterScreen();
      }
    }
    if ('error' in result) {
      if (preserveDraft) {
        setInput(state, previous.input, previous.cursor);
      }
      pushLine(state, formatNotice(result.error));
    } else {
      setInput(state, result.text);
    }
    draw();
  }

  function enterScreen() {
    detachInput = attachTuiInput(
      stdin,
      onKey,
      (direction) => {
        scroll(direction * (options.wheelScrollLines ?? 3));
      },
      { ...options, onPaste, onFocus },
    );
    if (stdin.isTTY) {
      stdin.setRawMode(true);
    }
    stdin.resume();
    stdout.on('resize', requestRender);
    // Paste and key-reporting modes go on inside the alternate screen: the
    // kitty protocol keeps a separate flag stack per screen.
    stdout.write(
      `\x1b[?1049h\x1b[?25l${ALT_SCROLL_ON}${mouseMode()}${PASTE_ON}${KEYS_ON}${FOCUS_ON}`,
    );
  }

  function leaveScreen() {
    clearTimeout(renderTimer);
    renderScheduled = false;
    detachInput();
    detachInput = () => {};
    stdout.removeListener('resize', requestRender);
    if (stdin.isTTY) {
      stdin.setRawMode(false);
    }
    stdin.pause();
    // Show cursor, reset scroll region, leave the alternate screen.
    stdout.write(
      `${MOUSE_OFF}${ALT_SCROLL_OFF}${PASTE_OFF}${KEYS_OFF}${FOCUS_OFF}\x1b[?25h\x1b[r\x1b[?1049l`,
    );
  }

  function cleanup() {
    if (cleaned) {
      return;
    }
    cleaned = true;
    if (ticker) {
      clearInterval(ticker);
    }
    if (quitTimer) {
      clearTimeout(quitTimer);
    }
    // Settle a pending command approval as denied, so an in-flight run()'s
    // confirm() promise resolves instead of hanging when we tear down (e.g.
    // Ctrl-C) mid-prompt. Resolve directly, not via resolveApproval(), which
    // would touch state/render after we've left the alternate screen.
    if (approvalResolve) {
      const resolve = approvalResolve;
      approvalResolve = null;
      resolve({ approved: false });
    }
    // Stop a running turn: kills a running command's process group and the
    // model request (specs/cancel.yaml), so nothing carries on after exit.
    if (currentAbort) {
      currentAbort.abort();
    }
    leaveScreen();
    process.removeListener('SIGTERM', onTerm);
    process.removeListener('exit', cleanup);
    process.removeListener('uncaughtException', onFatal);
    process.removeListener('unhandledRejection', onFatal);
  }

  // Leave the screen and stop any run at once, then resolve once the aborted
  // run has unwound (its run record written) or quitStopTimeoutMs passes.
  function quit() {
    const running = runDone;
    cleanup();
    if (!running) {
      resolveSession({ runStopped: true });
      return;
    }
    const timeoutMs = options.quitStopTimeoutMs || QUIT_STOP_TIMEOUT_MS;
    settleWithin(running, timeoutMs).then((stopped) => {
      if (stopped) {
        stdout.write('kodr: stopped the running turn\n');
      }
      resolveSession({ runStopped: stopped });
    });
  }

  function onTerm() {
    cleanup();
    process.exit(143);
  }

  // Registered before any run() (which installs incident.mjs's handlers), so
  // this runs first and leaves the alt screen before a crash stack is written.
  // Only exits when no incident handler is active (idle in the TUI); otherwise
  // incident's own handler logs the stack and exits.
  function onFatal(err) {
    cleanup();
    if (process.listenerCount('uncaughtException') <= 1) {
      process.stderr.write(`${err?.stack || err}\n`);
      process.exit(1);
    }
  }

  process.once('SIGTERM', onTerm);
  process.on('exit', cleanup);
  process.on('uncaughtException', onFatal);
  process.on('unhandledRejection', onFatal);
  enterScreen();
  if (options.priorMessages?.length) {
    drawConversation(options.priorMessages);
  }
  draw();
  refreshSkills();
  refreshMentions();

  if (firstPrompt?.trim()) {
    submitLine(firstPrompt.trim());
  }

  return sessionDone;
}

/**
 * Whether a promise settles (either way) within ms.
 * @param {Promise<unknown>} promise
 * @param {number} ms
 * @returns {Promise<boolean>}
 */
export function settleWithin(promise, ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), ms);
    const done = () => {
      clearTimeout(timer);
      resolve(true);
    };
    promise.then(done, done);
  });
}

// Keys that end a Ctrl+R search keeping its match.
const TAKE_SEARCH_KEYS = new Set([
  'return',
  'tab',
  'left',
  'right',
  'home',
  'end',
]);

// Shift/Alt+Enter (the input filter turns kitty and modifyOtherKeys
// Shift+Enter into Alt+Enter) and Ctrl+J insert a newline; Enter sends.
function countNonSystem(messages) {
  if (!Array.isArray(messages)) {
    return 0;
  }
  return messages.filter((message) => message?.role !== 'system').length;
}

// Files written during one /continue segment (for non-git / untracked
// fallback in turnChanges): new paths beyond priorSet plus any write_file /
// edit_file paths in newly appended messages.
function segmentChangedFiles(allFiles, priorSet, messages, priorNonSystem) {
  const out = new Set();
  for (const file of allFiles) {
    if (!priorSet.has(file)) {
      out.add(file);
    }
  }
  const nonSystem = (messages || []).filter(
    (message) => message?.role !== 'system',
  );
  for (const message of nonSystem.slice(priorNonSystem)) {
    if (message?.role !== 'assistant' || !Array.isArray(message.tool_calls)) {
      continue;
    }
    for (const call of message.tool_calls) {
      const name = call?.function?.name;
      if (name !== 'write_file' && name !== 'edit_file') {
        continue;
      }
      try {
        const parsed = JSON.parse(call.function.arguments || '{}');
        if (typeof parsed.path === 'string' && parsed.path) {
          out.add(parsed.path);
        }
      } catch {
        // Ignore unparseable arguments; git diff still catches on-disk edits.
      }
    }
  }
  return [...out];
}

function isNewlineKey(key) {
  return (
    (key.name === 'return' && (key.meta || key.shift)) || key.name === 'enter'
  );
}

// Option/Alt+Backspace (readline: backspace with meta) or Ctrl+W
// (specs/tui-line-editing.yaml).
function isWordDeleteKey(key) {
  return (
    (key.name === 'backspace' && key.meta) || (key.ctrl && key.name === 'w')
  );
}

// Option/Alt or Ctrl with an arrow, or Alt+B / Alt+F (Terminal.app's
// Option+arrows) move by words (specs/tui-line-editing.yaml).
function isWordLeftKey(key) {
  return (
    (key.name === 'left' && (key.meta || key.ctrl)) ||
    (key.name === 'b' && key.meta && !key.ctrl)
  );
}

function isWordRightKey(key) {
  return (
    (key.name === 'right' && (key.meta || key.ctrl)) ||
    (key.name === 'f' && key.meta && !key.ctrl)
  );
}

// What a finished job's notification says happened.
function jobEvent(signal, failed) {
  if (signal.aborted) {
    return 'stopped';
  }
  if (failed) {
    return 'failed';
  }
  return 'finished';
}

// A command on one scrollback line.
function oneLine(text) {
  return text.replace(/\s+/g, ' ');
}

function plural(count) {
  if (count === 1) {
    return '';
  }
  return 's';
}

function isPrintable(str, key) {
  return Boolean(str) && !key.ctrl && !key.meta && str.codePointAt(0) >= 0x20;
}

// renderFrame is pure, but a render bug shouldn't take the whole session down
// mid-run and leave the terminal wedged in the alt screen.
function renderFrameSafe(state, rows, cols) {
  try {
    return renderFrame(state, { rows, cols });
  } catch {
    return '';
  }
}
