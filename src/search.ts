import fs from "node:fs/promises";
import path from "node:path";
import { resolve } from "./registry.js";
import { memoryPaths } from "./render.js";
import { type Config, code, exists, guarded, small, smallFileLimit, specialProjectFolder, storeRelative } from "./store.js";

type Hit = { path: string; line: number; snippet: string; acrossLines?: boolean };
const snippetBytes = 240;

function snippet(line: string, match: RegExpExecArray, partial: boolean) {
  const data = Buffer.from(line);
  if (!partial && data.length <= snippetBytes) return line;
  // Each ellipsis needs three UTF-8 bytes. Keep the full match when it fits.
  const at = Buffer.byteLength(line.slice(0, match.index));
  const before = Math.min(60, Math.max(0, snippetBytes - 6 - Buffer.byteLength(match[0])));
  const lastStart = data.length - snippetBytes + (partial ? 6 : 3);
  let start = Math.max(0, Math.min(at - before, lastStart));
  while ((data[start] & 0xc0) === 0x80) start++;
  const room = snippetBytes - (start ? 3 : 0);
  const suffix = partial || data.length - start > room;
  let end = Math.min(data.length, start + room - (suffix ? 3 : 0));
  while ((data[end] & 0xc0) === 0x80) end--;
  return (start ? "…" : "") + data.toString("utf8", start, end) + (suffix ? "…" : "");
}

type SearchOptions = { limit: number; includeArchive: boolean; includeClaudeImport: boolean };
export async function search(c: Config, cwd: string, query: string, options: SearchOptions) {
  query = query.trim();
  if (!query || Buffer.byteLength(query) > 512)
    throw Error("Search needs a nonempty query of at most 512 UTF-8 bytes");
  if (!Number.isInteger(options.limit) || options.limit < 1 || options.limit > 50)
    throw Error("Search limit must be an integer from 1 to 50");
  const literal = (term: string) => new RegExp(term.replace(/[.*+?^$(){}|[\]\\]/g, "\\$&"), "iu");
  const phrase = literal(query);
  const [first, ...rest] = query.split(/\s+/u).map(literal);
  const phrases: Hit[] = [], multi: Hit[] = [], across: Hit[] = [];
  let total = 0, partialFiles = 0, unreadable = 0;
  const r = await resolve(c.root, cwd);
  const { projectIndex, globalIndex, branchNote } = memoryPaths(c, r);
  const project = projectIndex ? path.dirname(projectIndex) : null;

  function collect(file: string, text: string, more: boolean) {
    if (more) partialFiles++;
    const relative = storeRelative(c.root, file);
    const lines = text.split(/\r\n|[\r\n]/);
    function add(hits: Hit[], i: number, match: RegExpExecArray) {
      total++;
      if (hits.length >= options.limit) return;
      hits.push({
        path: relative, line: i + 1,
        snippet: snippet(lines[i], match, more && i === lines.length - 1),
        ...(hits === across && { acrossLines: true }),
      });
    }
    const before = total;
    for (const [i, line] of lines.entries()) {
      const exact = phrase.exec(line);
      if (exact) add(phrases, i, exact);
      else if (rest.length) {
        const match = first.exec(line);
        if (match && rest.every(term => term.test(line))) add(multi, i, match);
      }
    }
    // Separate entries in an index may describe unrelated decisions.
    if (before === total && rest.length && path.basename(file).toLowerCase() !== "memory.md"
      && rest.every(term => term.test(text))) {
      const i = lines.findIndex(line => first.test(line));
      if (i >= 0) add(across, i, first.exec(lines[i])!);
    }
  }

  async function readCard(scope: string, file: string) {
    try {
      const st = await exists(file);
      if (!st?.isFile() || st.nlink !== 1) return;
      if (await guarded(c.root, scope, file) !== file) return;
      const { text, more } = await small(file, Math.min(st.size, smallFileLimit), st);
      return { file, text, more };
    } catch (error) {
      if (code(error) !== "ENOENT") unreadable++;
    }
  }

  async function visit(scope: string, dir: string) {
    const files: string[] = [], folders: string[] = [];
    try {
      if (!(await exists(dir))?.isDirectory() || await guarded(c.root, scope, dir) !== dir) return;
      const folder = path.dirname(dir) === project
        ? await specialProjectFolder(project, path.basename(dir))
        : undefined;
      if (folder === "archive" && !options.includeArchive) return;
      if (folder === "claude-import" && !options.includeClaudeImport) return;
      if (folder === "branches") {
        if (branchNote) files.push(path.join(dir, path.basename(branchNote)));
      } else {
        for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
          const file = path.join(dir, entry.name);
          if (entry.isDirectory()) folders.push(file);
          else if (entry.isFile() && /\.md$/i.test(entry.name)) files.push(file);
        }
      }
    } catch (error) {
      if (code(error) !== "ENOENT") unreadable++;
      return;
    }
    // Keep directory order stable and at most eight bounded reads in flight.
    files.sort();
    for (let i = 0; i < files.length; i += 8) {
      const batch = await Promise.all(files.slice(i, i + 8).map(file => readCard(scope, file)));
      for (const card of batch) if (card) collect(card.file, card.text, card.more);
    }
    for (const child of folders.sort()) await visit(scope, child);
  }
  if (project) await visit(project, project);
  const global = path.dirname(globalIndex);
  await visit(global, global);
  return {
    state: r.state,
    matches: [...phrases, ...multi, ...across].slice(0, options.limit),
    total, partialFiles, unreadable,
  };
}
