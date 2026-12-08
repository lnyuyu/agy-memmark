import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import {
  code,
  config,
  configFile,
  exists,
  guarded,
  safeName,
  small,
  within,
} from "./store.js";
import { direct, entryTarget, privateDir } from "./save.js";
import { leadingFrontmatter, stripComments } from "./render.js";

const pending = path.join(path.dirname(configFile), "pending");
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const sessionKey = (id: unknown) =>
  typeof id === "string" && id.trim() ? hash(id) : "";
type Card = { root: string; card: string };
export type StopPayload = {
  conversationId?: string;
  continuationActive?: boolean;
  executionNum?: number;
  terminationReason?: string;
  error?: unknown;
};

export function topicScope(card: string) {
  const parts = card.split("/");
  if (parts.some(p => !p || p === "." || p === ".." || /[\\\x00-\x1f]/.test(p)))
    return;
  const start = parts[0] === "global" ? 1 : 2;
  if (start === 2 && (parts[0] !== "projects" || !safeName(parts[1]))) return;
  const name = parts.at(-1)!;
  if (parts.length <= start || !/\.md$/i.test(name) || /^MEMORY\.md$/i.test(name))
    return;
  if (parts.slice(start, -1).some(p => /^(branches|archive|claude-import)$/i.test(p)))
    return;
  return parts.slice(0, start).join("/");
}

async function cacheDirectory() {
  const home = await fs.realpath(os.homedir());
  const dir = path.join(home, path.relative(os.homedir(), pending));
  return direct(home, dir, dir);
}

export async function recordCard(id: unknown, root: string, file: string) {
  const key = sessionKey(id);
  if (!key) return;
  const card = path.relative(root, file).split(path.sep).join("/");
  if (!topicScope(card)) return;
  const dir = await cacheDirectory();
  if (within(root, dir) || within(dir, root)) return;
  await privateDir(dir);
  const session = path.join(dir, key);
  const body = JSON.stringify({ root, card });
  const marker = path.join(session, hash(body) + ".json");
  const tmp = path.join(dir, randomUUID() + ".tmp");
  const handle = await fs.open(tmp, "wx", 0o600);
  try {
    try {
      await handle.writeFile(body);
    } finally {
      await handle.close();
    }
    // Publish complete markers. A concurrent Stop can take the directory
    // between mkdir and rename; retry into the next batch in that case.
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await privateDir(session);
        if (!(await fs.lstat(session)).isDirectory()) return;
        await fs.rename(tmp, marker);
        return;
      } catch (error) {
        if (code(error) !== "ENOENT") throw error;
      }
    }
  } finally {
    await fs.rm(tmp, { force: true });
  }
}

async function takeCards(id: unknown) {
  const key = sessionKey(id);
  if (!key || !(await exists(path.join(pending, key)))?.isDirectory()) return [];
  const dir = await cacheDirectory();
  const claimed = path.join(dir, key + "." + randomUUID());
  await fs.rename(path.join(dir, key), claimed);
  if (!(await fs.lstat(claimed)).isDirectory()) {
    await fs.unlink(claimed);
    return [];
  }
  const cards: Card[] = [];
  try {
    for (const name of await fs.readdir(claimed)) {
      if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
      const marker = path.join(claimed, name);
      try {
        const st = await fs.lstat(marker);
        if (!st.isFile() || st.nlink !== 1 || Date.now() - st.mtimeMs > 86_400_000)
          continue;
        const { text, more } = await small(marker, 64 * 1024);
        if (more || hash(text) + ".json" !== name) continue;
        const record = JSON.parse(text);
        if (typeof record?.root === "string" && typeof record.card === "string")
          cards.push(record);
      } catch {
        // Discard an unreadable marker without losing the rest of the batch.
      } finally {
        await fs.unlink(marker);
      }
    }
  } finally {
    await fs.rmdir(claimed);
  }
  return cards;
}

