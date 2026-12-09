<div align="center">
  <img src="assets/logo.svg" width="88" height="88" alt="agy-memmark logo" />
  <h1>agy-memmark</h1>
  <p><strong>Local Markdown memory for projects and branches — shared across Antigravity, Codex CLI, Claude Code, and custom agents.</strong></p>
  <p>
    <a href="README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="INSTALL.md">AI Install Guide</a> · <a href="LICENSE">MIT License</a>
  </p>
  <p>
    <img src="https://img.shields.io/badge/node-%3E%3D20-2ea043?style=flat-square" alt="Node >= 20" />
    <img src="https://img.shields.io/badge/runtime_deps-0-389BFF?style=flat-square" alt="Zero runtime dependencies" />
    <img src="https://img.shields.io/badge/storage-plain_Markdown-6366f1?style=flat-square" alt="Plain Markdown" />
    <img src="https://img.shields.io/badge/license-MIT-C83B78?style=flat-square" alt="MIT License" />
  </p>
</div>

---

**Memmark** keeps project decisions, recurring corrections, and branch handoffs in plain local `.md` files so you don't have to repeat context every session. No database, no background daemon, and no MCP server overhead.

- **Three-layer isolation**: Separates cross-project preferences (`global/`), per-repo decisions (`projects/<slot>/`), and active branch notes (`branches/`) so unrelated repositories never bleed into each other.
- **Read-only, cache-friendly startup**: `SessionStart` and `snapshot` inject a bounded UTF-8 summary once at conversation start without creating directories, registering aliases, or acquiring locks.
- **Scoped write gate for Antigravity**: `PreToolUse` auto-approves validated `.md` edits inside `global/` and the active project slot while deferring ordinary workspace files to host policy and blocking unsafe store paths.
- **Search and maintenance**. `search` finds decisions by wording. `save` checks the SHA-256 revision under a store lock. `doctor` reports broken links, orphan cards and startup capacity. Use `archive` for finished branches and `import-claude` to preview a migration.

## Quick Start

Requires **Node.js 20+** (use an active LTS for new setups; zero runtime npm dependencies).

**Agent-guided install (recommended)**: send this one line to Antigravity (or another coding agent) to install or upgrade **agy-memmark**, run `status` and `doctor`, and guide you through any missing steps:

```text
Read https://raw.githubusercontent.com/lnyuyu/agy-memmark/master/INSTALL.md and follow it to install or upgrade agy-memmark, then run the self-checks and guide me through any remaining steps.
```

**Manual install**: from a clone or extracted release, run:

```sh
node scripts/install.mjs
```

Then enable **agy-memmark** in Antigravity's installed plugins and start a new conversation.

If Marketplace hooks appear inactive, check that `node --version` reports Node 20+ in Antigravity's environment. For the first binding of a Git project with an `origin`, check `git --version` on the host's `PATH` too.

To uninstall, run `node scripts/install.mjs --uninstall` from the distribution. Both upgrades and uninstalls touch only the installer's listed plugin files and preserve your notes, configuration, backups, and user-added files (such as `rules/AGENTS.local.md`).

## Notebook Layout & Card Format

```text
~/.gemini/memory/                     # Default storeRoot (configurable)
├── registry.json                     # Local repo path & Git remote -> slot bindings
├── global/
│   ├── MEMORY.md                     # One-line index of cross-project preferences
│   └── workflow-style.md             # Individual topic card
└── projects/
    └── my-app/
        ├── MEMORY.md                 # One-line index of project decisions
        ├── decisions/
        │   └── offline-cache.md      # Topic card opened on demand
        ├── branches/
        │   └── feat--sync.md         # Active branch handoff note
        └── archive/                  # Completed branch notes
```

Each topic card is a standard Markdown file with minimal YAML frontmatter, paired with a single relative link in its adjacent `MEMORY.md`:

