# Terminal UI

[Everyday usage](usage.md) · [Providers](providers.md)

For working by hand, launch the full-screen REPL instead of firing one-shot
commands:

```bash
kodr tui                      # empty; type your first prompt into the box
kodr tui "start on the parser" # seed the first turn
kodr --tui                    # identical to `kodr tui`
```

It needs a real interactive terminal (it can't be combined with `--json`,
`--quiet`, or `--events`). What you get:

- **A live run per turn.** Each prompt is a full `run()` — streamed into the
  scrollback with a status header showing model, phase, tokens, cost, and
  elapsed time.
- **Multi-turn by default.** A follow-up continues the _same_ conversation
  (the same mechanism as [continuation](usage.md#continue-a-conversation)) —
  no need to restate context.
- **Pick a model (`/model`).** `/model` prints the current model and queries the
  active provider to list available models (with load state and context length
  when reported), `/model list <filter>` narrows the list, and `/model 2`
  switches to the second one — or `/model <id>` to pin a model name directly.
- **Pick up where you left off.** `kodr tui --continue last` draws the
  earlier conversation into the scrollback as it looked live: your prompts,
  the answers, and each tool call, with its full output behind Ctrl+O. Inside
  the TUI, `/resume` lists the recent conversations in this workspace (time,
  message count, first and last prompt), and `/resume 2` switches to the
  second one: your next prompt continues it.
- **Plan before you build (Shift+Tab).** **Shift+Tab** (or `/plan`) turns
  on plan mode, shown as `PLAN` in the header. The model can read and search
  the workspace but not change files: a `write_file` or `edit_file` is
  refused, every command it wants to run asks you first (even ones you
  always allow), and the verify command doesn't run. Each prompt asks for a
  short numbered plan naming the files to change and how to check the
  result. Push back on it over a few turns, then press **Shift+Tab** again
  and tell it to go: the plan and everything it read stay in the
  conversation. A turn keeps the mode it started in, and `/undo` after a
  plan turn still undoes the build turn before it.
- **Full tool output (Ctrl+O).** Tool calls show as one-line summaries
  (`-> ok exit 1`). **Ctrl+O** expands them in place: each call's command
  output, file contents, written content, or edit (`-` old / `+` new lines)
  appears under its line, up to 200 lines per call (`toolOutputMaxLines`).
  Scroll up to a call and press Ctrl+O to see its output right there; press
  it again to collapse. It works mid-run and at an approval prompt.
- **What each turn changed.** After a turn, one line lists the files it
  changed with their line counts — `changed src/app.mjs +10 −1 · notes.md +5
  new` — including files a `run_command` rewrote, and even when the turn was
  stopped part-way. In a git repository the counts come from a snapshot taken
  just before the turn (`git stash create`, which changes nothing), so edits
  you had already made don't count; elsewhere it lists the file names.
  `/diff` still shows the whole session.
- **`/undo` the last turn.** `/undo` lists what it would do to the files the
  last turn changed — `restore` a file to its content before the turn,
  `delete` a file the turn created — and asks `y/n`. The conversation stays,
  and your next prompt tells the model its edits are gone, so you can follow
  up with "that was wrong, try X instead". It only works on the most recent
  turn, once, and needs the git snapshot (a repository with a commit). It
  never touches the index, commits, or branches, and it leaves a file that
  was untracked before the turn alone, since git has no copy of it. Edits you
  made to those files after the turn are put back too, so read the list
  first.
- **Context meter.** The header shows the last call's tokens and how full the
  context window is (`12450 in / 210 out · 38% ctx`), turning yellow from 60%
  and red from 80%, where the next turn compacts. `/context` has the detail.
- **Esc stops the run.** While a turn (or a `!` command) is running, **Esc**
  stops it, like `/stop`; whatever you've typed stays in the input, so you
  can send a correction straight away. At a command approval Esc means "no"
  and the turn carries on, so press it again to stop the turn. In terminals
  that don't speak the kitty keyboard protocol, kodr waits 100ms after a lone
  Esc to tell it apart from an Option+key sequence
  (`escapeKeyTimeoutMs`).
- **A bell when a long turn needs you.** When a turn or `!` command that has
  run for 30 seconds or more finishes (or stops, or fails), or stops to ask
  for a command approval, kodr rings the terminal bell and posts a desktop
  notification (`kodr: finished -- fix the tests`) in terminals that show
  OSC 9 notifications: iTerm2, kitty, WezTerm, and Ghostty. Nothing fires
  while the terminal reports that kodr's window has focus, since you're
  watching. `/notify` turns it off or on for the session; `notifyAfterMs`
  sets the threshold (0 turns it off).
- **One run at a time.** Type a follow-up while a run is active and it's
  _queued_ (a single slot, shown in the header); it starts automatically when
  the current turn finishes.
- **Markdown rendering.** Assistant text is rendered inline — bold, italic,
  `code`, bullets, and headings — and fenced code blocks stay verbatim inside a
  numbered frame (`┌─ js · #1` … `└─`) that matches `/copy <n>`.
- **Scrollable output.** Use the mouse wheel, **↑ / ↓**, or **Page Up / Page
  Down** to browse earlier output. **Ctrl+Home** jumps to the beginning; **Ctrl+End**
  returns to live output. Reaching the bottom also resumes following. New
  output holds your reading position, with a count of lines below in the
  separator. The input, status, and command approvals stay visible.
- **Multi-line input.** Pasting keeps newlines: a pasted stack trace or diff
  lands in the input as-is and waits for Enter. **Shift+Enter** starts a new
  line where the terminal reports it (kitty, Ghostty, WezTerm, foot, iTerm2
  3.5+, xterm); macOS Terminal.app sends Shift+Enter as plain Enter, so use
  **Option+Enter** (with "Use Option as Meta key" on) or **Ctrl+J** there —
  both work everywhere. The input grows to 8 rows and then scrolls within
  itself; ← / →, Home / End, and Backspace work across lines. Pastes over
  200,000 characters are refused with a notice (`KODR_MAX_PASTE_CHARS`).
- **External editor (Ctrl+G).** Press **Ctrl+G** (or run `/edit [seed]`)
  while idle to suspend the TUI and edit the prompt in `$VISUAL` or `$EDITOR`
  (or `options.editor`). When the editor exits 0, the saved text lands in the
  input box for review rather than sending right away.
- **Big pastes stay out of the way.** A paste of more than 10 lines (or
  1,000 characters) shows in the input as `[paste #1 · 240 lines]`, so you
  can still see and edit the question around it, and Backspace right after
  it removes it whole. The model gets the full text when you send. The
  scrollback echo keeps the placeholder too, and Ctrl+O shows the pasted
  lines under it (`pasteCollapseLines`, `pasteCollapseChars`).
- **`/copy` the answer.** `/copy` puts the model's last answer on the
  clipboard as the Markdown it wrote — no wrapping, gutters, or colors —
  and `/copy 2` just its second code block, without the fences. It uses the
  terminal's own clipboard (OSC 52, which also works over SSH; iTerm2 asks
  once, tmux needs `set -g set-clipboard on`) and also pipes the text to
  `pbcopy`, `wl-copy`, or `xclip` where there is one (`clipboardCommand`,
  `''` to turn it off; `clipboardTimeoutMs`).
- **Deleting words and lines.** **Option+Delete** (or **Ctrl+W**, or
  Ctrl+Backspace) deletes the word before the cursor; `src/app.mjs` goes
  `mjs`, then `.`, then `app`. **Cmd+Delete** (or **Ctrl+U**) deletes from the
  start of the line to the cursor. At the start of a line either one joins it
  to the line above, so repeated Cmd+Delete clears a multi-line input from the
  bottom up. Cmd+Delete works where the terminal sends it as Ctrl+U or reports
  it through the kitty keyboard protocol; if yours sends nothing, map
  Cmd+Delete to send `\x15`. Option+Delete needs Option to act as Meta
  ("Use Option as Meta key" in Terminal.app, "Esc+" in iTerm2) unless the
  terminal speaks the kitty protocol.
- **Moving by words.** **Option+← / →** (or **Ctrl+← / →**) jumps the cursor
  a word at a time, stopping where Option+Delete would.
- **`@` file mentions.** Type `@` and the hint row lists matching files and
  folders in the workspace (from `git ls-files`, so `.gitignore` applies) —
  the best 20, with a `+N more` count, narrowing as you type;
  matching is fuzzy, so `@tuiren` finds `src/tui-render.mjs`. **Tab** completes
  the first (brighter) suggestion — a folder like `@src/` stays open so you can
  keep typing into it. On send the model gets your prompt plus a short list of
  the mentioned paths to read; only the path is sent, never the contents, so a
  mention costs almost no context. Outside a git repository `@` suggests
  nothing.
- **`!` shell commands.** Start a line with `!` to run it as a shell command
  in the workspace — `!git status`, `!npm test` — and see its output in the
  scrollback without a model turn. The output then goes to the model with
  your next prompt (marked `↳ the model sees this with your next prompt`), so
  `!npm test` followed by "fix that" just works. Up to 8,000 characters are
  sent across the commands, keeping the end of each log, where errors usually
  are (`shellContextMaxChars`). Use **`!!`** instead to keep a command
  private, e.g. `!!cat .env`. A command takes the run slot like a turn: a
  prompt typed meanwhile is queued, and Esc, `/stop`, or Ctrl-C kills it (a
  stopped command isn't sent). Output is shown as plain text, 50,000
  characters per stream at most, and a command is stopped after 10 minutes.
- **Prompt history.** **Ctrl+P** puts your previous prompt back in the input
  line, and pressing it again goes further back; **Ctrl+N** goes forward and
  finally returns what you were typing. Every line you submit (prompts and
  slash commands) is saved per directory in `.kodr/prompt-history.json` with
  its date, so it carries over to the next session. ↑ / ↓ stay as scrolling,
  since the mouse wheel arrives as those keys. `--no-save` keeps history to the
  current session; `KODR_PROMPT_HISTORY_MAX` sets how many entries are kept
  (default 1000, `0` turns it off).
- **History search.** **Ctrl+R** searches that history: type part of an old
  prompt and the newest one containing it fills the input; **Ctrl+R** again
  goes further back. **Enter** keeps it in the input to edit (a second Enter
  sends), **Esc** puts back what you were typing.
- **Scrollback search (Ctrl+F).** **Ctrl+F** (or `/find [query]`) searches
  the scrollback output (including `Ctrl+O` expanded tool details when open)
  and highlights matches live. **Ctrl+F**, **Ctrl+P**, or **↑** steps to older
  matches; **Ctrl+N** or **↓** steps to newer matches. **Enter** stays at the
  matched scroll position without touching your draft; **Esc** restores where
  you were.
- **Optional command approval.** Add `--approve-commands` and the TUI asks
  for `y/N` before each `run_command`; deny one and the model gets an error
  result instead of the command running. Answer **`a`** to run it and allow
  that exact command for the rest of the session, so the tenth `npm test`
  doesn't ask again. Only the identical command text matches, never a
  prefix. `/approve list` shows what you've allowed and `/approve clear`
  takes it back; nothing is saved between sessions.

```bash
kodr tui --approve-commands --test "npm test" --model google/gemma-4-26b-a4b
```

For Ollama Cloud, see the [GPT OSS 120B TUI walkthrough](providers.md#direct-ollama-cloud-in-the-tui),
including API-key setup, model switching, and the different model names for
direct cloud requests and routing through a local Ollama server.

The usual run settings work here too (`--provider`, `--model`, `--test`, `--cwd`,
`--context-window`, …). **Ctrl-C** doesn't quit on the first press — as
insurance, it asks you to press it again (`press ctrl-c again to quit`). While a
run is active the first press interrupts it (like `/stop`, or **Esc**, which
never quits); a second press
within a few seconds quits, so it's still an escape hatch mid-run. Any other key
stands the quit down. Either way the terminal is restored cleanly on exit.
Quitting mid-run (`/quit`, `/exit`, or the second Ctrl-C) stops the running turn
— its model request and any running command — rather than leaving it working
in the background, drops a queued follow-up, and prints
`kodr: stopped the running turn`.

Text selection is left to your terminal: drag to select and copy as usual. The
TUI doesn't capture the mouse by default; the wheel still scrolls because the
terminal sends it as ↑/↓ in the full-screen view (alternate-scroll mode, which
most terminals honor). If yours doesn't, `/mouse` turns on mouse capture so
kodr reads the wheel itself -- selecting then needs your terminal's bypass
modifier (**Option**-drag in iTerm2, **Shift**-drag in most others), and
`/mouse` again turns it back off. Every mouse mode is reset when you exit.
Session output is retained in memory until exit; it is not a saved
transcript.

### Slash commands

Type a `/`-prefixed word at the start of the input to run a meta-command —
`/help`, `/clear`, `/model`, `/diff`, `/stop`, and more — instead of sending a
prompt to the model. As you type, the hint row at the bottom turns into a live
autocomplete: hit `/` and it lists the matching commands, narrowing with each
keystroke, and **Tab** completes the one you're typing (to the full command when
only one matches, otherwise to the longest shared prefix). `/help` lists them
all; an unrecognized `/word` is passed to the model as a normal prompt rather
than swallowed. See the [command reference](#command-reference) below.

## Command reference

Slash commands are TUI meta-commands: they act on the _session_ — the
conversation, the config, the view — rather than being sent to the model as a
prompt. Type a `/`-prefixed word at the start of the input. An unrecognized
`/word` is **not** swallowed — it's sent to the model as an ordinary prompt —
so `/help` is the safe way to see what's actually recognized.

Most commands work mid-run (they act on the session, not the model). A few
that would corrupt an in-flight turn — `/compact`, `/clear`, `/retry`,
`/undo`, `/resume`, `/model`, `/edit`, `/test` — are declined with a notice while a
run is active.

| Command                 | What it does                                                   |
| ----------------------- | -------------------------------------------------------------- |
| `/help`, `/?`           | List the available slash commands and their descriptions       |
| `/compact`              | Compress the conversation into a summary and continue          |
| `/clear`, `/new`        | Start a fresh conversation, dropping the prior history         |
| `/retry`                | Re-run the last prompt fresh, discarding that turn's result    |
| `/undo`                 | Put back the files the last turn changed, after asking          |
| `/plan`                 | Toggle plan mode: read and plan, no file changes (Shift+Tab)   |
| `/resume [n]`           | List recent conversations, or continue the nth one              |
| `/stop`, `/cancel`      | Abort the in-flight run or `!` command without quitting       |
| `/model [n \| id \| list [filter]]` | Show the current model and list available models, or switch to one |
| `/provider`             | Show the current provider                                      |
| `/context`, `/tokens`   | Show the context window and the last call's token counts       |
| `/cost`                 | Show accumulated cost (OpenRouter; `$0` locally)               |
| `/diff`                 | Show the `git diff` of everything changed this session         |
| `/history`, `/messages` | Show the conversation so far                                   |
| `/copy [n]`             | Copy the last answer, or its nth code block, to the clipboard  |
| `/edit [seed]`          | Open the prompt in `$VISUAL` / `$EDITOR` (Ctrl+G)              |
| `/find [query]`         | Search scrollback output (Ctrl+F)                              |
| `/test [command]`       | Show or set the verification command for the next turn         |
| `/approve [list\|clear]` | Toggle per-command approval; list or clear always-allowed commands |
| `/mouse`                | Toggle mouse capture (off: select/copy text; on: wheel via mouse) |
| `/reasoning`            | Toggle reasoning tokens (where the provider supports it)       |
| `/notify`               | Toggle the bell and notification when a long turn needs you    |
| `/doctor`               | Run the preflight checks inline                                |
| `/quit`, `/exit`        | Leave the TUI, stopping a running turn (like Ctrl-C twice)     |

Behavior, edge cases, and the test contract live in
[`specs/tui-slash-commands.yaml`](../specs/tui-slash-commands.yaml). (`/memory`
is deferred — see the spec.)
