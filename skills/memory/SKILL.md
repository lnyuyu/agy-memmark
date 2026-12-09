---
name: memory
description: Find and save project decisions and branch milestones, repair interrupted saves, and review memory on request.
---

Use the `global index`, `project index` and `Branch note` paths from the SessionStart snapshot. Resolve links relative to their containing index.

To run the CLI, resolve `../../dist/cli.mjs` from the directory containing this installed `SKILL.md`. If that path is unavailable, run `agy plugin list --json` and use `dist/cli.mjs` under the enabled `agy-memmark` entry's `path`. Run `node "<absolute-cli>"` with the arguments below. Use the actual project's absolute workspace path.

| Arguments | When to use |
| --- | --- |
| `status "<workspace>"` | A snapshot is missing, the branch changed, or a path is uncertain. Read `globalIndex`, `projectIndex` and `branchNote`. A null field means that scope is unavailable. |
| `search "words" "<workspace>"` | Locate a decision by wording. Open the returned path relative to the store root and read around its line number. Use `--include-archive` or `--include-claude-import` when that history is relevant. |
| `save "<workspace>"` | For concurrent writers, missing parent index links, or project binding during a save. Pipe one JSON object on stdin with `scope`, `card`, `title`, `summary`, `content` and `expected` (previous card byte SHA-256 or `"new"`). All concurrent writers must use this command to share its lock. |
| `doctor` | Check index links, orphan cards, topic metadata and capacity. Run from the project workspace to include its current branch in the startup budget. |
| `link SLOT "<workspace>"` | Bind an existing project slot after another authorized tool wrote the files. Verify the slot with `resolve "<workspace>"` and reconcile competing slots first. |

A project's decision to keep a previous API response on failure because customers work offline, or an intentional config guard that looks broken without context, belongs in a project card. A variable-name typo fixed in source or an in-progress draft needs no card. Save settled milestones when confirmed rather than waiting for session end. A long-running branch with one remaining multiplayer acceptance check can update its existing branch note. Keep private information and credentials out of all notes.

1. Search the local index and topic first. For a single writer, use the host's native `read_file`, `write_file` and `edit_file` (avoid third-party MCP edit tools so native hooks run). Use `user` for personal preferences, `feedback` for recurring corrections, `project` for decisions and handoffs, or `reference` for a durable pointer. Put `name`, `description` and `type` in YAML frontmatter. For `feedback` or `project`, include the conclusion, why it matters, when it applies, and (when relevant) the source file/commit or what earlier decision it replaces.
2. Once the card write succeeds, add or update one line in the adjacent MEMORY.md using `- [Title](card.md) — actionable summary`. Link child indexes from their parent. Preserve unrelated lines and use old-text-checked edits. CLI writes require permission for the target paths. A denied file operation must not be retried through the CLI.

If the card succeeds and its index fails, say which card exists and which index still needs repair. Read the current files, use doctor to locate orphans and repair only the missing link. Retry a shared save with the same content after checking the current revision. Report a successful save only after both steps complete. With no durable change, finish without a memory status message.

Archive a completed branch only after its outstanding decisions and checks have a home. Correct a stale fact at its source and update its pointer. On an explicit forget request, remove the relevant content and repair links within the session's permissions.

## Reviewing memory on request

When the user asks to tidy memory, search the relevant scope and read the original cards. List duplicates, conflicting decisions and potentially outdated facts with their paths. For each proposed edit, identify the card to keep and explain what would change. Check the scope, date and evidence before treating a difference as a conflict. Leave unresolved cases open for the user.

After the user confirms the edits, use the usual editing or shared save workflow above. Preserve attribution, why the decision changed and when the earlier choice still applies. When available, cite an absolute date (`YYYY-MM-DD`), a file or symbol, or a commit or PR in the body. Update incoming links before removing a superseded card. Run `doctor` and resolve broken links or orphans introduced by the edits.