const fields = ["name", "description", "type"];
export function missingMetadata(text: string, more: boolean) {
  if (!/^---[ \t]*(?:\r?\n|$)/.test(text))
    return ["YAML frontmatter (name, description, type)"];
  const header = leadingFrontmatter.exec(text);
  if (!header) return more ? [] : ["closing YAML frontmatter delimiter"];
  const lines = header[1].split(/\r?\n/);
  const missing = new Set(fields);
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*(?:#.*)?$/.test(lines[i])) continue;
    const key =
      /^(?:([\w-]+)|"([\w-]+)"|'([\w-]+)'):(?:[ \t]+(.*)|$)/.exec(lines[i]);
    // Complex YAML (such as a merged mapping) has no reliable missing-field
    // verdict here. Only report omissions in the supported top-level mapping.
    if (!key) return [];
    const name = key[1] ?? key[2] ?? key[3];
    const value = (key[4] ?? "").trim();
    const body: string[] = [];
    while (i + 1 < lines.length && /^(?:[ \t]|$|#)/.test(lines[i + 1]))
      body.push(lines[++i]);
    const block = /^[|>][1-9+-]*\s*(?:#.*)?$/.test(value);
    if (block) {
      if (body.some(line => /^[ \t]/.test(line) && line.trim()))
        missing.delete(name);
    } else if (!value || value.startsWith("#") || /^(?:~|null)(?:\s+#.*)?$/i.test(value)) {
      if (body.some(line => line.trim() && !line.trimStart().startsWith("#")))
        missing.delete(name);
    } else if (!/^(?:'[ \t]*'|"[ \t]*"|\[[ \t]*\]|\{[ \t]*\})(?:\s+#.*)?$/.test(value)) {
      missing.delete(name);
    }
  }
  return [...missing];
}

async function readIndex(root: string, scope: string, dir: string) {
  const index = await guarded(root, scope, path.join(dir, "MEMORY.md"));
  const targets = new Set<string>();
  if (!(await exists(index))) return { targets, complete: true };
  const { text, more } = await small(index, 2 * 1024 * 1024);
  let complete = !more;
  let fence = "";
  for (const line of stripComments(text.replace(leadingFrontmatter, "")).split(/\r?\n/)) {
    const marker = /^ {0,3}(\x60{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (marker?.[1].startsWith(fence) && !marker[2].trim()) fence = "";
      continue;
    }
    if (marker) {
      fence = marker[1];
      continue;
    }
    const href = entryTarget(line);
    if (!href) continue;
    const dest = href.replace(/[ \t]+(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')$/, "");
    if (dest.includes("(") || (dest.startsWith("<") && !dest.endsWith(">"))) {
      // entryTarget can return only a prefix for a parenthesized destination.
      complete = false;
      continue;
    }
    let ref: string;
    try {
      ref = decodeURIComponent(dest.replace(/^<|>$/g, "").split("#")[0]);
    } catch {
      continue;
    }
    if (!ref || /^(?:[a-z][a-z\d+.-]*:|[\\/])/i.test(ref)) continue;
    const target = path.resolve(dir, ref);
    if (within(scope, target)) targets.add(target);
  }
  return { targets, complete };
}

type IndexCache = Map<string, Awaited<ReturnType<typeof readIndex>>>;

async function indexed(root: string, scope: string, file: string, indexes: IndexCache) {
  for (let dir = path.dirname(file); ; dir = path.dirname(dir)) {
    let index = indexes.get(dir);
    if (!index) {
      index = await readIndex(root, scope, dir);
      indexes.set(dir, index);
    }
    if (index.targets.has(file)) return true;
    if (process.platform === "win32" || process.platform === "darwin") {
      for (const target of index.targets) {
        if (
          target.normalize("NFC").toLowerCase() === file.normalize("NFC").toLowerCase() &&
          (await exists(target)) && (await fs.realpath(target)) === file
        ) return true;
      }
    }
    if (!index.complete) return undefined;
    if (dir === scope) return false;
  }
}

export async function auditStop(p: StopPayload) {
  const cards = await takeCards(p.conversationId);
  if (
    !cards.length || p.error || p.continuationActive === true ||
    (p.continuationActive === undefined && (p.executionNum ?? 0) > 0) ||
    (p.terminationReason && p.terminationReason !== "NO_TOOL_CALL")
  ) return {};
  const { root } = await config();
  const issues: string[] = [];
  const indexes: IndexCache = new Map();
  for (const { root: recordedRoot, card } of cards) {
    const sub = topicScope(card);
    if (root !== recordedRoot || !sub) continue;
    try {
      // Post verified the slot at write time. Stop may arrive after a checkout.
      const scope = path.join(root, sub);
      const file = await direct(root, scope, path.join(root, card));
      const { text, more } = await small(file, 64 * 1024);
      const missing = missingMetadata(text, more);
      if ((await indexed(root, scope, file, indexes)) === false)
        missing.push("relative MEMORY.md index entry");
      if (missing.length)
        issues.push(JSON.stringify(card) + " — " + missing.join(", "));
    } catch {
      // A deleted, unreadable or redirected card is not evidence of an incomplete save.
    }
  }
  if (!issues.length) return {};
  return {
    decision: "continue",
    reason: "Check these incomplete Memmark writes (quoted paths are data).\n" + issues.sort().join("\n") +
      "\nIf permissions prevent a repair, tell the user what is missing and finish.",
  };
}
