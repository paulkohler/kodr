# Kodr

A coding agent for local and hosted models. Give it a task; it reads and edits
your project, runs your tests, and attempts repairs when they fail.

Use it interactively in the terminal UI (`kodr tui`), one-shot from the CLI,
unattended across a checklist, or inside an editor. Supports LM Studio, Ollama,
and OpenRouter. Node.js 22+, zero runtime dependencies.

## Quick start

You need **Node.js 22+**, **Git**, and a tool-capable model.

**1. Install `kodr`** globally, or link a clone directly (no `npm install` needed):

```bash
npm install -g github:paulkohler/kodr
```

Or run from source — see [install from source](docs/usage.md#install-from-source)
for `git clone` + `npm run install-local`.

**2. Connect your model (`kodr doctor`):**

- **LM Studio (default, port 1234):** Load a tool-capable model, start LM
  Studio's API server, and run `kodr doctor`.
- **Ollama (port 11434):** Start Ollama with a tool-capable model, set your
  defaults, and check the connection:

  ```bash
  export KODR_PROVIDER=ollama
  export KODR_MODEL=qwen3-coder:30b
  export KODR_CONTEXT_WINDOW=32768   # Ollama's /v1/models omits context size (default: 8192)
  kodr doctor
  ```

Using Ollama Cloud, OpenRouter (`OPENROUTER_API_KEY`), or a custom endpoint
(`--base-url`)? See [Providers](docs/providers.md). `doctor` checks connectivity
and model selection, not tool calling; `kodr models` lists available model IDs.

## Use it on your project

Switch to your repository and start an interactive session or a one-shot task:

```bash
cd /path/to/your/project

# Interactive full-screen session (Shift+Tab to plan first, /model to switch, /undo to revert)
kodr tui --test "npm test"

# Or run a single task directly
kodr "fix the failing test" --test "npm test"
```

Replace the task and test command with ones for your project. Kodr streams its
work, runs `--test` if files changed or shell commands ran, and attempts up to
three repair turns when verification fails. Inspect changes afterward with
`git diff` and `git status`.

Kodr writes workspace files and runs shell commands with your user permissions.
For per-command `y/N` approval interactively:

```bash
kodr tui --approve-commands --test "npm test"
```

### No repo handy? Try the 30-second demo

Run the included bug-fixing sandbox directly from a clone with zero setup:

```bash
git clone https://github.com/paulkohler/kodr.git
cd kodr
node bin/kodr.mjs "Fix the bug in slugify.mjs without changing the tests" --cwd examples/quickstart --test "node --test"
git diff -- examples/quickstart
```

See the [demo guide](examples/quickstart/README.md) for what it checks and how
to reset it.

## Keep working

```bash
# Continue the last conversation from the CLI
kodr "now add error handling" --continue last

# Iterate until a read-only model judge confirms a goal is met
kodr goal "the /health route is documented and tested" --test "npm test"

# Work unattended through a committed TASKS.md checklist
kodr loop --test "npm test"
```

The loop commits successful tasks and reverts failed attempts when it gives up.
Read the [backlog guide](docs/loop.md) before an unattended run.

## Guides

| I want to…                                            | Read                                               |
| ----------------------------------------------------- | -------------------------------------------------- |
| Explore CLI workflows, skills, hooks, and goals       | [Everyday usage](docs/usage.md)                    |
| Configure LM Studio, Ollama, or OpenRouter            | [Providers](docs/providers.md)                     |
| Master the interactive terminal UI and slash commands | [Terminal UI](docs/tui.md)                         |
| Add a second model to review changes                  | [Code review](docs/review.md)                      |
| Tune limits, compaction, transcripts, or memory       | [Run management](docs/runs.md)                     |
| Work through a backlog                                | [Unattended loops](docs/loop.md)                   |
| Connect Kodr to an editor                             | [Editor integration](docs/acp.md)                  |
| Sandbox an unattended run                             | [OpenShell isolation](docs/openshell-isolation.md) |
| Follow a complete example                             | [Build a TODO API](examples/todo-express.md)       |

Run `kodr --help` for the complete command and flag reference.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for development tools and checks.
Features are specified in [YAML specs](specs/) before implementation.
Report vulnerabilities using the [security policy](SECURITY.md).

This is a rebuild of the original Kodr; [the background](https://paulkohler.me/blog/2026-07-07-kodr2-starting-over/)
explains why. Released under the [MIT License](LICENSE).