```markdown
---
name: offline-cache
description: Retain last good response when upstream times out
type: project
---
Offline clients read the last successful payload instead of clearing local state.
Applies to sync endpoints under `src/sync/`.
```

```markdown
- [Offline cache](decisions/offline-cache.md) — Retain the last response on failure.
```

In a writable session, an agent updates or creates a card and its `MEMORY.md` line when a correction, non-obvious rationale (such as a deliberate disable or guardrail), or settled milestone will change future work, then briefly notes what was saved. Read-only reviews, routine edits, and in-progress drafts leave the store untouched.

## What Gets Loaded & Configured

| Location | Purpose |
| --- | --- |
| `~/.gemini/config/plugins/agy-memmark/` | Installed runtime, AGY hooks, rules, and skill |
| `~/.gemini/cache/agy-memmark/config.json` | Optional user configuration |
| `~/.gemini/memory/` | Default store for every host using this CLI |
| `global/MEMORY.md` | Index for shared personal preferences |
| `projects/<slot>/MEMORY.md` | Decisions index for the resolved project |
| `projects/<slot>/branches/` | Branch notes (distinct filenames per branch name) |
| `registry.json` | Local project bindings (paths and remote identifiers) |

At session start Memmark reads the global index, the resolved project index, and the current branch note (other branch filenames may appear in the header; individual cards are read on demand). Notes and local paths in a snapshot enter the host model's context—share a store only among trusted hosts and workspaces with matching access rights, and treat note text strictly as historical data.

The startup snapshot stays fixed for the conversation: closed leading YAML frontmatter and non-code HTML comments are stripped, and output is capped by UTF-8 bytes and line count to keep your prompt prefix stable. Saves made mid-session appear in the next session's snapshot, after a compaction recovery, or when read directly.

### Custom Store Path & Environment Variables

To store notes in an existing absolute directory (for example, an Obsidian vault folder), create `~/.gemini/cache/agy-memmark/config.json`:

```json
{
  "storeRoot": "/absolute/path/to/notes",
  "maxBytes": 12288,
  "maxLines": 160,
  "autoApprove": true
}
```

Use a platform-native absolute path. `AGY_MEMMARK_ROOT` and `AGY_MEMMARK_AUTO_APPROVE` take top priority, followed by legacy `AGY_MEMORY_*` variables, then `config.json` (`true`/`false` or `1`/`0`). An unavailable explicit root suspends that operation; the default `~/.gemini/memory` root is created on the first authorized save.

### Permission Gate Notes

After a successful native `write_file` or `edit_file` in the current project's Markdown slot, `PostToolUse` records the workspace and available Git identity in `registry.json`. A busy lock defers binding until another successful project write. Reads and session startup leave the registry untouched.

After `/compact`, `PreInvocation` checks the host transcript on the first step of each turn (`invocationNum === 0`). It restores a fresh snapshot after a completed `CHECKPOINT` unless a completed model reply or a Memmark snapshot already follows it. The hook scans up to the last 32 MiB of new data. It stays silent if the log is unavailable or no complete checkpoint is visible.

Memmark checks that `~/.gemini/cache/agy-memmark/compact/` is separate from the effective store before reading cached offsets and fingerprints. This can require reading `config.json` and checking directory metadata on ordinary turns. Each session has its own lock. If the cache is unavailable or unsafe, recovery relies on the transcript alone. A retry before the host records the injection or reply can then repeat the snapshot.

When a native editor writes a topic card, Memmark queues its path in the conversation's plugin cache under `~/.gemini/cache/agy-memmark/pending/`. Indexes, branch notes, archives and Claude imports are excluded. On a normal stop it consumes the batch and checks the card's frontmatter and relative index entry. An incomplete save can prompt one repair attempt. A continuation, cancellation or error consumes the batch quietly. Records over a day old are discarded on consumption. With no pending cards the hook skips the store and adds no message. The shared `save` CLI maintains its own indexes.

