# Local Auditor (`local-auditor`)

[![npm version](https://img.shields.io/npm/v/local-auditor.svg)](https://www.npmjs.com/package/local-auditor)
[![CI](https://github.com/efelances/local-auditor/actions/workflows/ci.yml/badge.svg)](https://github.com/efelances/local-auditor/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node >= 22.5](https://img.shields.io/badge/node-%3E%3D22.5.0-brightgreen.svg)](https://nodejs.org)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-success.svg)](./package.json)

> **100% offline AI coding agent cost, token, and waste auditor** for **Claude Code**, **OpenAI Codex CLI**, **Cursor**, **Aider**, and **OpenCode**.

Developers switch across multiple AI coding agents on the same repositories, and each agent logs transcripts, tool calls, and token usage in its own local format (JSONL files, SQLite databases, or markdown histories). **`local-auditor`** discovers those local logs on your machine, normalizes them into a unified schema, computes API-equivalent costs offline, detects expensive waste & loop patterns, and gives you both a scriptable CLI and a local-only (`127.0.0.1`) web dashboard.

![Local Auditor Overview Dashboard](https://raw.githubusercontent.com/efelances/local-auditor/main/docs/assets/dashboard-overview.png)

---

## Quickstart (60 Seconds, Zero Setup)

Try it immediately with the built-in deterministic 14-day demo dataset — even if you have no local agent logs yet:

```bash
# Terminal summary + top waste findings
npx local-auditor --demo

# Launch the interactive offline web dashboard at http://127.0.0.1:4747
npx local-auditor ui --demo
```

Or run directly from this GitHub repository:

```bash
git clone https://github.com/efelances/local-auditor.git
cd local-auditor
npm install && npm run build
node dist/cli/index.js ui --demo
```

Audit your own local agent sessions:

```bash
# Scan local Claude Code, Codex CLI, Cursor, Aider, and OpenCode logs
npx local-auditor

# Detailed waste & loop audit report
npx local-auditor audit

# Open the web dashboard for your real logs
npx local-auditor ui
```

**Requirements:** Node.js `>= 22.5.0` (uses built-in `node:sqlite` with zero native C++ addons or `node-gyp` build steps).

---

## Privacy & Offline Guarantee

- **100% Offline, 0 Network Requests:** `local-auditor` makes zero outbound HTTP requests, zero telemetry calls, and loads zero external fonts, analytics, or CDN scripts in its web UI.
- **Hardened Local-Only Server:** `local-auditor ui` binds strictly to `127.0.0.1`, validates `Host` (`127.0.0.1` / `localhost`) to prevent DNS rebinding, blocks cross-site `Origin` / `Sec-Fetch-Site` CSRF requests, and serves strict `Content-Security-Policy` + `X-Frame-Options: DENY` headers. See [SECURITY.md](./SECURITY.md) for the full threat model.
- **Read-Only Log Access:** Agent logs are never modified. If Cursor holds a write lock on `state.vscdb`, `local-auditor` copies the SQLite database to a `0700`/`0600` temporary directory, reads it, and cleans up immediately (and on exit).
- **One-Click Privacy Mode (`--redact`):** Masks `projectPath` (`[project-1]`), `projectName` (`project-<hash>`), `ToolCall.target`, `Turn.promptPreview` (`[redacted]`), path-bearing IDs, home/non-home paths, and common leaked secrets (API keys, JWTs, GitHub/AWS tokens, DB passwords, PEM blocks) across CLI, JSON, and UI outputs.

---

## Supported Agents & Accuracy Transparency

`local-auditor` never conflates heuristic character estimates with provider-reported token counts. Every turn and session is explicitly tagged as `exact` or `estimated`:

| Agent | Parser ID | Local Storage Discovered | Token Accuracy | Status |
|---|---|---|---|---|
| **Claude Code** | `claude-code` | `~/.claude/projects/**/*.jsonl` (incl. `subagents/*.jsonl`, `CLAUDE_CONFIG_DIR`) | `exact` (provider usage) | Supported (v1) |
| **OpenAI Codex CLI** | `codex` | `~/.codex/sessions/**/rollout-*.jsonl` (`CODEX_HOME`) | `exact` (provider usage, deduplicated) | Supported (v1) |
| **Cursor** | `cursor` | `Cursor/User/globalStorage/state.vscdb` (`node:sqlite`) | `exact` or `estimated` (falls back to `chars/4` when `tokenCount` is zeroed) | Supported (v1) |
| **Aider** | `aider` | `.aider.chat.history.md` (preferred) / `.aider.analytics.jsonl` via `--scan-dir` & `cwd` | `exact` (inline token lines) or `estimated` (`chars/4`) | Supported (v1) |
| **OpenCode** | `opencode` | `storage/session/**/*.json` plus `storage/message` and `storage/part` (`XDG_DATA_HOME`, `~/Library/Application Support/opencode`, `%APPDATA%\\opencode`) | `exact` (provider usage) or `estimated` (`chars/4` when a message has no counts) | Supported (v1) |
| **Gemini CLI / Windsurf / Copilot** | — | Community PRs welcome! See [CONTRIBUTING.md](./CONTRIBUTING.md) | — | Roadmap |

---

## Waste & Loop Audit Rules

Every session is evaluated deterministically across 4 rules, ranked by `estimatedWastedUsd`:

1. **`repeated-file-read`** — Flags when the same file is read `>= 3` times in a session without an intervening `edit` or `write` on that file.
2. **`retry-loop`** — Flags `>= 3` consecutive failing tool calls (`status === 'error'`) or the same `(normalizedAction, target)` repeated `>= 3` times within a 5-turn sliding window.
3. **`context-bloat`** — Flags turns with `(input + cacheRead) >= 100,000` tokens that spike `>= 3×` above the session median context or stall for `>= 5` consecutive high-cache-read, low-output turns.
4. **`expensive-turn`** — Flags high-spend inference turns (`costUsd >= $0.50` or `>= 50,000` tokens) that produce `< 300` output tokens and zero `edit` / `write` calls.

---

## CLI Command Reference

```text
local-auditor [command] [options]
```

### Commands

| Command | Description |
|---|---|
| `summary` *(default)* | Overview of sessions, turns, exact vs. estimated split, spend by Agent / Project / Model, daily trend, and top findings |
| `audit` | Ranked list of `AuditFinding` items with wasted tokens/USD, turn indices, evidence summary, and fix recommendations |
| `sessions` | List audited sessions (`--sort cost\|date\|tokens\|findings`, `--limit <n>`) |
| `ui` | Start the offline local web dashboard (`--port 4747`, `--no-open`) |
| `parsers` | Inspect registered parsers, default OS paths, discovered file counts, and parser warnings |

### Global Flags

| Flag | Description |
|---|---|
| `--demo` | Use the built-in deterministic 14-day synthetic dataset |
| `--agent <csv>` | Filter by agent IDs (repeatable or comma-separated, e.g. `--agent claude-code,cursor`) |
| `--project <substr>` | Case-insensitive substring filter on project name or path |
| `--since <7d\|30d\|YYYY-MM-DD>` | Lower bound on session start date |
| `--until <YYYY-MM-DD>` | Upper bound on session start date |
| `--scan-dir <path>` | Repeatable extra root directory to scan (for repo-local logs like Aider) |
| `--pricing <file>` | Path to custom pricing JSON override (auto-loads `~/.config/local-auditor/pricing.json` or `%APPDATA%\local-auditor\pricing.json` if present) |
| `--json` | Emit machine-readable JSON on stdout |
| `--redact` | Enable Privacy Mode masking for CLI, JSON, and UI outputs |
| `--no-cache` | Bypass reading/writing the local incremental parse cache |
| `-h`, `--help` | Show CLI help |
| `-v`, `--version` | Show package version |

---

## Embedded Web Dashboard (`local-auditor ui`)

The web dashboard is prebuilt into `dist/web/` and served directly from the Node.js HTTP server on `http://127.0.0.1:4747`:

![Local Auditor Waste & Loops Detection](https://raw.githubusercontent.com/efelances/local-auditor/main/docs/assets/dashboard-waste.png)

- **Simple & Advanced View Modes:** Starts in a calm **Simple** view (Total Spend, Potential Savings, Top Project, Daily Spend, and Top Issues), with a one-click **Advanced** toggle in the header for full token splits (`in`/`out`/`cacheR`/`cacheW`), model breakdowns, exact/estimated accounting bars, and parser diagnostics.
- **Overview:** KPI cards, exact vs. estimated accounting bar, interactive daily stacked SVG chart, and clickable breakdown tables by Agent, Project, and Model.
- **Waste & Loops:** Filterable feed of `AuditFinding` cards by rule and severity, with one-click **Inspect Turn →** deep-linking straight to the offending turn.
- **Sessions:** Searchable, server-sortable session table with subagent tags, accuracy badges, cost source indicators, and finding counts.
- **Session Inspector:** Turn-by-turn token waterfall (`input` / `cacheRead` / `cacheWrite` / `output`), expandable tool-call timeline with highlighted error snippets, inline finding badges, and prompt previews.
- **Global Controls:** **Simple / Advanced** mode switch, Date range (`7d`, `30d`, `All`), Agent multi-select, Project dropdown, **Privacy Mode** (`?redact=1`) toggle, **Rescan** button (`POST /api/rescan`), and **DEMO MODE** banner.

---

## Development

```bash
npm install
npm run typecheck   # Typechecks both backend (tsconfig.json) and web (web/tsconfig.json)
npm run build       # Builds dist/cli/ and dist/web/
npm test            # Runs all Vitest suites including parser contract & offline web tests
```

## License

[MIT](./LICENSE)
