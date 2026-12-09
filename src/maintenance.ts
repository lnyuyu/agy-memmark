import fs from "node:fs/promises";
import path from "node:path";
import {
  type Config,
  exists,
  guarded,
  projectDir,
  safeName,
  within,
  small,
  storeRelative,
  topicScope,
} from "./store.js";
import { locked, replace, resolve, readRegistry } from "./registry.js";
import { branchFile } from "./identity.js";
import { entryTarget } from "./save.js";
import { missingMetadata } from "./audit.js";
import { largeCard, snapshotWarnings } from "./capacity.js";

const indexLink = /(\[(?:\\.|[^\]\\\n])+\]\()(<[^>\n]+>|[^)\n]+)\)/g;
const linkPath = (href: string) => href.replace(/^<|>$/g, "").split("#")[0];

export async function doctor(c: Config, cwd: string) {
  const { root } = c;
  const files = new Map<string, string>(),
    slots: string[] = [],
    errors: string[] = [],
    wiki: string[] = [],
    metadata: string[] = [];
  const cardWarnings: NonNullable<ReturnType<typeof largeCard>>[] = [];
  const edges = new Map<string, string[]>(),
    roots = new Set<string>(),
    stems = new Map<string, number>();
  async function visit(dir: string, sub: string) {
    if (!(await exists(dir))) return;
    await guarded(root, sub, dir);
    for await (const item of await fs.opendir(dir)) {
      const f = path.join(dir, item.name);
      const entry = await fs.lstat(f);
      if (entry.isSymbolicLink()) {
        errors.push("Inspect link: " + f);
        continue;
      }
      if (entry.isDirectory()) await visit(f, sub);
      else if (entry.isFile() && /\.md$/i.test(f)) {
        await guarded(root, sub, f);
        const data = await small(f, 2 * 1024 * 1024);
        if (data.more) errors.push("File exceeds doctor limit: " + f);
        const rel = storeRelative(root, f);
        if (await topicScope(root, rel)) {
          const missing = missingMetadata(data.text, data.more);
          if (missing.length) metadata.push(rel + " — " + missing.join(", "));
          const warning = largeCard(rel, data.text, entry.size, !data.more);
          if (warning) cardWarnings.push(warning);
        }
        files.set(f, data.text);
        const stem = path.basename(f, ".md");
        stems.set(stem, (stems.get(stem) ?? 0) + 1);
      }
    }
  }
  await readRegistry(root);
  if (await exists(path.join(root, ".registry.lock")))
    errors.push(
      "Registry lock present; verify no active writer before recovering it.",
    );
  const global = path.join(root, "global"),
    projects = path.join(root, "projects");
  const portal = path.join(root, "MEMORY.md");
  if (await exists(portal)) {
    const data = await small(
      await guarded(root, root, portal),
      2 * 1024 * 1024,
    );
    if (data.more) errors.push("Root index exceeds doctor limit");
    files.set(portal, data.text);
    roots.add(portal);
    stems.set("MEMORY", 1);
  }
  roots.add(path.join(global, "MEMORY.md"));
  await visit(global, global);
  if (await exists(projects)) {
    await guarded(root, projects, projects);
    for await (const entry of await fs.opendir(projects)) {
      if (
        !safeName(entry.name) ||
        !(await fs.lstat(path.join(projects, entry.name))).isDirectory()
      ) {
        errors.push("Unexpected project entry: " + entry.name);
        continue;
      }
      const dir = projectDir(root, entry.name);
      slots.push(entry.name);
      roots.add(path.join(dir, "MEMORY.md"));
      await visit(dir, dir);
    }
  }
  let links = 0;
  for (const [f, body] of files) {
    if (path.basename(f) === "MEMORY.md") {
      for (const m of body.matchAll(indexLink)) {
        links++;
        const raw = linkPath(m[2]);
        if (/^https?:\/\//i.test(raw)) continue;
        let ref: string;
        try {
          ref = decodeURIComponent(raw);
        } catch {
          errors.push("Invalid percent encoding: " + f + " -> " + raw);
          continue;
        }
        const target = path.resolve(path.dirname(f), ref || path.basename(f));
        if (!within(root, target) || !files.has(target))
          errors.push("Broken index: " + f + " -> " + ref);
        else {
          if (!edges.has(f)) edges.set(f, []);
          edges.get(f)!.push(target);
        }
      }
    }
    for (const m of body.matchAll(/\[\[([^\]\n]+)\]\]/g)) {
      const ref = m[1].split(/[|#]/)[0];
      if (!ref) continue;
      const found = ref.includes("/")
        ? files.has(path.resolve(root, ref.endsWith(".md") ? ref : ref + ".md"))
        : stems.get(ref.replace(/\.md$/, "")) === 1;
      if (!found) wiki.push(path.relative(root, f) + " -> " + ref);
    }
  }
  const reachable = new Set<string>();
  function follow(f: string) {
    if (reachable.has(f)) return;
    reachable.add(f);
    for (const next of edges.get(f) ?? []) follow(next);
  }
  for (const f of roots) follow(f);
  const orphans = [...files.keys()]
    .filter((f) => !reachable.has(f))
    .map((f) => path.relative(root, f));
  cardWarnings.sort((a, b) => a.path.localeCompare(b.path));
  return {
    ok: !errors.length && !orphans.length,
    files: files.size,
    indexLinks: links,
    errors,
    orphans,
    wikiWarnings: wiki.sort(),
    metadataWarnings: metadata.sort(),
    warnings: [...await snapshotWarnings(c, cwd, slots), ...cardWarnings],
  };
}

function appendIndexLine(text: string, line: string) {
  const newline = text.includes("\r\n") ? "\r\n" : "\n";
  return text + (text && !text.endsWith("\n") ? newline : "") + line + newline;
}

function relativeLinkTarget(folder: string, raw: string) {
  try {
    const ref = decodeURIComponent(raw);
    if (ref && !/^(?:[a-z][a-z\d+.-]*:|[\\/])/i.test(ref))
      return path.posix.join(folder, ref);
  } catch {
    // Leave malformed links for doctor to report.
  }
}

export async function archive(root: string, cwd: string, branch: string) {
  if (
    !branch ||
    /[\x00-\x1f]/.test(branch) ||
    ["main", "master"].includes(branch)
  )
    throw Error("Expected non-main branch");
  const r = await resolve(root, cwd);
  if (!r.slot || r.state !== "active") throw Error("No active project");
  const p = projectDir(root, r.slot),
    name = branchFile(branch);
  return locked(root, async () => {
    const base = await guarded(root, p, p);
    async function archivePath(...parts: string[]) {
      const actual = await guarded(root, p, path.join(p, ...parts));
      if (actual !== path.join(base, ...parts))
        throw Error("Archive requires direct files and directories");
      return actual;
    }
    const src = await archivePath("branches", name),
      dst = await archivePath("archive", name);
    const branchIndex = await archivePath("branches", "MEMORY.md"),
      archiveIndex = await archivePath("archive", "MEMORY.md");
    const parentIndex = await archivePath("MEMORY.md");
    const a = await exists(src),
      b = await exists(dst);
    if (!a && !b) throw Error("No branch note");
    await fs.mkdir(path.dirname(dst), { recursive: true, mode: 0o700 });
    if (a && !b) await replace(dst, await fs.readFile(src), true);
    if (a && !(await fs.readFile(src)).equals(await fs.readFile(dst)))
      throw Error("Different archive already exists");
    async function readIndex(file: string) {
      return (await exists(file)) ? fs.readFile(file, "utf8") : "";
    }
    function ownsNote(line: string, folder: string) {
      const href = entryTarget(line);
      return href !== undefined &&
        relativeLinkTarget(folder, linkPath(href)) === folder + "/" + name;
    }
    function relocateLinks(line: string, from: string, to = from) {
      if (!entryTarget(line)) return line;
      return line.replace(indexLink, (link, label: string, href: string) => {
        const raw = linkPath(href);
        const target = relativeLinkTarget(from, raw);
        if (!target) return link;
        const moved = target === "branches/" + name;
        if (!moved && from === to) return link;
        const relative = moved
          ? path.posix.relative(to, "archive/" + name)
          : path.posix.join(path.posix.relative(to, from), raw);
        return label + href.replace(raw, () => relative) + ")";
      });
    }

    const active = await readIndex(branchIndex);
    const rows = active.split(/(?<=\n)/);
    const archived = await readIndex(archiveIndex);
    const archiveRows = archived
      .split(/(?<=\n)/)
      .map((line) => relocateLinks(line, "archive"));
    let updated = archiveRows.join("");
    if (!archiveRows.some((line) => ownsNote(line, "archive"))) {
      const source = rows.find((line) => ownsNote(line, "branches"));
      const line = source
        ? relocateLinks(source.replace(/\r?\n$/, ""), "branches", "archive")
        : "- [" + name.slice(0, -3) + "](" + name + ") — Archived branch note.";
      updated = appendIndexLine(updated, line);
    }
    if (updated !== archived) await replace(archiveIndex, updated);
    const remaining = rows
      .filter((line) => !ownsNote(line, "branches"))
      .map((line) => relocateLinks(line, "branches"))
      .join("");
    if (remaining !== active) await replace(branchIndex, remaining);

    const before = await readIndex(parentIndex);
    let current = before
      .split(/(?<=\n)/)
      .map((line) => relocateLinks(line, "."))
      .join("");
    for (const folder of ["branches", "archive"]) {
      const relative = folder + "/MEMORY.md";
      if (
        (await exists(path.join(p, relative))) &&
        !current.split(/\r?\n/).some((line) => entryTarget(line) === relative)
      ) {
        const summary = folder === "branches" ? "Active branch notes." : "Completed branch notes.";
        current = appendIndexLine(current, `- [${folder}](${relative}) — ${summary}`);
      }
    }
    if (current !== before) await replace(parentIndex, current);
    if (a) await fs.unlink(src);
    return { archived: dst };
  });
}
