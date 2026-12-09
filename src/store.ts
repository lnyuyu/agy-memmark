import fs from "node:fs/promises";
import type { Stats } from "node:fs";
import path from "node:path";
import os from "node:os";

export const configFile = path.join(
  os.homedir(),
  ".gemini/cache/agy-memmark/config.json",
);
export const code = (error: unknown) => (error as NodeJS.ErrnoException)?.code;
export async function exists(file: string) {
  try {
    return await fs.lstat(file);
  } catch (error) {
    if (code(error) === "ENOENT") return null;
    throw error;
  }
}
export function within(base: string, file: string) {
  const rel = path.relative(base, file);
  return (
    !rel ||
    (!path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + path.sep))
  );
}
export function absoluteFile(file: string) {
  return process.platform === "win32"
    ? /^(?:[a-z]:[\\/]|[\\/]{2}(?![?.][\\/])[^\\/]+[\\/][^\\/]+)/i.test(file)
    : path.isAbsolute(file);
}
export const smallFileLimit = 512 * 1024;
export async function small(file: string, limit = smallFileLimit, expected?: Stats) {
  const flags = expected
    ? fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0)
    : "r";
  const handle = await fs.open(file, flags);
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw Error("Expected regular file");
    if (expected && (stat.nlink !== 1 || stat.dev !== expected.dev || stat.ino !== expected.ino))
      throw Error("File changed during scan");
    const b = Buffer.alloc(limit + 1);
    let length = 0;
    while (length < b.length) {
      const { bytesRead } = await handle.read(
        b,
        length,
        b.length - length,
        length,
      );
      if (!bytesRead) break;
      length += bytesRead;
    }
    const more = length > limit;
    // A bounded prefix can end inside a UTF-8 character.
    const text = new TextDecoder().decode(b.subarray(0, Math.min(length, limit)), { stream: more });
    return { text, more };
  } finally {
    await handle.close();
  }
}
export async function jsonFile(file: string, limit?: number) {
  const data = await small(file, limit);
  if (data.more) throw Error("JSON exceeds size limit");
  return JSON.parse(data.text);
}
export async function config() {
  const c = (await exists(configFile)) ? await jsonFile(configFile, 16384) : {};
  if (!c || typeof c !== "object" || Array.isArray(c))
    throw Error("Invalid configuration");
  const setting =
    process.env.AGY_MEMMARK_ROOT ?? process.env.AGY_MEMORY_ROOT ?? c.storeRoot;
  if (
    setting !== undefined &&
    (typeof setting !== "string" || !absoluteFile(setting))
  )
    throw Error("storeRoot must be absolute");
  const configuredRoot = path.resolve(
    setting ?? path.join(os.homedir(), ".gemini/memory"),
  );
  if (setting !== undefined || (await exists(configuredRoot))) {
    if (!(await fs.stat(configuredRoot)).isDirectory())
      throw Error("storeRoot is unavailable");
    await fs.access(configuredRoot, fs.constants.R_OK);
  }
  const root = await projected(configuredRoot);
  const flag =
    process.env.AGY_MEMMARK_AUTO_APPROVE ?? process.env.AGY_MEMORY_AUTO_APPROVE;
  if (
    (flag !== undefined && !/^(true|false|1|0)$/i.test(flag)) ||
    (c.autoApprove !== undefined && typeof c.autoApprove !== "boolean")
  )
    throw Error("Invalid autoApprove");
  function budget(key: string, defaultValue: number, max: number) {
    const n = c[key] ?? defaultValue;
    if (!Number.isInteger(n) || n < 1 || n > max)
      throw Error("Invalid budget " + key);
    return n as number;
  }
  return {
    root,
    ...(root !== configuredRoot && { configuredRoot }),
    autoApprove:
      flag === undefined
        ? (c.autoApprove ?? true) === true
        : /^(1|true)$/i.test(flag),
    bytes: budget("maxBytes", 12288, 65536),
    lines: budget("maxLines", 160, 512),
  };
}
export type Config = Awaited<ReturnType<typeof config>>;

