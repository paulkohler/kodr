# Using Kodr

This guide covers everyday tasks and Kodr's wider workflows after the
[quick start](../README.md#quick-start). For every command and flag, run
`kodr --help`.

- [Choose a workflow](#choose-a-workflow)
- [Install from source](#install-from-source)
- [Run a task](#run-a-task)
- [Verify and repair](#verify-and-repair)
- [Continue a conversation](#continue-a-conversation)
- [Project instructions, skills, and hooks](#project-instructions-skills-and-hooks)
- [Command access and environment](#command-access-and-environment)
- [Work toward a goal](#work-toward-a-goal)
- [Code review, unattended loops, and run management](#code-review-unattended-loops-and-run-management)

## Choose a workflow

| Workflow       | When to use it                                                               | Guide                               |
| -------------- | ---------------------------------------------------------------------------- | ----------------------------------- |
| `kodr "…"`     | Run one task, verify with tests, and exit (`--json` / `--events` for scripts) | [Run a task](#run-a-task)           |
| `kodr tui`     | Iterate interactively with plan mode (`Shift+Tab`), `/undo`, `@` files, `!`  | [Terminal UI](tui.md)               |
| `kodr goal "…"`| Keep iterating until tests pass and a read-only judge confirms the outcome   | [Work toward a goal](#work-toward-a-goal) |
| `kodr loop`    | Work unattended through a `TASKS.md` checklist with per-task git commits     | [Unattended loops](loop.md)         |
| `kodr acp`     | Drive Kodr from an ACP-compatible code editor over stdio                     | [Editor integration](acp.md)        |

## Install from source

The [quick start](../README.md#quick-start) can run directly from a clone
without installation. To put that clone's `kodr` command on your `PATH`:

```bash
git clone https://github.com/paulkohler/kodr.git
cd kodr
npm run install-local
```

This writes a shim to `~/.local/bin/kodr`; ensure `~/.local/bin` is on your
`PATH`. Keep the checkout in place because the shim invokes it directly. No
`npm install` or build step is needed to run Kodr or its unit tests.

To customize the shim path or name:

```bash
node bin/install-local.mjs --dir ./bin-local --name kodr-dev
```

You can also invoke `node bin/kodr.mjs` from the clone and pass
`--cwd /path/to/your/project`. See [Contributing](../CONTRIBUTING.md) for
optional development tools (`biome`, `tsc`).

## Run a task

From the project you want to change:

```bash
kodr doctor
kodr "add input validation to server.mjs"
```

`kodr run "…"` is equivalent. Kodr reads workspace instructions, builds a
breadth-first file listing, and gives the model read, search, edit, write, and
shell tools while streaming its output.

The default backend is LM Studio on port 1234. Use `--provider`, `--model`, or
environment variables (`KODR_PROVIDER`, `KODR_MODEL`) to pick another model or
use Ollama or OpenRouter — see [Providers](providers.md).

### Images and vision

When pointing Kodr at a vision-capable model, enable `--vision` (or
`KODR_VISION=1`) to expose the `view_image` tool:

```bash
kodr "read the error in screenshot.png and fix the component" --vision
```

`--vision` is off by default because `/v1/models` does not reliably advertise
vision capability. When enabled, the model can inspect `.jpg`/`.jpeg`, `.png`,
`.gif`, and `.webp` files in the workspace up to 10 MB ([vision spec](../specs/vision.yaml)).

### Output, colour, and cancellation

```bash
kodr "fix the failing test" --quiet
kodr "add input validation" --cwd /path/to/your/project
kodr "fix the failing test" --test "npm test" --json
```

- `--quiet` suppresses live token output; `--json` prints one summary object on
  stdout; `--events` streams newline-delimited JSON events (`specs/reporter.yaml`).
- Kodr colours terminal output automatically and drops ANSI escapes when piped,
  redirected, or when `NO_COLOR` is set so log monitors can grep cleanly
  (`verify: pass`, `note kodr loop:`). Set `FORCE_COLOR=1` to keep colour in a
  pipe (`less -R`). `kodr tui` is always coloured.
- `Ctrl+C` aborts the active model request or running command gracefully; a
  second `Ctrl+C` force-quits.
- Any detached child process left running by a model-issued command is swept on
  exit and reported on stderr; pass `--keep-orphans` when you want a started
  process to stay alive.

See [Timeouts and budgets](runs.md#timeouts-and-budgets) for
`--max-output-tokens`, output-loop detection, `--max-tool-turns`, `--max-run-ms`,
and `--max-cost-usd`.

## Verify and repair

Give Kodr your project's test command:

```bash
kodr "refactor the auth module" --test "npm test"
kodr "port the parser to the new API" --test "node --test" --heal-turns 5
```

If files changed or `run_command` ran, Kodr runs `--test` as the first `Stop`
hook. When verification fails, Kodr feeds the failure output back to the model
for up to three repair turns by default. Without `--test` (or a `Stop` hook),
completion does not establish that tests pass.

In scripts, a run exits nonzero if it fails to complete or verification fails;
`--no-fail` overrides that when your caller inspects `--json` directly.

## Continue a conversation

```bash
kodr "scaffold an Express TODO API"
kodr "now add input validation" --continue last
kodr "add pagination to the list endpoint" --continue last
```

`last` picks the most recent saved run in `.kodr/runs/`, or pass a specific
transcript path. See the [worked TODO API example](../examples/todo-express.md).

For interactive follow-ups, `kodr tui` continues the conversation
automatically; see the [TUI guide](tui.md). To re-run a saved prompt fresh
without prior history, run `kodr replay last`; to check aggregate pass and
repair rates across saved runs, run `kodr stats`.

Add `.kodr/` to your project's `.gitignore`. See [Run management](runs.md) for
custom `--runs-dir` paths and context compaction.

## Project instructions, skills, and hooks

### Workspace instructions (`KODR.md` / `AGENTS.md`)

Put repository conventions in `KODR.md` or `AGENTS.md` at the project root (first
found wins; loaded into every system prompt):

```markdown
# My project

This is a Node.js API using Express.
Tests are in test/ and run with npm test.
Follow the existing code style: no semicolons, single quotes.
```

For lessons learned across runs in `MEMORY.md`, see [Memory](runs.md#memory).

### On-demand skills

Skills live under `.kodr/skills/<name>/SKILL.md`, `.agents/skills/<name>/SKILL.md`,
or `.claude/skills/<name>/SKILL.md` (`.kodr/skills` wins a name collision, so
repos configured for Claude Code work out of the box):

```markdown
---
name: api-endpoint
description: Conventions for adding and testing HTTP routes
---
1. Validate inputs with the shared helper in src/validate.mjs.
2. Add unit tests under test/ before finishing.
```

Kodr lists discovered skill names and descriptions in the prompt so the model
can call `load_skill` when relevant, or you can invoke one directly with a slash
command — `kodr "/api-endpoint POST /users"` or `/api-endpoint POST /users` in
`kodr tui` — which sends the skill's full instructions plus your arguments
([skills spec](../specs/skills.yaml),
[skill slash commands](../specs/skill-slash-commands.yaml)).

### Lifecycle hooks (`.kodr/hooks.json`)

Configure deterministic shell commands around tool calls, session lifecycle,
and completion in `.kodr/hooks.json`:

```json
{
  "hooks": {
    "PreToolUse": [{ "name": "policy", "match": "run_command", "run": "./scripts/check-cmd.sh" }],
    "PostToolUse": [{ "name": "format", "match": "write_file|edit_file", "run": "biome format --write \"$KODR_TOOL_FILE\"" }],
    "Stop": [{ "name": "typecheck", "run": "npm run check:types" }]
  }
}
```

- `PreToolUse` / `PostToolUse` run before/after matching tools (`KODR_TOOL_NAME`,
  `KODR_TOOL_ARGS`, `KODR_TOOL_FILE`, plus `KODR_TOOL_RESULT` on `PostToolUse`);
  a non-zero `PreToolUse` exit denies the call.
- `SessionStart` primes the conversation on exit 0; `SessionEnd` runs cleanup
  after the transcript is saved.
- `Stop` hooks run sequentially after `--test` when the workspace was touched
  (or always with `"runWhenUnchanged": true`), triggering repair turns on failure.

`.kodr/hooks.json` may be committed to a repository; hooks execute shell
commands on your machine with the curated command environment described below
([hooks spec](../specs/hooks.yaml)).

## Command access and environment

File tools restrict paths to the workspace. Shell commands (`run_command` and
hooks) execute with your user permissions and are not confined by those file-tool
path checks; environment filtering is not an operating-system sandbox.

Commands inherit a curated environment allowlist: `PATH`, `HOME`, `TMPDIR`,
`LANG`, `LC_ALL`, `LC_CTYPE`, `TERM`, `TZ`, `GIT_AUTHOR_NAME`,
`GIT_AUTHOR_EMAIL`, `GIT_COMMITTER_NAME`, and `GIT_COMMITTER_EMAIL`. Forward
additional variables by name:

```bash
kodr "run the integration suite" --test "npm run test:int" --env API_BASE_URL,CI
```

Kodr does not insert those variables' values directly into the model prompt,
though commands can print output or read files accessible to your user. For OS
or container sandboxing of unattended runs, see
[OpenShell isolation](openshell-isolation.md).

In the TUI, request `y/N` approval before each model-issued `run_command`:

```bash
kodr tui --approve-commands --test "npm test"
```

This applies to `run_command`, not file edits or your `--test` command. For slow
commands, use `--command-timeout-ms`
([Timeouts and budgets](runs.md#timeouts-and-budgets)).

## Work toward a goal

Use `kodr goal` when completion needs a model's judgment as well as your tests:

```bash
kodr goal "the /health route is documented in the README and has a test" \
  --test "node --test" --max-attempts 4
```

Each attempt runs a full build and verify cycle, then a read-only judge inspects
the workspace and returns feedback into the next attempt if the goal is not met
(default 3 attempts). The loop stops early if two consecutive attempts change no
files. A build ending in a transient provider error (timeout or 5xx) waits
`--retry-backoff-ms` without judging, spending an attempt; in `kodr loop`, a
goal whose every attempt errors stays unchecked for rerun (`allErrored: true` in
`--json`).

`Ctrl+C` or `SIGTERM` cancels an active attempt or retry wait. A judge verdict
must inspect the workspace with tools to count as grounded (differing from the
advisory grounding check in [code review](review.md)). Exit status is zero only
when met unless `--no-fail` is set.

## Code review, unattended loops, and run management

- **Second-model review ([Code review](review.md)):** Add
  `--review-model <id>` (and optionally `--fail-on-review`) to have another
  model inspect the diff with read-only tools before finishing.
- **Unattended checklists ([Unattended loops](loop.md)):** `kodr loop` works
  through a committed `TASKS.md` file, committing each passing task and
  reverting or parking failures.
- **Budgets, compaction, and memory ([Run management](runs.md)):** Configure
  context windows, `--max-cost-usd`, `--memory`, and `kodr consolidate`.
- **IDE integration ([Editor integration](acp.md)):** Connect via `kodr acp`.
