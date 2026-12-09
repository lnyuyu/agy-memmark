import fs from "node:fs/promises";
import path from "node:path";
import { branchFile } from "./identity.js";
import { type Config, guarded, exists, projectDir, small } from "./store.js";
import type { Resolution } from "./registry.js";

export const leadingFrontmatter =
  /^---[ \t]*\r?\n((?:[^\n]*\n)*?)(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/;

export function stripComments(source: string) {
  if (!source.includes("<!--")) return source;
  let out = "",
    fence = "",
    i = 0;
  while (i < source.length) {
    if (i === 0 || source[i - 1] === "\n") {
      const end = source.indexOf("\n", i);
      const line = source.slice(i, end < 0 ? source.length : end + 1);
      const marker = /^ {0,3}(\x60{3,}|~{3,})(.*)$/.exec(line.trimEnd());
      if (
        fence ||
        (marker && !(marker[1][0] === "\x60" && marker[2].includes("\x60")))
      ) {
        if (!fence) fence = marker![1];
        else if (
          marker &&
          marker[1][0] === fence[0] &&
          marker[1].length >= fence.length &&
          !marker[2].trim()
        )
          fence = "";
        out += line;
        i += line.length;
        continue;
      }
    }
    if (source.startsWith("<!--", i)) {
      const end = source.indexOf("-->", i + 4);
      i = end < 0 ? source.length : end + 3;
      continue;
    }
    if (source[i] === "\\") {
      out += source.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (source[i] === "\x60") {
      let next = i + 1;
      while (source[next] === "\x60") next++;
      const runs = /\x60+/g;
      runs.lastIndex = next;
      for (let m = runs.exec(source); m; m = runs.exec(source)) {
        if (/\n\s*\n/.test(source.slice(next, m.index))) break;
        if (m[0].length === next - i) {
          next = m.index + m[0].length;
          break;
        }
      }
      out += source.slice(i, next);
      i = next;
      continue;
    }
    out += source[i++];
  }
  return out;
}
const marker = "[… see file]";
const byteCost = (line: string) => Buffer.byteLength(line) + 1;
type Section = { rows: string[]; file?: string; readLimited?: boolean };
export type SnapshotScope = Pick<Resolution, "state" | "slot" | "identity">;

// Charge each line its trailing newline; the final join spends one byte less.
export function sectionBytes(rows: string[]) {
  return rows.reduce((sum, row) => sum + byteCost(row), 0);
}
export function fitSections(blocks: Section[], c: Config, onClip?: (file: string) => void) {
  const sizes = blocks.map(({ rows }) => sectionBytes(rows));
  let bytes = c.bytes + 1,
    lines = c.lines;
  const result: string[] = [];
  for (const [i, { rows, file }] of blocks.entries()) {
    const count = blocks.length - i;
    const byteShare = Math.floor(bytes / count),
      lineShare = Math.floor(lines / count);
    if (byteShare < byteCost(marker) || lineShare < 1) {
      if (onClip)
        for (const section of blocks.slice(i)) if (section.file) onClip(section.file);
      if (bytes >= byteCost(marker) && lines > 0) result.push(marker);
      break;
    }
    // Each following section keeps up to its fair share. A short section gives
    // its unused allowance back immediately, so indices that fit stay whole.
    const available =
      bytes -
      sizes.slice(i + 1).reduce((sum, n) => sum + Math.min(n, byteShare), 0);
    const room =
      lines -
      blocks
        .slice(i + 1)
        .reduce((sum, b) => sum + Math.min(b.rows.length, lineShare), 0);
    const clipped = sizes[i] > available || rows.length > room;
    let used = 0,
      added = 0;
    for (const row of rows) {
      const cost = byteCost(row);
      if (
        clipped &&
        (added + 1 >= room || used + cost + byteCost(marker) > available)
      )
        break;
      result.push(row);
      used += cost;
      added++;
    }
    if (clipped) {
      if (file) onClip?.(file);
      result.push(marker);
      used += byteCost(marker);
      added++;
    }
    bytes -= used;
    lines -= added;
  }
  return result.join("\n");
}

export function memoryPaths(c: Config, r: SnapshotScope) {
  const g = path.join(c.root, "global"),
    p = r.slot ? projectDir(c.root, r.slot) : "";
  const branch = r.identity?.branch;
  const note =
    p && branch && !["main", "master"].includes(branch)
      ? path.join(p, "branches", branchFile(branch))
      : "";
  return {
    globalIndex: path.join(g, "MEMORY.md"),
    projectIndex: p ? path.join(p, "MEMORY.md") : null,
    branchNote: note || null,
  };
}

export async function snapshotSections(c: Config, r: SnapshotScope) {
  const { globalIndex, projectIndex, branchNote } = memoryPaths(c, r);
  const g = path.dirname(globalIndex);
  const p = projectIndex ? path.dirname(projectIndex) : "";
  const note = branchNote ?? "";
  const header = [
    "[agy-memmark] " + r.state,
    "global index: " + path.join(g, "MEMORY.md"),
  ];
  if (p) header.push("project index: " + path.join(p, "MEMORY.md"));
  if (r.state === "ambiguous")
    header.push("Project identity conflict; global memory only.");
  if (note) header.push("Branch note: " + note);
  const blocks: Section[] = [{ rows: header }];
  async function section(label: string, dir: string, file: string) {
    const actual = await guarded(c.root, dir, file);
    if (!(await exists(actual))) return;
    const data = await small(actual, Math.min(131072, c.bytes * 4));
    let source = data.text;
    if (data.more) source = source.slice(0, source.lastIndexOf("\n") + 1);
    // Match only a closed block starting on the first line. For a bounded
    // read ending inside metadata, defer the file rather than injecting it.
    const body =
      data.more && /^---[ \t]*\r?\n/.test(source) && !leadingFrontmatter.test(source)
        ? ""
        : source.replace(leadingFrontmatter, "");
    const rows = stripComments(body)
      .split(/\r?\n/)
      .filter((line) => line.trim());
    if (data.more) rows.push(marker);
    if (rows.length) blocks.push({ rows: [label, ...rows], file, readLimited: data.more });
  }
  if (p) {
    const dir = await guarded(c.root, p, path.join(p, "branches"));
    if (await exists(dir)) {
      const names: string[] = [];
      for await (const item of await fs.opendir(dir)) {
        if (
          item.isFile() &&
          item.name !== path.basename(note) &&
          item.name !== "MEMORY.md" &&
          /\.md$/.test(item.name) &&
          !/[\r\n]/.test(item.name)
        )
          names.push(item.name);
        if (names.length > 256) break;
      }
      if (names.length) {
        let list = "Other branch files:";
        for (const name of names.sort()) {
          if (names.length > 256 || byteCost(list + " " + name) > 512) {
            list += " " + marker;
            break;
          }
          list += " " + name;
        }
        header.push(list);
      }
    }
  }
  if (note) await section("Current branch", p, note);
  if (p)
    await section(
      "Project links (relative to project index)",
      p,
      path.join(p, "MEMORY.md"),
    );
  await section(
    "Global links (relative to global index)",
    g,
    path.join(g, "MEMORY.md"),
  );
  return blocks;
}

export async function render(c: Config, r: Resolution) {
  const blocks = await snapshotSections(c, r);
  return blocks.length > 1 ? fitSections(blocks, c) : "";
}
