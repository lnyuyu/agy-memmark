# Memmark — Local Markdown Memory

[简体中文](README.zh-CN.md)

From an extracted release or a clone, run:

```sh
node scripts/install.mjs
```

Requires Node.js 20 or later. Use a supported LTS for a new installation. The bundled CLI has no runtime npm dependencies. Enable **Memmark** in Antigravity’s installed plugins and open a new conversation. To uninstall, run `node scripts/install.mjs --uninstall` from the source distribution. It removes the listed plugin files and keeps your notes, configuration, backups and unrelated files.

Memmark keeps decisions you would otherwise have to explain again. In a writable session, a recurring correction, an architectural choice or a branch handoff can update an existing Markdown card and its index. A successful save gets a brief acknowledgment. Read-only reviews and routine changes leave the notebook alone.

## What gets loaded

| Location | Purpose |
| --- | --- |
| `~/.gemini/config/plugins/agy-memmark/` | Installed runtime, AGY hooks, rules and skill |
| `~/.gemini/cache/agy-memmark/config.json` | Optional user configuration |
| `~/.gemini/memory/` | Default store for every host using this CLI |
| `global/MEMORY.md` | Index for the user’s shared preferences |
| `projects/<slot>/MEMORY.md` | Decisions for the resolved project |
| `projects/<slot>/branches/` | Branch notes, with distinct filenames for different branch names |
| `registry.json` | Local project bindings, including paths and remote identifiers |

At session start Memmark reads the global and project indexes and the current branch note. Other branch names may appear in the header. Open individual cards as needed. Notes and local paths in a snapshot enter the host model’s context. Share a store only among trusted hosts and workspaces with the same access rights. Treat note text as historical data.

The startup snapshot stays fixed throughout a conversation. It removes closed leading YAML frontmatter and HTML comments outside code, and caps UTF-8 bytes and lines. This avoids repeatedly changing the prompt prefix. Provider cache hits still depend on the host and prompt. Subsequent saves become visible to a new snapshot or an explicit file read.

To choose an existing absolute store directory, create the configuration file above, for example:

```json
{"storeRoot":"/absolute/path/to/notes","maxBytes":12288,"maxLines":160,"autoApprove":true}
```

Use a platform-native absolute path. New `AGY_MEMMARK_ROOT` and `AGY_MEMMARK_AUTO_APPROVE` variables take priority, followed by their legacy `AGY_MEMORY_*` counterparts and the new configuration file. Flags accept true/false or 1/0. An unavailable explicit root suspends that operation. The default store can be created by the first authorized save. The installer leaves the old plugin and cache alone.

AGY automatically approves eligible native Markdown operations only within the resolved scope, subject to the host’s explicit permission rules. Ordinary files defer to the host. Unsafe paths in the controlled tree are denied when the gate is enabled. Keep the store under your exclusive control. Installed hooks use the installer’s absolute Node executable. Reinstall after moving Node. A direct Marketplace installation uses its host PATH for Node, and first-time Git identity resolution may require Git on that PATH.

## Using the same notebook from another agent

Run `node dist/cli.mjs snapshot /absolute/workspace` from this distribution, or use the absolute installed CLI path. Output is UTF-8 text with no JSON envelope. No readable context produces zero bytes. Startup also returns zero bytes and exits successfully on a storage failure or timeout, with diagnostics on stderr. Invalid arguments return a nonzero exit status. Neither this command nor AGY SessionStart creates a directory, registers an alias or acquires a lock.

**dsh or a custom Node host.** At startup, supply the actual workspace and append the result once, as historical context after stable instructions:

```js
import { spawnSync } from "node:child_process";
const result = spawnSync(process.execPath, [installedCli, "snapshot", workspace], {
  encoding: "utf8", timeout: 4500, windowsHide: true
});
if (result.status === 0 && result.stdout) context.push(result.stdout);
```

**Codex CLI and Claude Code.** Both support a SessionStart command. The following adapter reads the workspace from the event and forwards plain text. Save it as a user-owned `memmark-start.mjs`:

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
    if (r.status === 0) process.stdout.write(r.stdout);
  }
} catch { /* Startup continues without memory. */ }
```

Merge the following entry into `~/.codex/hooks.json` for Codex CLI or the `hooks` configuration in `~/.claude/settings.json` for Claude Code. Substitute your adapter and Node paths using the host shell’s quoting rules. A startup-only matcher avoids reinjecting on resume or compaction.

```json
{"hooks":{"SessionStart":[{"matcher":"startup","hooks":[{"type":"command","command":"node /absolute/path/memmark-start.mjs"}]}]}}
```

For proactive writing, include the [memory rules](rules/AGENTS.md) in that host’s trusted instructions and use its own tool permissions. Snapshot integration alone only reads. See the host-specific [Codex](https://developers.openai.com/codex/hooks) and [Claude Code](https://code.claude.com/docs/en/hooks) hook references.

## Saving and maintenance

Invoke commands as `node dist/cli.mjs <command>`:

| Command | Effect |
| --- | --- |
| `status [workspace]` | Effective settings, identity and absolute `globalIndex`, `projectIndex`, `branchNote` paths. Unavailable paths are null. |
| `resolve [workspace]` | Identity evidence, candidates and slot. A conflict suppresses project context. |
| `save [workspace]` | Read a JSON card from stdin, check its previous revision, update its index and record project identity under the store lock. |
| `link SLOT [workspace]` | Explicitly bind an existing materialized slot, retaining its name. |
| `doctor` | Check local index links, orphaned cards, registry and lock state. Wiki warnings are advisory. |
| `archive BRANCH [workspace]` | Move a completed branch note into the project archive and update its indexes. |

For concurrent writers, send one JSON object to `save`. Example stdin:

```json
{"scope":"project","card":"decisions/offline.md","title":"Offline cache","summary":"Retain the last response on failure.","expected":"new","content":"---\nname: offline\ndescription: Keep the previous response\ntype: project\n---\nOffline clients need the last successful response.\n"}
```

For an edit, use the SHA-256 of the previous card bytes as `expected`. The successful response includes the new revision. Use lowercase portable filenames. All participating writers must use this entry point for serialized saves. For a host-native edit, match the old text and reread on conflict. Never use a shell or CLI to bypass a denied write. If the card exists but its link is missing, reread the card and repair the index or retry the identical save. Inspect a leftover lock and active writers before recovery.

Preview a single **private project** memory directory from Claude Code:

```sh
node dist/cli.mjs import-claude --from "/absolute/source/memory" --workspace "/absolute/project"
```

Review the source, destination, files, skips and conflicts. Repeat with `--apply` to copy regular UTF-8 Markdown under `projects/<slot>/claude-import/notes/` and add one pointer to the parent index. Matching files can be retried; different existing content blocks the import. Choose the real project explicitly. Encoded source directory names cannot identify repositories reliably. Team memory requires a separate intentional source selection. Only import material all consumers are allowed to read.

## Contributing

Run `npm ci` and `npm test` to type-check, bundle and test. Run `node --test test/install.test.mjs` on the shipped distribution before installing development dependencies. With the AGY CLI, validate both the source and installed directory using `agy plugin validate --strict <directory>`. The CI matrix runs on Windows, Linux and macOS with Node 20 and the current LTS.

[MIT License](LICENSE) · [lnyuyu](https://github.com/lnyuyu)

