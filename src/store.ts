import fs from "node:fs/promises";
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
export async function small(file: string, limit = 512 * 1024) {
  const handle = await fs.open(file, "r");
  try {
    if (!(await handle.stat()).isFile()) throw Error("Expected regular file");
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
    return {
      text: b
        .toString("utf8", 0, Math.min(length, limit))
        .replace(/^\uFEFF/, ""),
      more: length > limit,
    };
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
