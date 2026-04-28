# gemini-plugin-cc

Use **Gemini** from Claude Code to review code or delegate tasks. Full-fidelity port of [openai/codex-plugin-cc](https://github.com/openai/codex-plugin-cc), adapted to speak Gemini CLI's ACP (Agent Client Protocol) instead of Codex's `app-server` JSON-RPC.

Pairs the two assistants so you can write code with Claude and get a second opinion (or hand off bigger jobs) to Gemini, without leaving Claude Code.

## Why

Two strong models cross-checking each other catches bias neither model has alone. Claude Code does the implementation; Gemini reviews it adversarially or takes over a stuck investigation.

## Requirements

- Claude Code
- Node.js 18.18+
- [Gemini CLI](https://github.com/google-gemini/gemini-cli) 0.38+ (`npm install -g @google/gemini-cli`)
- A Google account (OAuth via `!gemini`) **or** a `GEMINI_API_KEY` environment variable

## Install

In Claude Code:

```text
/plugin marketplace add UnpaidAttention/gemini-plugin-cc
/plugin install gemini@gemini-plugin-cc
/reload-plugins
/gemini:setup
```

`/gemini:setup` checks Node, Gemini CLI, ACP support, and your auth state. If anything is missing it prints exact next steps.

Optional — turn on the stop-time review gate so a fresh adversarial review runs before each session ends:

```text
/gemini:setup --enable-review-gate
```

Disable later with `/gemini:setup --disable-review-gate`.

## Commands

| Command | What it does |
|---|---|
| `/gemini:setup` | Verify install + auth. Toggle the review gate. |
| `/gemini:review` | Run a code review on the local git diff (working tree or branch). |
| `/gemini:adversarial-review [focus]` | Same target as `/gemini:review`, but framed as a challenge: *should this ship?* Accepts free-form focus text. |
| `/gemini:rescue [task]` | Hand a substantial debugging or implementation task to Gemini. Default to write-capable; supports `--resume` to continue prior work. |
| `/gemini:status [job-id]` | Show active and recent jobs for this repo. |
| `/gemini:result <job-id>` | Print the stored final output for a finished job. |
| `/gemini:cancel [job-id]` | Cancel an active background job. |

All review/task commands accept `--wait` (foreground) or `--background`. If neither is set, Claude estimates the diff size and recommends one.

### Review targeting

- `--scope working-tree` (default when the working tree is dirty)
- `--scope branch` (default when working tree is clean — diffs against `origin/HEAD` or `main`/`master`)
- `--base <ref>` to pick a specific base for branch reviews

### Models

By default Gemini picks the right tier (`auto-gemini-3`). To override:

```text
/gemini:rescue --model flash investigate this flaky test
/gemini:rescue --model pro refactor this auth middleware
```

Aliases:
- `flash` → `gemini-3-flash-preview`
- `pro` → `gemini-3.1-pro-preview`

Or pass any concrete model id (`gemini-2.5-pro`, `gemini-3-flash-preview`, etc.).

### Approval modes

Gemini's ACP modes map to `--mode`:

| Mode | Behavior |
|---|---|
| `plan` | Read-only — Gemini may inspect but not edit |
| `default` | Prompts for approval on each edit |
| `auto_edit` | Auto-approves edits (default for `--write`) |
| `yolo` | Auto-approves all tool calls |

`/gemini:rescue` defaults to `--write` (auto_edit) unless you pass `--mode plan` or otherwise indicate a read-only intent.

## How it works

```
Claude Code
   │
   ▼
gemini-companion.mjs ──────┐
   │                       │
   ▼                       ▼
ACP broker ◄──── Unix socket ──── (multiple companion calls per session)
   │
   ▼
gemini --acp  (one warm subprocess per Claude session)
   │
   ▼
Gemini API / OAuth
```

- **One ACP runtime per session.** First call spawns `gemini --acp`, registers a Unix socket broker (`/tmp/gxc-*`), and writes `broker.json`. Later calls reuse the same warm subprocess. Saves the 1-2s cold-start on every command.
- **Stop hook gate (optional).** When enabled, Claude's `Stop` event runs an adversarial review of the previous turn. Gemini returns `ALLOW: <reason>` or `BLOCK: <reason>` — the latter blocks Claude from finalizing the turn until you fix the flagged issue.
- **Session lifecycle hooks.** On `SessionStart` we stamp `GEMINI_COMPANION_SESSION_ID` so jobs are scoped to one Claude session. On `SessionEnd` we shut down the broker, kill any lingering background tasks, and clean up the broker socket.
- **Job state.** Persisted under `$CLAUDE_PLUGIN_DATA/state/<workspace-slug>-<hash>/` (or `/tmp/gemini-companion/...` if `CLAUDE_PLUGIN_DATA` isn't set). One JSON file per job plus a `.log` of progress events.

## Architecture parity with codex-plugin-cc

This is a 1:1 port of the OpenAI plugin's surface area. Internals adapted to Gemini's protocol:

| codex-plugin-cc | gemini-plugin-cc | Notes |
|---|---|---|
| `codex app-server` JSON-RPC | `gemini --acp` JSON-RPC | Same shape, different method names |
| `thread/start` | `session/new` | |
| `thread/resume` | `session/load` | |
| `turn/start` | `session/prompt` | |
| `turn/interrupt` | `session/cancel` | |
| `item/started` notifications | `session/update` notifications | Driven by `update.sessionUpdate` discriminator |
| `review/start` (built-in reviewer) | Prompt-driven review with structured output schema | Gemini ACP has no native reviewer; we use the same schema-constrained prompt approach as `/codex:adversarial-review` |
| Sandbox `read-only`/`workspace-write`/`danger-full-access` | ACP modes `plan`/`auto_edit`/`yolo` | |
| Model alias `spark` | Model aliases `flash`, `pro` | |

Everything else — job state, render layer, git context collection, broker pattern, hooks, status/result/cancel — is preserved verbatim.

## Layout

```
gemini-plugin-cc/
├── .claude-plugin/
│   └── marketplace.json
└── plugins/gemini/
    ├── .claude-plugin/plugin.json
    ├── agents/gemini-rescue.md
    ├── commands/{setup,review,adversarial-review,rescue,status,result,cancel}.md
    ├── hooks/hooks.json
    ├── prompts/{native-review,adversarial-review,stop-review-gate}.md
    ├── schemas/review-output.schema.json
    ├── scripts/
    │   ├── gemini-companion.mjs        # entry point
    │   ├── acp-broker.mjs              # broker daemon
    │   ├── session-lifecycle-hook.mjs  # SessionStart/SessionEnd hook
    │   ├── stop-review-gate-hook.mjs   # Stop hook
    │   └── lib/                        # acp-client, gemini, state, render, git, etc.
    └── skills/
        ├── gemini-cli-runtime/         # internal contract for the rescue subagent
        ├── gemini-result-handling/     # how to present Gemini output
        └── gemini-prompting/           # prompt blocks, recipes, antipatterns
```

## License

MIT. See [LICENSE](LICENSE).

## Credits

- [openai/codex-plugin-cc](https://github.com/openai/codex-plugin-cc) — the original plugin this was modeled on.
- [Gemini CLI](https://github.com/google-gemini/gemini-cli) — the underlying agent runtime.
- [Agent Client Protocol](https://agentclientprotocol.com/) — the open JSON-RPC spec ACP implements.