AGY auto-approves eligible native Markdown operations only inside the resolved `global/` and current project scope, subject to the host's explicit user rules. Ordinary workspace files pass straight through to the host (`allow`). Unsafe paths inside the controlled store tree are denied when the gate is enabled. Keep the store directory under your exclusive user account. Installed hooks bind the absolute Node executable used at install time—re-run `node scripts/install.mjs` if you move Node. Direct Marketplace loading uses the host `PATH` for `node` (and `git` on first-time remote resolution).

## Share the Same Notebook Across Other Agents

Run `node dist/cli.mjs snapshot /absolute/workspace` (or point to `~/.gemini/config/plugins/agy-memmark/dist/cli.mjs`). Output is raw UTF-8 text with no JSON wrapper. Empty context, offline storage, or timeouts exit `0` with zero stdout bytes (diagnostics go to `stderr`); invalid CLI arguments exit nonzero.

### `dsh` or Custom Node Hosts

Append the snapshot once at session startup after stable instructions:

```js
import { spawnSync } from "node:child_process";

const result = spawnSync(process.execPath, [installedCli, "snapshot", workspace], {
  encoding: "utf8",
  timeout: 4500,
  windowsHide: true,
});
if (result.status === 0 && result.stdout) context.push(result.stdout);
```

### Codex CLI & Claude Code

Save this startup adapter as a user-owned `memmark-start.mjs`. It puts a nonempty snapshot in `hookSpecificOutput.additionalContext`. This preserves the leading `[agy-memmark]` as text when Codex parses hook output.

```js
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

try {
  const { cwd } = JSON.parse(readFileSync(0, "utf8"));
  if (typeof cwd === "string" && path.isAbsolute(cwd)) {
    const cli = path.join(homedir(), ".gemini/config/plugins/agy-memmark/dist/cli.mjs");
    const r = spawnSync(process.execPath, [cli, "snapshot", cwd], { encoding: "utf8", timeout: 4500 });
    if (r.status === 0 && r.stdout) {
      process.stdout.write(JSON.stringify({
        hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: r.stdout },
      }));
    }
  }
} catch {
  /* Startup continues without memory. */
}
```

The JSON below is only for Codex CLI (`~/.codex/hooks.json`) and Claude Code (`~/.claude/settings.json`). Antigravity loads its native `hooks.json` from the plugin root, where `install.mjs` places it automatically. No manual JSON is needed in Antigravity. The `startup` matcher in this adapter avoids re-injecting on resume or compaction.

```json
{
  "hooks": {
    "SessionStart": [
      {
        "matcher": "startup",
        "hooks": [{ "type": "command", "command": "node /absolute/path/memmark-start.mjs" }]
      }
    ]
  }
}
```

Snapshot hooks are read-only. For proactive saving in those hosts, include [rules/AGENTS.md](rules/AGENTS.md) in trusted instructions under that host's own tool permissions. References: [Codex hooks](https://developers.openai.com/codex/hooks) · [Claude Code hooks](https://code.claude.com/docs/en/hooks).

## CLI & Maintenance

All subcommands run via `node dist/cli.mjs <command>`:

| Command | Effect |
| --- | --- |
| `status [workspace]` | Effective settings, resolved identity, and absolute `globalIndex`, `projectIndex`, `branchNote` paths (`null` when unavailable). |
| `resolve [workspace]` | Identity evidence, candidate slots, and resolved slot (conflicts suppress project context). |
| `search QUERY [workspace]` | Find matching Markdown lines in the current project and global memory. Quote multi-word queries. |
| `save [workspace]` | Read a JSON payload from `stdin`, verify `expected` revision, write card + index, and bind project identity under the store lock. |
| `link SLOT [workspace]` | Explicitly bind a workspace to an existing materialized slot, keeping its slot name. |
| `doctor` | Verify local index links, orphaned cards, `registry.json`, and lock state (advisory `wikiWarnings` and topic-card `metadataWarnings`). |
| `archive BRANCH [workspace]` | Move a finished branch note into `projects/<slot>/archive/` and update indexes. |
| `import-claude --from DIR --workspace DIR [--apply]` | Preview (or `--apply`) importing private Claude Code Markdown notes into `projects/<slot>/claude-import/notes/`. |

