import fs from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { type Config, exists, guarded, projectDir, safeName, storeRelative, topicScope } from "./store.js";
import { largeCard, snapshotWarnings } from "./capacity.js";
import {
  locked,
  readRegistry,
  recordIdentity,
  replace,
  resolve,
} from "./registry.js";

const digest = (data: Buffer | string) =>
  createHash("sha256").update(data).digest("hex");
export const privateDir = (dir: string) =>
  fs.mkdir(dir, { recursive: true, mode: 0o700 });

export async function direct(root: string, subtree: string, file: string) {
  if ((await guarded(root, subtree, file)) !== file)
    throw Error("Writing requires a direct path within the selected scope");
  return file;
}

export function entryTarget(line: string) {
  return /^\s*[-*]\s+\[(?:\\.|[^\]\\\n])*\]\(([^)\n]+)\)/.exec(line)?.[1];
}

async function updateEntry(
  root: string,
  scope: string,
  index: string,
  href: string,
  title: string,
  summary: string,
  keepExisting = false,
) {
  await direct(root, scope, index);
  const original = (await exists(index))
    ? await fs.readFile(index, "utf8")
    : "";
  const newline = original.includes("\r\n") ? "\r\n" : "\n";
  const entry = "- [" + title + "](" + href + ") — " + summary;
  const rows = original.split(/(?<=\n)/);
  const matches = rows.filter((line) => entryTarget(line) === href);
  if (matches.length > 1)
    throw Error("Duplicate index entries; reconcile before saving");
  if (matches.length && keepExisting) return;
  const updated = matches.length
    ? rows
        .map((line) =>
          line === matches[0]
            ? entry + (line.match(/\r?\n$/)?.[0] ?? "")
            : line,
        )
        .join("")
    : original +
      (original && !original.endsWith("\n") ? newline : "") +
      entry +
      newline;
  if (updated !== original) await replace(index, updated);
}

export async function save(
  c: Config,
  cwd: string,
  input: Record<string, unknown>,
) {
  const { root } = c;
  const { card, title, summary, content, expected, scope } = input;
  if (scope !== "project" && scope !== "global")
    throw Error("Choose project or global scope");
  if (
    typeof card !== "string" ||
    !card.endsWith(".md") ||
    !card.slice(0, -3).split("/").every(safeName)
  )
    throw Error("Use a relative lowercase Markdown card path");
  if (
    typeof title !== "string" ||
    !title.trim() ||
    /[\[\]\\\r\n]/.test(title) ||
    typeof summary !== "string" ||
    !summary.trim() ||
    /[\r\n]/.test(summary) ||
    typeof content !== "string" ||
    !content.trim() ||
    typeof expected !== "string" ||
    !/^(?:new|[a-f0-9]{64})$/.test(expected)
  )
    throw Error(
      "Expected a title, one-line summary, Markdown content and previous SHA-256 or new",
    );
  if (card.split("/").some((part) => part.toLowerCase() === "memory.md"))
    throw Error("Choose a card, not an index");
  await privateDir(root);
  const saved = await locked(root, async () => {
    const r = scope === "project" ? await resolve(root, cwd) : null;
    if (scope === "project" && !r?.slot) throw Error("No unique project slot");
    const dir = r ? projectDir(root, r.slot) : path.join(root, "global");
    const file = await direct(root, dir, path.join(dir, ...card.split("/")));
    const current = (await exists(file))
      ? digest(await fs.readFile(file))
      : "new";
    const revision = digest(content);
    if (current !== expected && current !== revision)
      throw Error("Card changed; reread before retrying");
    await privateDir(path.dirname(file));
    if (current !== revision) await replace(file, content, current === "new");
    let folder = path.dirname(file);
    await updateEntry(
      root,
      dir,
      path.join(folder, "MEMORY.md"),
      path.basename(file),
      title,
      summary,
    );
    while (folder !== dir) {
      const parent = path.dirname(folder);
      const name = path.basename(folder);
      const parentIndex = path.join(parent, "MEMORY.md");
      await ensureFolderEntry(root, dir, parentIndex, name, name + " notes.");
      folder = parent;
    }
    if (r?.identity)
      await recordIdentity(root, await readRegistry(root), r.slot, r.identity);
    return { file, revision };
  });
  const rel = storeRelative(root, saved.file);
  const cardWarning = await topicScope(root, rel) && largeCard(rel, content, Buffer.byteLength(content));
  const warnings = await snapshotWarnings(c, cwd);
  return { ...saved, warnings: cardWarning ? [...warnings, cardWarning] : warnings };
}

export async function ensureFolderEntry(
  root: string,
  dir: string,
  index: string,
  folder: string,
  summary: string,
) {
  await updateEntry(
    root,
    dir,
    index,
    folder + "/MEMORY.md",
    folder,
    summary,
    true,
  );
}
