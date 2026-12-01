import fs from "node:fs/promises";
import path from "node:path";
import { exists, projectDir, within } from "./store.js";
import {
  locked,
  readRegistry,
  recordIdentity,
  replace,
  resolve,
} from "./registry.js";
import { direct, ensureFolderEntry, entryTarget, privateDir } from "./save.js";

const folder = "claude-import";
const encodePath = (name: string) =>
  name
    .split("/")
    .map((part) =>
      encodeURIComponent(part).replace(
        /[()]/g,
        (c) => "%" + c.charCodeAt(0).toString(16),
      ),
    )
    .join("/");

export async function importClaude(
  root: string,
  cwd: string,
  from: string,
  apply: boolean,
) {
  const source = await fs.realpath(from);
  if (
    !(await fs.lstat(from)).isDirectory() ||
    within(source, root) ||
    within(root, source)
  )
    throw Error("Choose a separate, direct source directory");
  const initial = await resolve(root, cwd);
  if (!initial.slot || !initial.identity)
    throw Error("Import needs a unique project workspace");
  const dir = projectDir(root, initial.slot);
  const target = path.join(dir, folder);
  const cards = new Map<string, Buffer>();
  const issues: string[] = [],
    skipped: string[] = [];
  const spellings = new Set<string>();
  let bytes = 0,
    entries = 0;
  async function visit(relative: string) {
    for await (const item of await fs.opendir(path.join(source, relative))) {
      if (++entries > 4096) throw Error("Source exceeds 4096 entries");
      const name = relative ? relative + "/" + item.name : item.name;
      // Windows Node 20 Dirent classifies junctions as directories.
      const src = path.join(source, name);
      const st = await fs.lstat(src);
      if (
        item.name.startsWith(".") ||
        (!relative && /^(?:team|team-memory)$/i.test(item.name)) ||
        st.isSymbolicLink() ||
        (!st.isDirectory() && (!st.isFile() || !/\.md$/i.test(name)))
      ) {
        skipped.push(name);
        continue;
      }
      if (
        /[\x00-\x1f<>:"\\|?*]/.test(item.name) ||
        /[. ]$/.test(item.name) ||
        /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i.test(item.name)
      ) {
        issues.push("Nonportable name: " + name);
        continue;
      }
      const folded = name.normalize("NFC").toLowerCase();
      if (spellings.has(folded)) {
        issues.push("Name collision: " + name);
        continue;
      }
      spellings.add(folded);
      if (st.isDirectory()) {
        await visit(name);
        continue;
      }
      if (!st.isFile() || st.nlink !== 1 || st.size > 2 * 1024 * 1024) {
        skipped.push(name);
        continue;
      }
      bytes += st.size;
      if (bytes > 16 * 1024 * 1024) throw Error("Import exceeds 16 MiB");
      const data = await fs.readFile(src);
      try {
        new TextDecoder("utf-8", { fatal: true }).decode(data);
      } catch {
        issues.push("Invalid UTF-8: " + name);
        continue;
      }
      if (data.includes(0)) {
        issues.push("Binary file: " + name);
        continue;
      }
      cards.set(name, data);
    }
  }
  await visit("");
  // Never traverse Markdown links to discover additional source files.
  for (const [name, data] of cards) {
    for (const match of data
      .toString("utf8")
      .matchAll(/\[(?:\\.|[^\]\\\n])*\]\((<[^>\n]+>|[^)\n]+)\)/g)) {
      const raw = match[1].replace(/^<|>$/g, "").split("#")[0];
      if (!raw || /^https?:\/\//i.test(raw)) continue;
      let ref: string;
      try {
        ref = decodeURIComponent(raw);
      } catch {
        issues.push("Invalid link encoding in " + name);
        continue;
      }
      const dest = path.posix.join(path.posix.dirname(name), ref);
      if (
        /^[a-z][a-z\d+.-]*:|^[\\/]|\\/i.test(ref) ||
        dest === ".." ||
        dest.startsWith("../") ||
        (path.posix.basename(name) === "MEMORY.md" && !cards.has(dest))
      )
        issues.push("Unresolved or external file reference in " + name);
    }
  }
  async function plan() {
    const conflicts = [...issues],
      pending: string[] = [];
    let identical = 0;
    for (const [name, content] of cards) {
      let dest: string;
      try {
        dest = await direct(root, target, path.join(target, "notes", name));
      } catch {
        conflicts.push("Unsafe or incompatible destination: " + name);
        continue;
      }
      if (!(await exists(dest))) pending.push(name);
      else if ((await fs.readFile(dest)).equals(content)) identical++;
      else conflicts.push("Different destination: " + name);
    }
    return {
      source,
      workspace: initial.identity!.workspace,
      slot: initial.slot,
      target,
      files: cards.size,
      identical,
      pending,
      skipped,
      conflicts,
    };
  }
  if (!apply) return plan();
  // Preflight before making even a lock or an empty directory.
  const preview = await plan();
  if (preview.conflicts.length)
    throw Error("Import conflicts; review the preview");
  if (!cards.size) return { ...preview, copied: 0 };
  await privateDir(root);
  return locked(root, async () => {
    const current = await resolve(root, cwd);
    if (!current.identity || current.slot !== initial.slot)
      throw Error("Workspace identity changed");
    const report = await plan();
    if (report.conflicts.length)
      throw Error("Import conflicts; review the preview");
    const index = await direct(root, target, path.join(target, "MEMORY.md"));
    const parentIndex = await direct(root, dir, path.join(dir, "MEMORY.md"));
    const original = (await exists(index))
      ? await fs.readFile(index, "utf8")
      : "";
    const indexed = new Set(original.split(/\r?\n/).map(entryTarget));
    const rows = [...cards.keys()].sort().flatMap((name) => {
      const ref = "notes/" + encodePath(name);
      if (indexed.has(ref)) return [];
      return ["- [" + name.replace(/[\[\]\\]/g, "\\$&") + "](" + ref + ")"];
    });
    for (const name of report.pending) {
      const dest = path.join(target, "notes", name);
      await privateDir(path.dirname(dest));
      await replace(dest, cards.get(name)!, true);
    }
    if (rows.length)
      await replace(
        index,
        original +
          (original && !original.endsWith("\n") ? "\n" : "") +
          rows.join("\n") +
          "\n",
      );
    await ensureFolderEntry(
      root,
      dir,
      parentIndex,
      folder,
      "Imported Claude Code project notes.",
    );
    await recordIdentity(
      root,
      await readRegistry(root),
      current.slot,
      current.identity,
    );
    return { ...report, copied: report.pending.length };
  });
}