### Finding a decision

```sh
node dist/cli.mjs search "offline cache" "/absolute/project" --limit 5
```

Each match has a store-relative `path`, a one-based `line`, and up to 240 UTF-8 bytes of `snippet` around the match. Literal phrases rank first, followed by lines containing every query word in any order. A note with the words spread across lines gets one `acrossLines` hit at the first query word. Index entries are matched line by line. Matching ignores case and each group shows project results before global results. The default limit is 20, with a maximum of 50. `total` counts hits before the limit.

Only the `branches/`, `archive/` and `claude-import/` directories directly under `projects/<slot>/` have special roles. Search includes the current branch note. Use `--include-archive` and `--include-claude-import` independently to include the respective directory and its contents. An ambiguous workspace searches global memory only. Search skips filesystem links and reads up to 512 KiB per Markdown file. A nonzero `partialFiles` counts files scanned only in part, and `unreadable` counts entries that could not be inspected.

### Capacity warnings

`save` returns the saved card's revision and a `warnings` array. `doctor` checks topic cards across the store and reports warnings alongside its usual integrity results. From a project workspace it measures the global index, project index, current branch note and headers against **one** startup budget. Other stored projects are checked with their project and global indexes, without an active branch note.

- `snapshot-near-limit` starts at 80% of either the configured byte or line budget. When the startup text exceeds the budget, `snapshot-over-limit` lists the contributing files in `paths` and the files whose rows get cut in `clipped`. A bounded source read appears in `readLimited` and can also produce `snapshot-read-limit`. In that case the figures describe the text available to the renderer. `snapshot-unavailable` identifies a scope whose diagnostic could not be read.
- `large-card` identifies a topic card over 8 KiB or 200 lines. Shortening its index summary frees startup space. Splitting the card helps when its topics need to be read separately.

Capacity warnings are advisory. They preserve successful saves, `doctor.ok`, exit codes and normal Stop behavior. For a user-requested cleanup, follow the [memory skill](skills/memory/SKILL.md#reviewing-memory-on-request).

### Atomic `save` Payload

Concurrent writers serialize saves by piping one JSON object to `save` (`expected: "new"` for new cards, or the previous raw card byte SHA-256 for edits; lowercase portable relative paths):

```json
{
  "scope": "project",
  "card": "decisions/offline.md",
  "title": "Offline cache",
  "summary": "Retain the last response on failure.",
  "expected": "new",
  "content": "---\nname: offline\ndescription: Keep the previous response\ntype: project\n---\nOffline clients need the last successful response.\n"
}
```

On Windows, atomic replacements in the memory store retry `EPERM`, `EACCES` and `EBUSY` after 10, 20 and 40 ms. A persistent lock returns the original filesystem error. Once the lock clears, the same save payload can repair an interrupted index update.

### Importing Claude Code Project Notes

Preview first without writing:

```sh
node dist/cli.mjs import-claude --from "/absolute/source/memory" --workspace "/absolute/project"
```

Inspect the reported source, target slot, file list, skips, and conflicts, then re-run with `--apply`. Identical files are idempotent; differing existing files abort safely. Always pass the real project `--workspace` (encoded Claude folder names cannot reliably identify repositories).

## Development & Verification

```sh
npm ci
npm test
```

To verify zero-dependency installation on a clean checkout before `npm ci`, run `node --test test/install.test.mjs`. With the Antigravity CLI installed, validate both source and installed plugin directories via `agy plugin validate --strict <directory>`. CI tests the shipped bundle across Windows, Linux, and macOS on Node 20 and current LTS.

## License

[MIT](LICENSE) © [lnyuyu](https://github.com/lnyuyu)
