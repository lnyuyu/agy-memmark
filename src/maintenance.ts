import fs from "node:fs/promises";
import path from "node:path";
import {
  exists,
  guarded,
  projectDir,
  safeName,
  within,
  small,
} from "./store.js";
import { locked, replace, resolve, readRegistry } from "./registry.js";
import { branchFile } from "./identity.js";

export async function doctor(root: string) {
  const files = new Map<string, string>(),
    errors: string[] = [],
    wiki: string[] = [];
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
      roots.add(path.join(dir, "MEMORY.md"));
      await visit(dir, dir);
    }
  }
  let links = 0;
  for (const [f, body] of files) {
    if (path.basename(f) === "MEMORY.md") {
      for (const m of body.matchAll(
        /\[(?:\\.|[^\]\\\n])+\]\((<[^>\n]+>|[^)\n]+)\)/g,
      )) {
        links++;
        const raw = m[1].replace(/^<|>$/g, "").split("#")[0];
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
  return {
    ok: !errors.length && !orphans.length,
    files: files.size,
    indexLinks: links,
    errors,
    orphans,
    wikiWarnings: wiki.sort(),
  };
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
    const needle = "](" + name + ")";
    const sourceEntry = (await exists(branchIndex))
      ? (await fs.readFile(branchIndex, "utf8"))
          .split(/\r?\n/)
          .find((line) => line.includes(needle))
      : undefined;
    for (const [folder, adding] of [
      ["archive", true],
      ["branches", false],
    ] as const) {
      const idx = folder === "branches" ? branchIndex : archiveIndex;
      const old = (await exists(idx)) ? await fs.readFile(idx, "utf8") : "";
      const lines = old.split(/\r?\n/);
      if (adding && !lines.some((l) => l.includes(needle)))
        await replace(
          idx,
          old.trimEnd() +
            "\n" +
            (sourceEntry ??
              "- [" + name.slice(0, -3) + needle + " — Archived branch note.") +
            "\n",
        );
      if (!adding && lines.some((l) => l.includes(needle)))
        await replace(idx, lines.filter((l) => !l.includes(needle)).join("\n"));
    }
    const before = (await exists(parentIndex))
      ? await fs.readFile(parentIndex, "utf8")
      : "";
    let current = before;
    for (const folder of ["branches", "archive"]) {
      const relative = folder + "/MEMORY.md";
      if (
        (await exists(path.join(p, relative))) &&
        !current.includes("](" + relative + ")")
      )
        current =
          current.trimEnd() +
          "\n- [" +
          folder +
          "](" +
          relative +
          ") — " +
          (folder === "branches"
            ? "Active branch notes."
            : "Completed branch notes.") +
          "\n";
    }
    if (current !== before) await replace(parentIndex, current);
    if (a) await fs.unlink(src);
    return { archived: dst };
  });
}