// Resolve missing suffixes. A dangling link exists for lstat and fails realpath.
export async function projected(file: string): Promise<string> {
  if (await exists(file)) return fs.realpath(file);
  const parent = path.dirname(file);
  if (parent === file) throw Error("No accessible ancestor");
  return path.join(await projected(parent), path.basename(file));
}
// On case-preserving Darwin volumes realpath can retain the caller's spelling.
export async function physicalDirectory(file: string) {
  const real = await fs.realpath(file);
  if (process.platform !== "darwin") return real;
  let parent = path.parse(real).root;
  for (const part of real
    .slice(parent.length)
    .split(path.sep)
    .filter(Boolean)) {
    const names = await fs.readdir(parent);
    const folded = part.normalize("NFC").toLowerCase();
    if (!names.includes(part)) {
      const stat = await fs.stat(path.join(parent, part), { bigint: true });
      let match: string | undefined;
      for (const name of names.filter(
        (n) => n.normalize("NFC").toLowerCase() === folded,
      )) {
        const candidate = await fs.lstat(path.join(parent, name), {
          bigint: true,
        });
        if (candidate.dev === stat.dev && candidate.ino === stat.ino) {
          match = name;
          break;
        }
      }
      if (match) {
        parent = path.join(parent, match);
        continue;
      }
    }
    parent = path.join(parent, part);
  }
  return parent;
}
export function safeName(name: unknown): name is string {
  return (
    typeof name === "string" &&
    /^[a-z0-9][a-z0-9_-]{0,110}$/.test(name) &&
    !/^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i.test(name)
  );
}
export async function guarded(root: string, subtree: string, file: string) {
  if (!within(root, subtree) || !within(subtree, file))
    throw Error("Outside allowed subtree");
  const canonical = await projected(root);
  const boundary = path.join(canonical, path.relative(root, subtree));
  let lexical = root,
    actual = canonical;
  const parts = path.relative(root, file).split(path.sep).filter(Boolean);
  for (const [i, part] of parts.entries()) {
    if (
      /[\u0000-\u001f]/.test(part) ||
      (process.platform === "win32" &&
        (/[<>:"|?*]|[. ]$/.test(part) ||
          /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i.test(part)))
    )
      throw Error("Invalid path component");
    lexical = path.join(lexical, part);
    const stat = await exists(lexical);
    actual = stat ? await fs.realpath(lexical) : path.join(actual, part);
    const bound = within(subtree, lexical)
      ? boundary
      : path.join(canonical, path.relative(root, lexical));
    // realpath returns the disk spelling. A Windows volume can contain case-sensitive directories.
    if (
      (actual !== bound &&
        !actual.startsWith(
          bound.endsWith(path.sep) ? bound : bound + path.sep,
        )) ||
      (!within(subtree, lexical) && actual !== bound)
    )
      throw Error("Path leaves the controlled tree");
    if (stat) {
      const target = stat.isSymbolicLink() ? await fs.stat(actual) : stat;
      if (i < parts.length - 1 && !target.isDirectory())
        throw Error("Parent is not a directory");
      if (target.isFile() && target.nlink > 1)
        throw Error("Multiple hard links");
      if (!target.isDirectory() && !target.isFile())
        throw Error("Not a regular file");
      if (
        i === parts.length - 1 &&
        /\.md$/i.test(file) &&
        (!target.isFile() || !/\.md$/i.test(actual))
      )
        throw Error("Not a Markdown file");
    }
  }
  if (
    process.platform === "win32" &&
    lexical !== file &&
    (await projected(file)) !== actual
  )
    throw Error("Path resolves to a different physical tree");
  return actual;
}
export function projectDir(root: string, slot: string) {
  if (!safeName(slot)) throw Error("Invalid project slot");
  return path.join(root, "projects", slot);
}

export function storeRelative(root: string, file: string) {
  return path.relative(root, file).split(path.sep).join("/");
}

export async function specialProjectFolder(project: string, folder: string) {
  const name = folder.toLowerCase();
  if (name !== "branches" && name !== "archive" && name !== "claude-import") return;
  if (folder === name) return name;
  // A case-sensitive volume can hold both "branches" and "Branches".
  try {
    const [actual, standard] = await Promise.all([folder, name].map(part =>
      fs.lstat(path.join(project, part), { bigint: true }),
    ));
    if (actual.isDirectory() && standard.isDirectory() &&
        actual.dev === standard.dev && actual.ino === standard.ino) return name;
  } catch (error) {
    if (code(error) !== "ENOENT") throw error;
  }
}

export async function topicScope(root: string, card: string) {
  const parts = card.split("/");
  if (parts.some(p => !p || p === "." || p === ".." || /[\\\x00-\x1f]/.test(p)))
    return;
  const start = parts[0] === "global" ? 1 : 2;
  if (start === 2 && (parts[0] !== "projects" || !safeName(parts[1]))) return;
  const name = parts.at(-1)!;
  if (parts.length <= start || !/\.md$/i.test(name) || /^MEMORY\.md$/i.test(name))
    return;
  if (start === 2 && await specialProjectFolder(projectDir(root, parts[1]), parts[2]))
    return;
  return parts.slice(0, start).join("/");
}
