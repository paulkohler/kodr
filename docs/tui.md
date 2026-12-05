# Terminal UI

[Everyday usage](usage.md) · [Providers](providers.md)

Launch the full-screen interactive REPL instead of running one-shot commands:

```bash
kodr tui                                    # empty; type your first prompt into the box
kodr tui "start on the parser"              # seed the first turn
kodr tui --test "npm test" --approve-commands
kodr tui --continue last                    # redraw and continue the previous run
kodr --tui                                  # identical to `kodr tui`
```

It requires an interactive terminal (`stdin` and `stdout` must be TTYs) and
cannot be combined with `--json`, `--quiet`, or `--events`. Standard run flags
(`--provider`, `--model`, `--test`, `--cwd`, `--context-window`, `--vision`, …)
work here too.

- [Get started in 60 seconds](#get-started-in-60-seconds)
- [Keyboard shortcuts](#keyboard-shortcuts)
- [Plan, inspect, and undo](#plan-inspect-and-undo)
- [Prompts, file mentions, and shell commands](#prompts-file-mentions-and-shell-commands)
- [Scrollback, search, history, and `/copy`](#scrollback-search-history-and-copy)
- [Models, sessions, approvals, and notifications](#models-sessions-approvals-and-notifications)
- [Slash commands](#slash-commands)
- [Command reference](#command-reference)

## Get started in 60 seconds

1. **Pick a model (`/model`):** Type `/model` to see the current setting and
   numbered models from your provider, then `/model 2` to switch.
2. **Plan before editing (`Shift+Tab`):** Press **Shift+Tab** (`PLAN` appears
   in the header) and ask how to approach a change. Kodr reads and plans
   without modifying files.
3. **Build and inspect (`Ctrl+O`):** Press **Shift+Tab** again and tell it to
   carry out the plan. Press **Ctrl+O** anytime to expand or collapse full tool
   output and file diffs in place.
4. **Review or revert (`/diff`, `/undo`):** Each turn ends with a `changed …`
   line. Use `/diff` for the full working-tree diff, or `/undo` to revert the
   last turn's file changes while keeping the conversation.
5. **Keep going (`Esc`, `Ctrl+C`):** Follow-up prompts continue the _same_
   conversation ([continuation](usage.md#continue-a-conversation)); typing while
   busy queues one follow-up in the header. Press **Esc** to stop an active run
   without losing your draft, or **Ctrl+C twice** (`/quit`) to exit.

## Keyboard shortcuts

| Key                                                | Action                                                                             |
| -------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `Enter`                                            | Submit prompt, slash command, or `!` shell command (accept match in `Ctrl+R`/`F`)  |
| `Shift+Enter`, `Option+Enter`, `Ctrl+J`            | Insert a newline in the prompt                                                     |
| `Shift+Tab`                                        | Toggle plan mode (`PLAN`)                                                          |
| `Ctrl+O`                                           | Expand or collapse tool output and collapsed pastes (works mid-run & at approvals) |
| `Ctrl+G`                                           | Edit the prompt in `$VISUAL` / `$EDITOR` while idle (cancels `Ctrl+R` / `Ctrl+F`)  |
| `Tab`                                              | Autocomplete an `@path` mention, `/command`, or workspace `/skill`                 |
| `Ctrl+F`                                           | Search scrollback (`Ctrl+F` / `Ctrl+P` / `↑` older, `Ctrl+N` / `↓` newer)          |
| `Ctrl+P` / `Ctrl+N`                                | Recall older / newer submitted prompts                                             |
| `Ctrl+R`                                           | Reverse-search prompt history (`Ctrl+R` older)                                     |
| `↑` / `↓`, mouse wheel, `Page Up` / `Page Down`    | Scroll the output pane                                                             |
| `Ctrl+Home` / `Ctrl+End`                           | Jump to top of scrollback / return to live output                                  |
| `Option+←` / `→` or `Ctrl+←` / `→`                 | Move cursor by word                                                                |
| `Option+Delete`, `Ctrl+W`, `Ctrl+Backspace`        | Delete word before cursor                                                          |
| `Cmd+Delete`, `Ctrl+U`                             | Delete to start of line (joins to line above at column 0)                          |
| `Esc`                                              | Stop active run or `!` command; answer "no" at approval; cancel `Ctrl+R`/`F` search |
| `Ctrl+C`                                           | Cancel `Ctrl+R`/`F` search; otherwise stop active run and arm quit (press twice)   |

## Plan, inspect, and undo

- **Plan mode (`Shift+Tab` or `/plan`):** Turns on `PLAN` in the header. The
  model can read and search the workspace, but `write_file` and `edit_file` are
  refused, every `run_command` asks your approval first (even commands you
  always allow), and `--test` verification does not run. Each prompt asks for
  a short numbered plan naming the files to change and how to verify them.
  Push back over a few turns, then press **Shift+Tab** again and tell it to
  go: the plan and everything it read stay in the conversation. A turn keeps
  the mode it started in, and `/undo` after a plan turn still undoes the build
  turn before it.
- **Full tool output (`Ctrl+O`):** Tool calls appear as compact one-line
  summaries (`-> ok exit 1`). **Ctrl+O** expands each call's command output,
  read/written contents, or edit (`-` old / `+` new lines) in place, up to 200
  lines per call. Scroll to any call and press **Ctrl+O** to inspect it; press
  again to collapse. Works mid-run and at command approvals.
- **Turn change summary:** After a turn, one line summarizes what changed —
  `changed src/app.mjs +10 −1 · notes.md +5 new` — including files a
  `run_command` rewrote and partial edits from a stopped turn. In a git
  repository, counts come from a pre-turn `git stash create` snapshot (which
  changes nothing) so your prior edits aren't counted; outside git, file names
  are listed. `/diff` shows the full session `git diff`.
- **Revert the last turn (`/undo`):** Previews `restore` and `delete` actions
  for the files changed by the most recent turn and asks `y/n`. Your
  conversation stays intact, and your next prompt tells the model its edits
  were reverted. Works once per turn and requires a git repository with at
  least one commit. It never touches the index, commits, or branches, and
  leaves files that were already untracked before the turn alone; read the
  preview carefully if you edited those files yourself afterward.

## Prompts, file mentions, and shell commands

- **`@` file mentions:** Type `@` and the hint row shows up to 20 matching
  files and folders from `git ls-files` (respecting `.gitignore`) plus a
  `+N more` count. Matching is fuzzy, so `@tuiren` finds `src/tui-render.mjs`.
  **Tab** completes the top match — a folder like `@src/` stays open so you can
  keep typing inside it. On send, Kodr appends the mentioned paths for the
  model to read rather than inlining file contents. Outside a git repository,
  `@` suggests nothing.
- **`!` and `!!` shell commands:** Start a line with `!` to run a shell command
  in the workspace (`!git status`, `!npm test`) without starting a model turn.
  Its output is held and sent with your next prompt (`↳ the model sees this with
  your next prompt`), keeping up to 8,000 trailing characters across held
  commands so test failures are right where errors appear. Use **`!!`**
  (`!!cat .env`) to run a command privately without sharing its output with the
  model. A shell command uses the run slot (prompts typed meanwhile queue, and
  `Esc`, `/stop`, or `Ctrl+C` kills it), caps displayed output at 50,000
  characters per stream, and times out after 10 minutes.
- **Multi-line input & big pastes:** Pasted text keeps newlines and waits for
  `Enter`. **Shift+Enter** inserts a newline where the terminal reports it
  (kitty, Ghostty, WezTerm, foot, iTerm2 3.5+, xterm); macOS Terminal.app sends
  Shift+Enter as plain Enter, so use **Option+Enter** (with "Use Option as
  Meta key" on) or **Ctrl+J** there — both work everywhere. The input grows to
  8 rows and then scrolls inside itself. A paste over 10 lines or 1,000
  characters collapses to `[paste #1 · 240 lines]` (expanded when sent,
  deleted whole with Backspace right after it, and inspectable behind `Ctrl+O`
  in scrollback). Pastes over 200,000 characters are refused
  (`KODR_MAX_PASTE_CHARS`).
- **Word & line editing:** **Option+Delete** / **Ctrl+W** / `Ctrl+Backspace`
  deletes back by word segment (`src/app.mjs` removes `mjs`, then `.`, then
  `app`), and **Option+← / →** or **Ctrl+← / →** moves by word. **Cmd+Delete**
  or **Ctrl+U** deletes to the start of the line (or joins to the line above at
  column 0). If `Option` keys don't register on macOS, enable "Use Option as
  Meta key" in Terminal.app or "Esc+" in iTerm2; if your terminal drops
  `Cmd+Delete`, map it to send `\x15`.
- **External editor (`Ctrl+G` / `/edit [seed]`):** Press **Ctrl+G** or run
  `/edit [seed]` while idle to suspend the TUI and compose in `$VISUAL` or
  `$EDITOR`. When the editor exits 0, the saved text lands in the input box for
  review rather than auto-sending.

## Scrollback, search, history, and `/copy`

- **Scrollback & text selection (`/mouse`):** Mouse capture is off by default so
  terminal click-drag selection and copy work normally, while the wheel still
  scrolls via alternate-scroll (`↑`/`↓`). If your terminal doesn't support
  alternate-scroll, `/mouse` toggles mouse capture so Kodr reads wheel events
  directly (selection then requires your terminal's bypass modifier:
  **Option**-drag in iTerm2, **Shift**-drag in most others). Scrolling up keeps
  your reading anchor stable during streaming and shows the count of lines
  below in the separator; scrolling to the bottom or pressing `Ctrl+End`
  resumes following live output. Mouse modes always reset on exit.
- **Scrollback search (`Ctrl+F` / `/find [query]`):** Case-insensitive live
  search across scrollback, including `Ctrl+O` tool details when expanded.
  **Ctrl+F**, **Ctrl+P**, or **↑** steps to older matches; **Ctrl+N** or **↓**
  steps to newer matches. **Enter** keeps the jumped position without changing
  your input draft; **Esc** restores where you were.
- **Prompt history (`Ctrl+P` / `Ctrl+N` / `Ctrl+R`):** **Ctrl+P** and
  **Ctrl+N** step through submitted prompts and slash commands (`↑`/`↓` stay
  bound to scrolling so the mouse wheel works). **Ctrl+R** incrementally
  searches history (`Ctrl+R` goes older, `Enter` fills the input to edit,
  `Esc` restores your draft). History is saved per directory in
  `.kodr/prompt-history.json` (default 1,000 entries via
  `KODR_PROMPT_HISTORY_MAX`, `0` turns it off; `--no-save` keeps history to
  the current session).
- **Markdown & `/copy [n]`:** Assistant responses render inline Markdown and
  frame fenced code blocks verbatim with block numbers (`┌─ js · #1` … `└─`).
  `/copy` copies the last answer's raw Markdown (no wrapping, gutters, or ANSI
  colour); `/copy 2` copies only its 2nd code block without fences. Uses OSC 52
  (works over SSH; tmux needs `set -g set-clipboard on`) plus local `pbcopy`,
  `wl-copy`, or `xclip`.

## Models, sessions, approvals, and notifications

- **Model picker (`/model`):** `/model` shows the current model and queries the
  active provider for available models (showing load state and context length
  when reported); `/model list <filter>` narrows; `/model <n>` picks by number;
  `/model <id>` pins any ID directly. For Ollama Cloud, see the
  [GPT OSS 120B TUI walkthrough](providers.md#direct-ollama-cloud-in-the-tui).
- **Sessions & resume (`--continue last`, `/resume`):** Each model turn saves a
  run transcript in `.kodr/runs/` unless `--no-save` is set (TUI-only
  scrollback chrome such as `!` output and slash-command notices stays in
  memory until exit). `kodr tui --continue last` redraws the previous
  conversation into scrollback with `Ctrl+O` tool details; inside the TUI,
  `/resume` lists recent workspace conversations and `/resume <n>` switches to
  one.
- **Context meter:** The header displays the last call's tokens and context
  share (`12450 in / 210 out · 38% ctx`), turning yellow at 60% and red at 80%
  (where the next turn compacts). `/context` shows details; `/compact`
  summarizes on demand.
- **Command approval (`--approve-commands`, `/approve`):** Prompts `y/N` before
  each `run_command` tool call; denying returns an error to the model. Answer
  **`a`** to run and always allow that exact command string for the session
  (`/approve list`, `/approve clear`).
- **Interrupts, quitting & notifications:** Only one turn or `!` command runs at
  a time; typing while busy queues one follow-up. **Esc** interrupts the active
  turn or `!` command while keeping your draft (or answers "no" at an
  approval; legacy terminals without kitty key reporting wait 100ms after a lone
  Esc to distinguish `Option+key`). Quitting mid-run (`/quit`, `/exit`, or a
  confirming second **Ctrl+C** within 3s) aborts the model request and command
  process group, drops any queued prompt, and prints
  `kodr: stopped the running turn`. Runs or `!` commands lasting 30 seconds or
  more (and approval prompts after 30s) ring the terminal bell and send an OSC
  9 desktop notification in iTerm2, kitty, WezTerm, and Ghostty when the window
  is unfocused (`/notify` toggles).

## Slash commands

Type a `/`-prefixed word at the start of the input to run a session
meta-command. Typing `/` opens live autocomplete in the hint row for built-in
commands **and discovered workspace skills** (`.kodr/skills/`,
`.agents/skills/`, `.claude/skills/`, shown under `skills:` in `/help`), and
**Tab** completes the command or shared prefix. Running `/<skill-name> [args]`
expands that skill into the turn, while any unrecognized `/word` is sent to the
model as a normal prompt.

Most commands work mid-run. Commands that mutate or start state — `/compact`,
`/clear`, `/retry`, `/undo`, `/resume`, `/edit`, `/model <arg>`, and
`/test <command>` — are declined while a run is active (bare `/model` and bare
`/test` still report the current setting).

## Command reference

| Command                         | What it does                                                      |
| ------------------------------- | ----------------------------------------------------------------- |
| `/help`, `/?`                   | List built-in slash commands and workspace skills                 |
| `/compact`                      | Compress the conversation into a summary and continue             |
| `/clear`, `/new`                | Start a fresh conversation, dropping prior history                |
| `/retry`                        | Re-run the last prompt fresh, discarding that turn's result       |
| `/undo`                         | Put back the files the last turn changed, after asking            |
| `/plan`                         | Toggle plan mode: read and plan, no file changes (Shift+Tab)      |
| `/resume [n]`                   | List recent conversations, or continue the nth one                |
| `/stop`, `/cancel`              | Abort the in-flight run or `!` command without quitting           |
| `/model [n \| id \| list [filter]]` | Show the current model and list models, or switch to one       |
| `/provider`                     | Show the current provider                                         |
| `/context`, `/tokens`           | Show the context window and the last call's token counts          |
| `/cost`                         | Show accumulated cost (OpenRouter; `$0` locally)                  |
| `/diff`                         | Show the `git diff` of everything changed this session            |
| `/history`, `/messages`         | Show the conversation so far                                      |
| `/copy [n]`                     | Copy the last answer, or its nth code block, to the clipboard     |
| `/edit [seed]`                  | Open the prompt in `$VISUAL` / `$EDITOR` (Ctrl+G)                 |
| `/find [query]`                 | Search scrollback output (Ctrl+F)                                 |
| `/test [command]`               | Show or set the verification command for the next turn            |
| `/approve [list\|clear]`        | Toggle per-command approval; list or clear always-allowed commands |
| `/mouse`                        | Toggle mouse capture (off: select/copy text; on: wheel via mouse) |
| `/reasoning`                    | Toggle reasoning tokens (where the provider supports it)          |
| `/notify`                       | Toggle the bell and notification when a long turn needs you       |
| `/doctor`                       | Run the preflight checks inline                                   |
| `/quit`, `/exit`                | Leave the TUI, stopping a running turn (like Ctrl-C twice)        |

Behavior, edge cases, and the test contract live in
[`specs/tui-slash-commands.yaml`](../specs/tui-slash-commands.yaml) (`/memory`
is deferred — see the spec). Programmatic callers of `runTui(prompt, options)`
in [`src/tui.mjs`](../src/tui.mjs) can also configure internal options such as
`toolOutputMaxLines`, `notifyAfterMs`, `escapeKeyTimeoutMs`, `pasteCollapseLines`,
`pasteCollapseChars`, `shellContextMaxChars`, `clipboardCommand`, and `editor`.
