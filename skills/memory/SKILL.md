---
name: memory
description: Save durable project decisions, recurring corrections and branch milestones in Memmark, reconcile concurrent edits, and repair interrupted saves.
---

Use the `global index`, `project index` and `Branch note` paths supplied by the SessionStart snapshot. Run `status` only after a branch checkout, when the snapshot is missing, or when a path is uncertain. Its `globalIndex`, `projectIndex` and `branchNote` fields give absolute paths. A null field means that scope is unavailable. Resolve links relative to their containing index.

A project's decision to keep a previous API response on failure because customers work offline belongs in a project card. A variable-name typo that was fixed in source needs no card. A long-running branch with one remaining multiplayer acceptance check can update its existing branch note. Keep private information and credentials out of all notes.

1. Search the local index and topic first. Use user for personal preferences, feedback for recurring corrections, project for decisions and handoffs, or reference for a durable pointer. Put name, description and type in YAML frontmatter. For feedback or project, include the conclusion, why it matters and how to apply it.
2. Once the card write succeeds, add or update one line in the adjacent MEMORY.md using `- [Title](card.md) — actionable summary`. Link child indexes from their parent. Preserve all unrelated lines and use old-text-checked edits. When multiple agents write concurrently, use the same authorized Memmark save command. It checks the previous card SHA-256, writes the card first and merges index entries under a store lock.

If the card succeeds and its index fails, say which card exists and which index still needs repair. Read the current files, use doctor to locate orphans and repair only the missing link. Retry a shared save with the same content after checking the current revision. Report a successful save only after both steps complete. With no durable change, finish without a memory status message.

Use resolve and link for a verified project identity, and reconcile competing materialized slots before linking. Archive a completed branch only after its outstanding decisions and checks have a home. Correct a stale fact at its source and update its pointer. On an explicit forget request, remove the relevant content and repair links within the session's permissions.

