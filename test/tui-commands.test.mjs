import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  COMMANDS,
  completeCommand,
  dispatchCommand,
  echoPrompt,
  matchCommands,
  parseCommand,
} from '../src/tui-commands.mjs';
import { createTuiState, setRunning } from '../src/tui-state.mjs';

/** A session config bag with sensible defaults, overridable per test. */
function makeSession(overrides = {}) {
  return {
    provider: 'lmstudio',
    model: 'gemma',
    testCommand: undefined,
    approveCommands: false,
    mouse: false,
    notify: true,
    allowedCommands: new Set(),
    reasoning: false,
    reasoningSupported: false,
    contextWindow: undefined,
    messages: [],
    lastPrompt: null,
    ...overrides,
  };
}

/** Plain (ANSI-stripped) scrollback, for substring assertions. */
function plain(state) {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: strip SGR escapes
  return state.scrollback.map((line) => line.replace(/\x1b\[[0-9;]*m/g, ''));
}

describe('parseCommand', () => {
  it('recognizes a known leading-slash word and splits off its argument', () => {
    assert.deepEqual(parseCommand('/model gpt-oss-20b'), {
      isCommand: true,
      name: 'model',
      arg: 'gpt-oss-20b',
    });
  });

  it('is case-insensitive on the command name', () => {
    assert.equal(parseCommand('/HELP').name, 'help');
  });

  it('returns handled=false shape for a non-slash input', () => {
    assert.equal(parseCommand('just a prompt').isCommand, false);
    assert.equal(parseCommand('  ').isCommand, false);
    assert.equal(parseCommand('/').isCommand, false);
  });

  it('leaves an empty argument when none is given', () => {
    assert.deepEqual(parseCommand('/cost'), {
      isCommand: true,
      name: 'cost',
      arg: '',
    });
  });
});

describe('matchCommands', () => {
  it('returns every non-conditional primary command name for a bare slash', () => {
    assert.deepEqual(
      matchCommands('/'),
      COMMANDS.map((def) => def.names[0]).filter((name) => name !== 'continue'),
    );
    assert.deepEqual(
      matchCommands('/', [], { continuable: true }),
      COMMANDS.map((def) => def.names[0]),
    );
  });

  it('narrows to the primary names sharing the typed prefix', () => {
    assert.deepEqual(matchCommands('/c'), [
      'compact',
      'clear',
      'context',
      'cost',
      'copy',
    ]);
    assert.deepEqual(matchCommands('/comp'), ['compact']);
  });

  it('matches the command name case-insensitively', () => {
    assert.deepEqual(matchCommands('/HE'), ['help']);
  });

  it('stops suggesting once a space begins the argument', () => {
    assert.deepEqual(matchCommands('/model g'), []);
  });

  it('returns nothing for non-command input or an unmatched prefix', () => {
    assert.deepEqual(matchCommands('hello'), []);
    assert.deepEqual(matchCommands('/frobnicate'), []);
    assert.deepEqual(matchCommands(''), []);
  });

  it('only advertises primary names, not aliases', () => {
    // `/exit` is an alias of quit and `/cancel` of stop; neither is suggested.
    assert.ok(!matchCommands('/e').includes('exit'));
    assert.deepEqual(matchCommands('/ex'), []);
    assert.ok(!matchCommands('/c').includes('cancel'));
  });
});

describe('matchCommands with skills', () => {
  const skills = ['some-skill', 'security-scan', 'review-diff'];

  it('lists matching skill names after the matching commands', () => {
    assert.deepEqual(matchCommands('/s', skills), [
      'stop',
      'some-skill',
      'security-scan',
    ]);
    const all = matchCommands('/', skills);
    assert.deepEqual(all.slice(-3), skills);
    assert.equal(all.length, COMMANDS.length - 1 + skills.length);
  });

  it('matches skill prefixes case-sensitively', () => {
    assert.deepEqual(matchCommands('/som', skills), ['some-skill']);
    assert.deepEqual(matchCommands('/SOM', skills), []);
  });

  it('omits a skill that shares a built-in name or alias', () => {
    assert.deepEqual(matchCommands('/he', ['help', 'helper']), [
      'help',
      'helper',
    ]);
    assert.ok(!matchCommands('/', ['exit', 'Help']).includes('exit'));
    assert.ok(!matchCommands('/', ['exit', 'Help']).includes('Help'));
  });
  it('omits continue by default and includes it when continuable is true', () => {
    assert.equal(matchCommands('/con').includes('continue'), false);
    assert.equal(completeCommand('/con'), '/context ');
    assert.equal(
      matchCommands('/con', [], { continuable: true }).includes('continue'),
      true,
    );
    assert.equal(completeCommand('/con', [], { continuable: true }), '/cont');
    assert.equal(
      completeCommand('/conti', [], { continuable: true }),
      '/continue ',
    );
  });

  it('still shadows a workspace skill named continue when continuable is false', () => {
    assert.equal(
      matchCommands('/con', ['continue']).includes('continue'),
      false,
    );
    assert.equal(matchCommands('/', ['continue']).includes('continue'), false);
  });
});

describe('completeCommand', () => {
  it('completes a unique match to the full command with a trailing space', () => {
    assert.equal(completeCommand('/comp'), '/compact ');
    assert.equal(completeCommand('/di'), '/diff ');
  });

  it('completes to the longest prefix the matches share', () => {
    // /co matches compact, context, cost -> shared prefix "co".
    assert.equal(completeCommand('/co'), '/co');
    // /d matches diff, doctor -> shared prefix "d".
    assert.equal(completeCommand('/d'), '/d');
  });

  it('completes a unique skill-name match', () => {
    const skills = ['some-skill', 'security-scan', 'review-diff'];
    assert.equal(completeCommand('/som', skills), '/some-skill ');
    // /re also matches the built-ins retry and reasoning; /rev is unique.
    assert.equal(completeCommand('/re', skills), '/re');
    assert.equal(completeCommand('/rev', skills), '/review-diff ');
  });

  it('leaves non-command or unmatched input unchanged', () => {
    assert.equal(completeCommand('write a test'), 'write a test');
    assert.equal(completeCommand('/frobnicate'), '/frobnicate');
    assert.equal(completeCommand('/model gpt'), '/model gpt');
  });
});

describe('dispatchCommand', () => {
  it('does not handle a non-command (falls through to a prompt submit)', () => {
    const state = createTuiState();
    const outcome = dispatchCommand('add a test', state, makeSession());
    assert.equal(outcome.handled, false);
    assert.deepEqual(state.scrollback, []);
  });

  it('does not handle an unknown /word', () => {
    const state = createTuiState();
    const outcome = dispatchCommand('/frobnicate now', state, makeSession());
    assert.equal(outcome.handled, false);
    assert.deepEqual(state.scrollback, []);
  });

  it('echoes the command line into scrollback when handled', () => {
    const state = createTuiState();
    dispatchCommand('/cost', state, makeSession());
    assert.match(plain(state)[0], /›\s+\/cost/);
  });

  it('/help lists workspace skills after the commands, and omits the section when there are none', () => {
    const state = createTuiState();
    state.skills = ['some-skill', 'quit'];
    dispatchCommand('/help', state, makeSession());
    const lines = plain(state);
    const at = lines.indexOf('skills:');
    assert.ok(at > lines.findIndex((l) => l.includes('/quit')));
    assert.match(lines[at + 1], /\/some-skill/);
    assert.doesNotMatch(
      lines[at + 1],
      /\/quit/,
      'a shadowed skill is not listed',
    );

    const bare = createTuiState();
    dispatchCommand('/help', bare, makeSession());
    assert.ok(!plain(bare).includes('skills:'));
  });

  it('/help lists every recognized command', () => {
    const state = createTuiState();
    const outcome = dispatchCommand('/help', state, makeSession());
    assert.equal(outcome.effect, 'none');
    const text = plain(state).join('\n');
    for (const def of COMMANDS) {
      assert.ok(
        text.includes(`/${def.names[0]}`),
        `help should mention /${def.names[0]}`,
      );
    }
  });

  it('/clear returns effect=clear when idle, and is rejected while busy', () => {
    const idle = createTuiState();
    const session = makeSession({
      messages: [{ role: 'user', content: 'hi' }],
    });
    idle.lastPromptTokens = 5000;
    idle.lastCompletionTokens = 40;
    const cleared = dispatchCommand('/clear', idle, session);
    assert.equal(cleared.effect, 'clear');
    assert.deepEqual(session.messages, []);
    assert.equal(
      idle.lastPromptTokens,
      0,
      'an empty conversation has no context',
    );
    assert.equal(idle.lastCompletionTokens, 0);

    const busy = createTuiState();
    setRunning(busy, true);
    const rejected = dispatchCommand('/clear', busy, makeSession());
    assert.equal(rejected.effect, 'none');
    assert.match(plain(busy).join('\n'), /unavailable while a run is active/);
  });

  it('/retry with a prior prompt returns effect=start-run and the prompt', () => {
    const state = createTuiState();
    const outcome = dispatchCommand(
      '/retry',
      state,
      makeSession({ lastPrompt: 'fix the parser' }),
    );
    assert.equal(outcome.effect, 'start-run');
    assert.equal(outcome.prompt, 'fix the parser');
  });

  it('/retry with no prior prompt is a no-op with a notice', () => {
    const state = createTuiState();
    const outcome = dispatchCommand('/retry', state, makeSession());
    assert.equal(outcome.effect, 'none');
    assert.match(plain(state).join('\n'), /nothing to retry/);
  });

  it('/stop returns cancel-run while running and a notice when idle', () => {
    const running = createTuiState();
    setRunning(running, true);
    assert.equal(
      dispatchCommand('/stop', running, makeSession()).effect,
      'cancel-run',
    );

    const idle = createTuiState();
    const outcome = dispatchCommand('/cancel', idle, makeSession());
    assert.equal(outcome.effect, 'none');
    assert.match(plain(idle).join('\n'), /nothing is running/);
  });

  it('/model prints the current model, returns effect=model-list when idle, supports list/pick, and sets an id directly', () => {
    const state = createTuiState({ model: 'gemma' });
    const session = makeSession({ model: 'gemma' });
    const listOutcome = dispatchCommand('/model', state, session);
    assert.match(plain(state).join('\n'), /model: gemma/);
    assert.equal(listOutcome.effect, 'model-list');
    assert.equal(listOutcome.filter, '');

    const filtered = dispatchCommand('/model list qwen', state, session);
    assert.equal(filtered.effect, 'model-list');
    assert.equal(filtered.filter, 'qwen');

    const picked = dispatchCommand('/model 2', state, session);
    assert.equal(picked.effect, 'model-pick');
    assert.equal(picked.number, 2);

    const direct = dispatchCommand('/model gpt-oss-20b', state, session);
    assert.equal(direct.effect, 'none');
    assert.equal(session.model, 'gpt-oss-20b');
    assert.equal(state.model, 'gpt-oss-20b');
  });

  it('/model with none chosen says each run resolves the loaded model', () => {
    const state = createTuiState();
    const outcome = dispatchCommand(
      '/model',
      state,
      makeSession({ model: undefined }),
    );
    assert.match(plain(state).join('\n'), /model: auto/);
    assert.equal(outcome.effect, 'model-list');
  });

  it('/model with an argument is rejected while a run is active, while bare /model only prints current', () => {
    const state = createTuiState();
    setRunning(state, true);
    const session = makeSession({ model: 'gemma' });
    const bare = dispatchCommand('/model', state, session);
    assert.equal(bare.effect, 'none');
    assert.match(plain(state).join('\n'), /model: gemma/);

    const busy = dispatchCommand('/model other', state, session);
    assert.equal(busy.effect, 'none');
    assert.equal(session.model, 'gemma');
    assert.match(plain(state).join('\n'), /unavailable while a run is active/);
  });

  it('/notify toggles notifications and names the new state', () => {
    const state = createTuiState();
    const session = makeSession({ notify: true });
    dispatchCommand('/notify', state, session);
    assert.equal(session.notify, false);
    assert.match(plain(state).join('\n'), /notifications off/);
    dispatchCommand('/notify', state, session);
    assert.equal(session.notify, true);
    assert.match(plain(state).join('\n'), /notifications on: a long turn/);
  });

  it('/approve list shows the always-allowed commands, /approve clear empties them, and another argument prints the usage', () => {
    const state = createTuiState();
    const session = makeSession({ approveCommands: true });
    dispatchCommand('/approve list', state, session);
    assert.match(plain(state).join('\n'), /no commands are always allowed/);
    session.allowedCommands.add('npm test');
    session.allowedCommands.add('cat <<EOF\nx\nEOF');
    dispatchCommand('/approve list', state, session);
    assert.match(
      plain(state).join('\n'),
      /always allowed this session:\n {2}npm test\n {2}cat <<EOF x EOF/,
    );
    dispatchCommand('/approve clear', state, session);
    assert.equal(session.allowedCommands.size, 0);
    assert.match(
      plain(state).join('\n'),
      /always-allowed commands cleared \(2\)/,
    );
    dispatchCommand('/approve sometimes', state, session);
    assert.match(plain(state).join('\n'), /usage: \/approve/);
    assert.equal(session.approveCommands, true, 'none of these toggles');
  });

  it('/resume is rejected while a run is active and a bad number prints the usage', () => {
    const state = createTuiState();
    assert.equal(
      dispatchCommand('/resume', state, makeSession()).effect,
      'resume-list',
    );
    assert.deepEqual(dispatchCommand('/resume 2', state, makeSession()), {
      handled: true,
      effect: 'resume',
      prompt: undefined,
      number: 2,
      copy: undefined,
    });
    assert.equal(
      dispatchCommand('/resume two', state, makeSession()).effect,
      'none',
    );
    assert.match(plain(state).join('\n'), /usage: \/resume/);
    setRunning(state, true);
    assert.equal(
      dispatchCommand('/resume 1', state, makeSession()).effect,
      'none',
    );
    assert.match(
      plain(state).join('\n'),
      /\/resume is unavailable while a run/,
    );
  });

  it('/undo is rejected while a run is active', () => {
    const state = createTuiState();
    setRunning(state, true);
    const busy = dispatchCommand('/undo', state, makeSession());
    assert.equal(busy.effect, 'none');
    assert.match(plain(state).join('\n'), /\/undo is unavailable while a run/);
    setRunning(state, false);
    assert.equal(dispatchCommand('/undo', state, makeSession()).effect, 'undo');
  });

  it("/context prints the window and the last call's token counts", () => {
    const state = createTuiState();
    state.lastPromptTokens = 2048;
    state.lastCompletionTokens = 34;
    dispatchCommand('/context', state, makeSession({ contextWindow: 8192 }));
    const text = plain(state).join('\n');
    assert.match(text, /context window: 8192/);
    assert.match(text, /last call: 2048 in \/ 34 out/);
    assert.match(text, /25% of window/);
  });

  it('/context falls back to the window the last run resolved when none was set', () => {
    const state = createTuiState();
    state.lastPromptTokens = 4096;
    state.contextWindow = 16384;
    dispatchCommand('/context', state, makeSession());
    const text = plain(state).join('\n');
    assert.match(text, /context window: 16384/);
    assert.match(text, /25% of window/);
  });

  it('/context omits the window share when the window is auto-detected', () => {
    const state = createTuiState();
    state.lastPromptTokens = 2048;
    dispatchCommand('/context', state, makeSession());
    const text = plain(state).join('\n');
    assert.match(text, /context window: auto-detected/);
    assert.ok(!text.includes('% of window'));
  });

  it('/cost prints the accumulated cost', () => {
    const state = createTuiState();
    state.cost = 0.1234;
    dispatchCommand('/cost', state, makeSession());
    assert.match(plain(state).join('\n'), /\$0\.1234/);
  });

  it('/approve toggles approveCommands and reports the new state', () => {
    const state = createTuiState();
    const session = makeSession({ approveCommands: false });
    dispatchCommand('/approve', state, session);
    assert.equal(session.approveCommands, true);
    assert.match(plain(state).join('\n'), /command approval on/);
  });

  it('/mouse toggles session.mouse, returns effect=mouse, and explains selection in the notice', () => {
    const state = createTuiState();
    const session = makeSession({ mouse: false });
    assert.equal(dispatchCommand('/mouse', state, session).effect, 'mouse');
    assert.equal(session.mouse, true);
    assert.match(plain(state).join('\n'), /mouse capture on.*Option-drag/);
    dispatchCommand('/mouse', state, session);
    assert.equal(session.mouse, false);
    assert.match(plain(state).join('\n'), /mouse capture off: drag to select/);
  });

  it('/reasoning toggles when supported and notes when not', () => {
    const supported = makeSession({ reasoningSupported: true });
    const state = createTuiState();
    dispatchCommand('/reasoning', state, supported);
    assert.equal(supported.reasoning, true);

    const unsupported = makeSession({ reasoningSupported: false });
    const state2 = createTuiState();
    dispatchCommand('/reasoning', state2, unsupported);
    assert.equal(unsupported.reasoning, false);
    assert.match(plain(state2).join('\n'), /not supported/);
  });

  it('/test prints the command, and sets it when idle', () => {
    const state = createTuiState();
    const session = makeSession();
    dispatchCommand('/test', state, session);
    assert.match(plain(state).join('\n'), /verify command: \(none\)/);

    dispatchCommand('/test npm test', state, session);
    assert.equal(session.testCommand, 'npm test');
  });

  it('/history prints a compact conversation view, or notes when empty', () => {
    const empty = createTuiState();
    dispatchCommand('/history', empty, makeSession());
    assert.match(plain(empty).join('\n'), /no conversation yet/);

    const state = createTuiState();
    const session = makeSession({
      messages: [
        { role: 'system', content: 'you are kodr' },
        { role: 'user', content: 'add a flag' },
        { role: 'assistant', content: 'done' },
      ],
    });
    dispatchCommand('/history', state, session);
    const text = plain(state).join('\n');
    assert.match(text, /user: add a flag/);
    assert.match(text, /assistant: done/);
    assert.ok(!text.includes('you are kodr'), 'system message is omitted');
  });

  it('/copy hands the last answer or a code block to the shell, even mid-run, and notes when there is nothing', () => {
    const session = makeSession({
      messages: [{ role: 'assistant', content: 'see:\n```\nls\n```' }],
    });
    const state = createTuiState();
    setRunning(state, true);
    const outcome = dispatchCommand('/copy', state, session);
    assert.equal(outcome.effect, 'copy');
    assert.deepEqual(outcome.copy, {
      text: 'see:\n```\nls\n```',
      label: 'the last answer',
      blocks: 1,
    });
    assert.equal(dispatchCommand('/copy 1', state, session).copy?.text, 'ls');
    assert.equal(dispatchCommand('/copy 2', state, session).effect, 'none');
    assert.match(plain(state).join('\n'), /usage: \/copy/);

    const empty = createTuiState();
    assert.equal(dispatchCommand('/copy', empty, makeSession()).effect, 'none');
    assert.match(plain(empty).join('\n'), /nothing to copy yet/);
  });

  it('/edit returns effect=edit with optional seed text and is rejected while a run is active', () => {
    const idle = createTuiState();
    const bare = dispatchCommand('/edit', idle, makeSession());
    assert.equal(bare.effect, 'edit');
    assert.equal(bare.text, '');

    const seeded = dispatchCommand('/edit draft prompt', idle, makeSession());
    assert.equal(seeded.effect, 'edit');
    assert.equal(seeded.text, 'draft prompt');

    const busy = createTuiState();
    setRunning(busy, true);
    const rejected = dispatchCommand('/edit', busy, makeSession());
    assert.equal(rejected.effect, 'none');
    assert.match(plain(busy).join('\n'), /unavailable while a run is active/);
  });

  it('/find returns effect=find with optional query both idle and while a run is active', () => {
    const state = createTuiState();
    const bare = dispatchCommand('/find', state, makeSession());
    assert.equal(bare.effect, 'find');
    assert.equal(bare.query, '');

    setRunning(state, true);
    const busy = dispatchCommand('/find needle', state, makeSession());
    assert.equal(busy.effect, 'find');
    assert.equal(busy.query, 'needle');
  });

  it('/plan returns the plan effect', () => {
    const state = createTuiState();
    assert.equal(dispatchCommand('/plan', state, makeSession()).effect, 'plan');
    setRunning(state, true);
    assert.equal(dispatchCommand('/plan', state, makeSession()).effect, 'plan');
  });

  it('/diff and /doctor defer to the shell via an effect', () => {
    const s1 = createTuiState();
    assert.equal(dispatchCommand('/diff', s1, makeSession()).effect, 'diff');
    const s2 = createTuiState();
    assert.equal(
      dispatchCommand('/doctor', s2, makeSession()).effect,
      'doctor',
    );
  });

  it('/compact returns effect=compact when idle', () => {
    const state = createTuiState();
    assert.equal(
      dispatchCommand('/compact', state, makeSession()).effect,
      'compact',
    );
  });

  it('/continue returns effect=continue when idle and continuable, and a notice otherwise', () => {
    const ready = createTuiState({ continuable: true });
    const ok = dispatchCommand('/CONTINUE', ready, makeSession());
    assert.equal(ok.handled, true);
    assert.equal(ok.effect, 'continue');
    assert.deepEqual(plain(ready), ['› /CONTINUE']);

    const notReady = createTuiState();
    const unavailable = dispatchCommand('/continue', notReady, makeSession());
    assert.equal(unavailable.handled, true);
    assert.equal(unavailable.effect, 'none');
    assert.match(plain(notReady).join('\n'), /turn limit/);

    const withArg = createTuiState({ continuable: true });
    const badArg = dispatchCommand('/continue last', withArg, makeSession());
    assert.equal(badArg.handled, true);
    assert.equal(badArg.effect, 'none');
    assert.match(plain(withArg).join('\n'), /\/resume/);

    const busy = createTuiState({ continuable: true });
    setRunning(busy, true);
    const rejected = dispatchCommand('/continue', busy, makeSession());
    assert.equal(rejected.handled, true);
    assert.equal(rejected.effect, 'none');
    assert.match(
      plain(busy).join('\n'),
      /\/continue is unavailable while a run is active/,
    );
  });

  it('/help lists /continue', () => {
    const state = createTuiState();
    dispatchCommand('/help', state, makeSession());
    assert.match(plain(state).join('\n'), /\/continue —/);
  });

  it('/clear clears continuable', () => {
    const state = createTuiState({ continuable: true });
    const outcome = dispatchCommand('/clear', state, makeSession());
    assert.equal(outcome.effect, 'clear');
    assert.equal(state.continuable, false);
  });

  it('/quit returns effect=quit', () => {
    const state = createTuiState();
    assert.equal(dispatchCommand('/quit', state, makeSession()).effect, 'quit');
    assert.equal(
      dispatchCommand('/exit', createTuiState(), makeSession()).effect,
      'quit',
    );
  });
});

describe('echoPrompt', () => {
  it('echoes every line of a multi-line submission, the rest indented under the caret', () => {
    const state = createTuiState();
    echoPrompt(state, 'fix this:\nTypeError: x is undefined\n  at app.mjs:3');
    assert.deepEqual(plain(state), [
      '› fix this:',
      '  TypeError: x is undefined',
      '    at app.mjs:3',
    ]);
  });
});
