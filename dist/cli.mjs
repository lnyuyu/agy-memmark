// src/cli.ts
import path12 from "node:path";
import { parseArgs } from "node:util";

// src/store.ts
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
var configFile = path.join(
  os.homedir(),
  ".gemini/cache/agy-memmark/config.json"
);
var code = (error) => error?.code;
async function exists(file) {
  try {
    return await fs.lstat(file);
  } catch (error) {
    if (code(error) === "ENOENT") return null;
    throw error;
  }
}
function within(base, file) {
  const rel = path.relative(base, file);
  return !rel || !path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + path.sep);
}
function absoluteFile(file) {
  return process.platform === "win32" ? /^(?:[a-z]:[\\/]|[\\/]{2}(?![?.][\\/])[^\\/]+[\\/][^\\/]+)/i.test(file) : path.isAbsolute(file);
}
var smallFileLimit = 512 * 1024;
async function small(file, limit = smallFileLimit, expected) {
  const flags = expected ? fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0) : "r";
  const handle2 = await fs.open(file, flags);
  try {
    const stat = await handle2.stat();
    if (!stat.isFile()) throw Error("Expected regular file");
    if (expected && (stat.nlink !== 1 || stat.dev !== expected.dev || stat.ino !== expected.ino))
      throw Error("File changed during scan");
    const b = Buffer.alloc(limit + 1);
    let length = 0;
    while (length < b.length) {
      const { bytesRead } = await handle2.read(
        b,
        length,
        b.length - length,
        length
      );
      if (!bytesRead) break;
      length += bytesRead;
    }
    const more = length > limit;
    const text = new TextDecoder().decode(b.subarray(0, Math.min(length, limit)), { stream: more });
    return { text, more };
  } finally {
    await handle2.close();
  }
}
async function jsonFile(file, limit) {
  const data = await small(file, limit);
  if (data.more) throw Error("JSON exceeds size limit");
  return JSON.parse(data.text);
}
async function config() {
  const c = await exists(configFile) ? await jsonFile(configFile, 16384) : {};
  if (!c || typeof c !== "object" || Array.isArray(c))
    throw Error("Invalid configuration");
  const setting = process.env.AGY_MEMMARK_ROOT ?? process.env.AGY_MEMORY_ROOT ?? c.storeRoot;
  if (setting !== void 0 && (typeof setting !== "string" || !absoluteFile(setting)))
    throw Error("storeRoot must be absolute");
  const configuredRoot = path.resolve(
    setting ?? path.join(os.homedir(), ".gemini/memory")
  );
  if (setting !== void 0 || await exists(configuredRoot)) {
    if (!(await fs.stat(configuredRoot)).isDirectory())
      throw Error("storeRoot is unavailable");
    await fs.access(configuredRoot, fs.constants.R_OK);
  }
  const root = await projected(configuredRoot);
  const flag = process.env.AGY_MEMMARK_AUTO_APPROVE ?? process.env.AGY_MEMORY_AUTO_APPROVE;
  if (flag !== void 0 && !/^(true|false|1|0)$/i.test(flag) || c.autoApprove !== void 0 && typeof c.autoApprove !== "boolean")
    throw Error("Invalid autoApprove");
  function budget(key, defaultValue, max) {
    const n = c[key] ?? defaultValue;
    if (!Number.isInteger(n) || n < 1 || n > max)
      throw Error("Invalid budget " + key);
    return n;
  }
  return {
    root,
    ...root !== configuredRoot && { configuredRoot },
    autoApprove: flag === void 0 ? (c.autoApprove ?? true) === true : /^(1|true)$/i.test(flag),
    bytes: budget("maxBytes", 12288, 65536),
    lines: budget("maxLines", 160, 512)
  };
}
async function projected(file) {
  if (await exists(file)) return fs.realpath(file);
  const parent = path.dirname(file);
  if (parent === file) throw Error("No accessible ancestor");
  return path.join(await projected(parent), path.basename(file));
}
async function physicalDirectory(file) {
  const real = await fs.realpath(file);
  if (process.platform !== "darwin") return real;
  let parent = path.parse(real).root;
  for (const part of real.slice(parent.length).split(path.sep).filter(Boolean)) {
    const names = await fs.readdir(parent);
    const folded = part.normalize("NFC").toLowerCase();
    if (!names.includes(part)) {
      const stat = await fs.stat(path.join(parent, part), { bigint: true });
      let match;
      for (const name of names.filter(
        (n) => n.normalize("NFC").toLowerCase() === folded
      )) {
        const candidate = await fs.lstat(path.join(parent, name), {
          bigint: true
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
function safeName(name) {
  return typeof name === "string" && /^[a-z0-9][a-z0-9_-]{0,110}$/.test(name) && !/^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i.test(name);
}
async function guarded(root, subtree, file) {
  if (!within(root, subtree) || !within(subtree, file))
    throw Error("Outside allowed subtree");
  const canonical = await projected(root);
  const boundary = path.join(canonical, path.relative(root, subtree));
  let lexical = root, actual = canonical;
  const parts = path.relative(root, file).split(path.sep).filter(Boolean);
  for (const [i, part] of parts.entries()) {
    if (/[\u0000-\u001f]/.test(part) || process.platform === "win32" && (/[<>:"|?*]|[. ]$/.test(part) || /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i.test(part)))
      throw Error("Invalid path component");
    lexical = path.join(lexical, part);
    const stat = await exists(lexical);
    actual = stat ? await fs.realpath(lexical) : path.join(actual, part);
    const bound = within(subtree, lexical) ? boundary : path.join(canonical, path.relative(root, lexical));
    if (actual !== bound && !actual.startsWith(
      bound.endsWith(path.sep) ? bound : bound + path.sep
    ) || !within(subtree, lexical) && actual !== bound)
      throw Error("Path leaves the controlled tree");
    if (stat) {
      const target = stat.isSymbolicLink() ? await fs.stat(actual) : stat;
      if (i < parts.length - 1 && !target.isDirectory())
        throw Error("Parent is not a directory");
      if (target.isFile() && target.nlink > 1)
        throw Error("Multiple hard links");
      if (!target.isDirectory() && !target.isFile())
        throw Error("Not a regular file");
      if (i === parts.length - 1 && /\.md$/i.test(file) && (!target.isFile() || !/\.md$/i.test(actual)))
        throw Error("Not a Markdown file");
    }
  }
  if (process.platform === "win32" && lexical !== file && await projected(file) !== actual)
    throw Error("Path resolves to a different physical tree");
  return actual;
}
function projectDir(root, slot) {
  if (!safeName(slot)) throw Error("Invalid project slot");
  return path.join(root, "projects", slot);
}
function storeRelative(root, file) {
  return path.relative(root, file).split(path.sep).join("/");
}
async function specialProjectFolder(project, folder2) {
  const name = folder2.toLowerCase();
  if (name !== "branches" && name !== "archive" && name !== "claude-import") return;
  if (folder2 === name) return name;
  try {
    const [actual, standard] = await Promise.all([folder2, name].map(
      (part) => fs.lstat(path.join(project, part), { bigint: true })
    ));
    if (actual.isDirectory() && standard.isDirectory() && actual.dev === standard.dev && actual.ino === standard.ino) return name;
  } catch (error) {
    if (code(error) !== "ENOENT") throw error;
  }
}
async function topicScope(root, card) {
  const parts = card.split("/");
  if (parts.some((p) => !p || p === "." || p === ".." || /[\\\x00-\x1f]/.test(p)))
    return;
  const start = parts[0] === "global" ? 1 : 2;
  if (start === 2 && (parts[0] !== "projects" || !safeName(parts[1]))) return;
  const name = parts.at(-1);
  if (parts.length <= start || !/\.md$/i.test(name) || /^MEMORY\.md$/i.test(name))
    return;
  if (start === 2 && await specialProjectFolder(projectDir(root, parts[1]), parts[2]))
    return;
  return parts.slice(0, start).join("/");
}

// src/registry.ts
import fs3 from "node:fs/promises";
import path3 from "node:path";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

// src/identity.ts
import fs2 from "node:fs/promises";
import os2 from "node:os";
import path2 from "node:path";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
var run = promisify(execFile);
var GitUnavailableError = class extends Error {
};
async function git(cwd, args2) {
  try {
    const { stdout } = await run(
      "git",
      ["--no-optional-locks", "-C", cwd, ...args2],
      {
        timeout: 550,
        maxBuffer: 128 * 1024,
        windowsHide: true,
        env: {
          ...process.env,
          GIT_NO_LAZY_FETCH: "1",
          GIT_TERMINAL_PROMPT: "0",
          GIT_OPTIONAL_LOCKS: "0"
        }
      }
    );
    return stdout.trim();
  } catch (error) {
    if (args2[0] === "remote" && code(error) === "ENOENT")
      throw new GitUnavailableError(
        "Cannot verify project origin. Check that git is on the Antigravity host PATH."
      );
    return "";
  }
}
function label(raw) {
  return raw.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48) || "project";
}
function slug(prefix, readable, identity) {
  return prefix + label(readable) + "--" + createHash("sha256").update(identity).digest("hex").slice(0, 20);
}
var branchFile = (name) => slug("b-", name, name) + ".md";
var directorySlot = (dir) => slug("dir--", path2.basename(dir), dir);
function remoteKeys(raw, base) {
  if (!raw || /[\r\n\x00]/.test(raw) || /^[\w+-]+::/.test(raw)) return ["", ""];
  const scp = /^(?:[^@/:]+@)?([^@/:]+):([^/].*)$/.exec(raw);
  if (scp && !path2.isAbsolute(raw) && !/^[a-z]:/i.test(raw))
    raw = "ssh://" + scp[1] + "/" + scp[2];
  if (!/^[a-z][\w+.-]*:\/\//i.test(raw)) {
    const file = path2.resolve(base, raw);
    return [file, file];
  }
  try {
    const u = new URL(raw);
    if (!["https:", "ssh:", "http:", "git:", "file:"].includes(u.protocol))
      return ["", ""];
    const previous = ["github.com", "gitlab.com", "bitbucket.org"].includes(u.hostname) && !u.port && u.pathname.split("/").length >= 3 ? u.hostname + u.pathname.replace(/\/$/, "").replace(/\.git$/, "") : u.protocol + "//" + u.host + u.pathname.replace(/\/$/, "");
    return [networkKey(u), previous];
  } catch {
    return ["", ""];
  }
}
function networkKey(url) {
  const pathname = url.pathname.replace(/\/+$/, "");
  if (url.protocol === "file:") return "file://" + url.host + pathname;
  const host = url.hostname.toLowerCase();
  const repo = pathname.replace(/\.git$/i, "");
  if ([
    "github.com",
    "gitlab.com",
    "bitbucket.org",
    "gitee.com",
    "codeberg.org"
  ].includes(host) && !url.port && repo.split("/").length >= 3)
    return host + repo.toLowerCase();
  return url.protocol + "//" + host + (url.port ? ":" + url.port : "") + repo;
}
function upgradeRemoteKey(key) {
  if (/^(?:github\.com|gitlab\.com|bitbucket\.org)\//i.test(key)) {
    return (key.endsWith(".git") ? key : key.replace(/\.git$/i, "")).toLowerCase();
  }
  return /^(?:https?|ssh|git|file):\/\//i.test(key) ? networkKey(new URL(key)) : key;
}
async function workspace(input) {
  const payload = typeof input === "string" ? { cwd: input } : input;
  const roots = payload.workspacePaths ?? payload.workspace_paths;
  const paths = Array.isArray(roots) ? roots.filter((p) => typeof p === "string" && absoluteFile(p)) : [];
  if (typeof payload.cwd !== "string" || !absoluteFile(payload.cwd)) {
    if (paths.length !== 1) return;
    const cwd2 = await physicalDirectory(paths[0]);
    return { cwd: cwd2, workspaceRoot: cwd2 };
  }
  const cwd = await physicalDirectory(payload.cwd);
  if (!paths.length) return { cwd, workspaceRoot: cwd };
  let workspaceRoot = "";
  for (const p of paths) {
    let candidate;
    try {
      candidate = await physicalDirectory(p);
    } catch (error) {
      if (code(error) === "ENOENT" || code(error) === "ENOTDIR") continue;
      throw error;
    }
    if (candidate === cwd) return { cwd, workspaceRoot: cwd };
    const prefix = candidate.endsWith(path2.sep) ? candidate : candidate + path2.sep;
    if (candidate.length > workspaceRoot.length && cwd.startsWith(prefix))
      workspaceRoot = candidate;
  }
  if (workspaceRoot) return { cwd, workspaceRoot };
}
async function identify(input, store, known = []) {
  const location = await workspace(input);
  if (!location) return null;
  const { cwd: start, workspaceRoot } = location;
  const home = await physicalDirectory(os2.homedir());
  const homeOrRoot = (dir2) => dir2 === home || dir2 === path2.parse(dir2).root;
  if (!(await fs2.stat(start)).isDirectory() || homeOrRoot(start) || within(store, start) || within(await physicalDirectory(os2.tmpdir()), start) || within(await projected(path2.join(os2.homedir(), ".gemini")), start) || process.env.SystemRoot && within(await projected(process.env.SystemRoot), start))
    return null;
  const result = {
    workspace: workspaceRoot,
    main: workspaceRoot,
    common: "",
    remote: "",
    roots: [],
    branch: "",
    git: false
  };
  let top = start;
  while (!await exists(path2.join(top, ".git"))) {
    const parent = path2.dirname(top);
    if (parent === top) return homeOrRoot(workspaceRoot) ? null : result;
    top = parent;
  }
  const marker2 = path2.join(top, ".git");
  let dir = marker2;
  if (!(await fs2.stat(marker2)).isDirectory()) {
    const m = /^gitdir: ([^\r\n]+)\s*$/.exec((await small(marker2, 16384)).text);
    if (!m) throw Error("Invalid .git file");
    dir = path2.resolve(top, m[1]);
  }
  dir = await physicalDirectory(dir);
  const cd = path2.join(dir, "commondir");
  const common = await exists(cd) ? await physicalDirectory(
    path2.resolve(dir, (await small(cd, 16384)).text.trim())
  ) : dir;
  const head = (await small(path2.join(dir, "HEAD"), 8192)).text.trim();
  result.workspace = top;
  result.main = path2.basename(common) === ".git" ? path2.dirname(common) : top;
  if (dir !== common && path2.basename(common) !== ".git") {
    const listing = await git(top, ["worktree", "list", "--porcelain", "-z"]);
    const main = /^worktree ([^\x00]+)/.exec(listing)?.[1];
    if (!main || !path2.isAbsolute(main))
      throw Error("Cannot identify main worktree");
    result.main = await fs2.realpath(main);
  }
  result.common = common;
  result.git = true;
  result.branch = /^ref: refs\/heads\/(.+)$/.exec(head)?.[1] ?? "";
  const conf = await small(path2.join(common, "config"), 128 * 1024);
  if (conf.more) throw Error("Git config too large");
  const origin = /^\s*\[remote\s+"origin"\]\s*$([\s\S]*?)(?=^\s*\[|(?![\s\S]))/im.exec(
    conf.text
  );
  const raw = origin && /^\s*url\s*=\s*([^\r\n]+)$/im.exec(origin[1]);
  const previous = known.find((r) => r.commonDirs.includes(common));
  let [simple, original] = remoteKeys(raw?.[1].trim() ?? "", top);
  const complex = /\[\s*include|worktreeConfig/i.test(conf.text);
  if (simple && previous?.remotes.includes(simple) && !complex)
    result.remote = simple;
  else if (raw || complex) {
    const effective = await git(top, ["remote", "get-url", "origin"]);
    if (!effective && raw) throw Error("Cannot verify configured origin");
    [result.remote, original] = remoteKeys(effective, top);
    if (effective && !result.remote) throw Error("Unsupported origin");
  }
  if (result.remote && original !== result.remote)
    result.previousSlot = remoteSlot(original);
  if (!result.remote && !previous?.rootCommits.length && !await exists(path2.join(common, "shallow"))) {
    const branchRef = result.branch && path2.join(common, "refs/heads", ...result.branch.split("/"));
    if (!result.branch || branchRef && within(common, branchRef) && await exists(branchRef) || await exists(path2.join(common, "packed-refs")) || await exists(path2.join(common, "reftable"))) {
      result.roots = (await git(top, ["rev-list", "--max-parents=0", "HEAD"])).split(/\s+/).filter((x) => /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(x)).sort();
    }
  }
  return result;
}
function remoteSlot(remote) {
  return slug("repo--", remote.split("/").slice(-2).join("-"), remote);
}
function gitSlot(id) {
  return id.remote ? remoteSlot(id.remote) : directorySlot(id.main);
}

// src/registry.ts
var keys = ["remotes", "rootCommits", "commonDirs", "workspaceDirs"];
async function readRegistry(root) {
  const file = path3.join(root, "registry.json");
  const stat = await exists(file);
  if (!stat) return { version: 2, projects: /* @__PURE__ */ Object.create(null) };
  if (!stat.isFile() || stat.nlink !== 1) throw Error("Invalid registry file");
  const data = await jsonFile(file, 4 * 1024 * 1024);
  if (![1, 2].includes(data?.version) || !data.projects || Array.isArray(data.projects) || typeof data.projects !== "object")
    throw Error("Unsupported registry");
  for (const [slot, record] of Object.entries(data.projects)) {
    const r = record;
    if (!safeName(slot) || !keys.every(
      (k) => Array.isArray(r?.[k]) && r[k].every((x) => typeof x === "string")
    ))
      throw Error("Invalid registry record");
    if (data.version === 1)
      r.remotes = [...new Set(r.remotes.map(upgradeRemoteKey))].sort();
  }
  data.projects = Object.assign(/* @__PURE__ */ Object.create(null), data.projects);
  return data;
}
async function populated(root, slot) {
  const dir = projectDir(root, slot);
  await guarded(root, dir, dir);
  if (!await exists(dir)) return false;
  const index = path3.join(dir, "MEMORY.md");
  if (await exists(index))
    return (await fs3.stat(await guarded(root, dir, index))).isFile();
  let count = 0;
  async function visit(folder2) {
    for await (const item of await fs3.opendir(folder2)) {
      if (++count > 2048)
        throw Error("Project inventory exceeds startup budget");
      const file = path3.join(folder2, item.name);
      const entry = await fs3.lstat(file);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory() && await visit(file)) return true;
      if (/\.md$/i.test(item.name)) {
        const actual = await guarded(root, dir, file);
        const stat = await fs3.stat(actual);
        if (stat.isFile() && (item.name === "MEMORY.md" || stat.size > 0))
          return true;
      }
    }
    return false;
  }
  return visit(dir);
}
async function choose(root, registry, id) {
  if (!id) return { state: "global", slot: "", candidates: [], identity: null };
  const slots = /* @__PURE__ */ new Set();
  let conflict = false;
  for (const [slot, r] of Object.entries(registry.projects)) {
    const remote = !!id.remote && r.remotes.includes(id.remote);
    const local = r.workspaceDirs.includes(id.workspace) || r.workspaceDirs.includes(id.main) || !!id.common && r.commonDirs.includes(id.common);
    if (remote || local) slots.add(slot);
    if (local && id.remote && r.remotes.length && !remote) conflict = true;
  }
  const preferred = gitSlot(id);
  for (const s of /* @__PURE__ */ new Set([
    preferred,
    id.previousSlot ?? preferred,
    directorySlot(id.workspace),
    directorySlot(id.main)
  ])) {
    if (await populated(root, s)) slots.add(s);
  }
  if (!slots.size && !id.remote && id.roots.length) {
    for (const [s, r] of Object.entries(registry.projects))
      if (r.rootCommits.some((h) => id.roots.includes(h))) {
        slots.add(s);
        conflict = true;
      }
  }
  const candidates = [...slots].sort();
  const ambiguous = conflict || candidates.length > 1;
  return {
    state: ambiguous ? "ambiguous" : slots.size ? "active" : "new",
    slot: ambiguous ? "" : candidates[0] ?? preferred,
    candidates,
    identity: id
  };
}
async function resolve(root, workspace2) {
  const registry = await readRegistry(root);
  const id = await identify(workspace2, root, Object.values(registry.projects));
  return choose(root, registry, id);
}
function add(registry, slot, id) {
  const r = registry.projects[slot] ??= {
    remotes: [],
    rootCommits: [],
    workspaceDirs: [],
    commonDirs: []
  };
  const before = JSON.stringify(r);
  const delta = {
    remotes: [id.remote],
    rootCommits: id.roots,
    workspaceDirs: [id.workspace, id.main],
    commonDirs: [id.common]
  };
  for (const k of keys)
    r[k] = [.../* @__PURE__ */ new Set([...r[k], ...delta[k].filter(Boolean)])].sort();
  const upgraded = registry.version === 1;
  registry.version = 2;
  return upgraded || before !== JSON.stringify(r);
}
async function locked(root, work, onBusy) {
  const lock = path3.join(root, ".registry.lock");
  const deadline = Date.now() + 650;
  for (; ; ) {
    try {
      await fs3.mkdir(lock, { mode: 448 });
      break;
    } catch (e) {
      if (code(e) !== "EEXIST") throw e;
      if (onBusy) return onBusy();
      if (Date.now() >= deadline)
        throw Error("Registry lock busy; inspect with doctor");
      await new Promise((r) => setTimeout(r, 20));
    }
  }
  try {
    return await work();
  } finally {
    await fs3.rmdir(lock);
  }
}
async function renameReplacement(tmp, file) {
  const waits = [10, 20, 40];
  let firstError;
  for (let attempt = 0; ; attempt++) {
    try {
      await fs3.rename(tmp, file);
      return;
    } catch (error) {
      if (process.platform !== "win32" || !["EPERM", "EACCES", "EBUSY"].includes(code(error) ?? ""))
        throw error;
      firstError ??= error;
      if (attempt === waits.length) throw firstError;
      await delay(waits[attempt]);
    }
  }
}
async function replace(file, data, exclusive = false) {
  const tmp = file + "." + randomUUID() + ".tmp";
  const handle2 = await fs3.open(tmp, "wx", 384);
  try {
    try {
      await handle2.writeFile(data);
      await handle2.sync();
    } finally {
      await handle2.close();
    }
    if (exclusive) {
      try {
        await fs3.link(tmp, file);
      } catch (error) {
        if (!["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS"].includes(
          code(error) ?? ""
        ))
          throw error;
        await fs3.copyFile(tmp, file, fs3.constants.COPYFILE_EXCL);
      }
    } else await renameReplacement(tmp, file);
  } catch (error) {
    await fs3.rm(tmp, { force: true }).catch(() => {
    });
    throw error;
  }
  await fs3.rm(tmp, { force: true });
}
async function register(root, initial, explicit) {
  const id = initial.identity;
  if (!id && explicit) throw Error("No project identity to link");
  if (!id || !explicit && initial.state !== "active") return initial;
  if (explicit && (!safeName(explicit) || !await populated(root, explicit)))
    throw Error("link requires an existing Markdown slot");
  const registry = await readRegistry(root);
  if (!explicit && !add(registry, initial.slot, id)) return initial;
  return locked(
    root,
    async () => {
      const latest = await readRegistry(root);
      const resolved = await choose(root, latest, id);
      if (!explicit && (resolved.state !== "active" || resolved.slot !== initial.slot))
        return resolved;
      const slot = explicit ?? resolved.slot;
      if (explicit && resolved.candidates.some((other) => other !== slot))
        throw Error(
          "Conflicting slots; reconcile their content before linking"
        );
      await recordIdentity(root, latest, slot, id);
      return { ...resolved, slot, state: "active" };
    },
    explicit ? void 0 : () => initial
  );
}
async function recordIdentity(root, registry, slot, id) {
  if (add(registry, slot, id))
    await replace(
      path3.join(root, "registry.json"),
      JSON.stringify(registry, null, 2) + "\n"
    );
}

// src/maintenance.ts
import fs7 from "node:fs/promises";
import path7 from "node:path";

// src/save.ts
import fs5 from "node:fs/promises";
import path5 from "node:path";
import { createHash as createHash2 } from "node:crypto";

// src/render.ts
import fs4 from "node:fs/promises";
import path4 from "node:path";
var leadingFrontmatter = /^---[ \t]*\r?\n((?:[^\n]*\n)*?)(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/;
function stripComments(source) {
  if (!source.includes("<!--")) return source;
  let out = "", fence = "", i = 0;
  while (i < source.length) {
    if (i === 0 || source[i - 1] === "\n") {
      const end = source.indexOf("\n", i);
      const line = source.slice(i, end < 0 ? source.length : end + 1);
      const marker2 = /^ {0,3}(\x60{3,}|~{3,})(.*)$/.exec(line.trimEnd());
      if (fence || marker2 && !(marker2[1][0] === "`" && marker2[2].includes("`"))) {
        if (!fence) fence = marker2[1];
        else if (marker2 && marker2[1][0] === fence[0] && marker2[1].length >= fence.length && !marker2[2].trim())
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
    if (source[i] === "`") {
      let next = i + 1;
      while (source[next] === "`") next++;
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
var marker = "[\u2026 see file]";
var byteCost = (line) => Buffer.byteLength(line) + 1;
function sectionBytes(rows) {
  return rows.reduce((sum, row) => sum + byteCost(row), 0);
}
function fitSections(blocks, c, onClip) {
  const sizes = blocks.map(({ rows }) => sectionBytes(rows));
  let bytes = c.bytes + 1, lines = c.lines;
  const result = [];
  for (const [i, { rows, file }] of blocks.entries()) {
    const count = blocks.length - i;
    const byteShare = Math.floor(bytes / count), lineShare = Math.floor(lines / count);
    if (byteShare < byteCost(marker) || lineShare < 1) {
      if (onClip) {
        for (const section of blocks.slice(i)) if (section.file) onClip(section.file);
      }
      if (bytes >= byteCost(marker) && lines > 0) result.push(marker);
      break;
    }
    const available = bytes - sizes.slice(i + 1).reduce((sum, n) => sum + Math.min(n, byteShare), 0);
    const room = lines - blocks.slice(i + 1).reduce((sum, b) => sum + Math.min(b.rows.length, lineShare), 0);
    const clipped = sizes[i] > available || rows.length > room;
    let used = 0, added = 0;
    for (const row of rows) {
      const cost = byteCost(row);
      if (clipped && (added + 1 >= room || used + cost + byteCost(marker) > available))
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
function memoryPaths(c, r) {
  const g = path4.join(c.root, "global"), p = r.slot ? projectDir(c.root, r.slot) : "";
  const branch = r.identity?.branch;
  const note = p && branch && !["main", "master"].includes(branch) ? path4.join(p, "branches", branchFile(branch)) : "";
  return {
    globalIndex: path4.join(g, "MEMORY.md"),
    projectIndex: p ? path4.join(p, "MEMORY.md") : null,
    branchNote: note || null
  };
}
async function snapshotSections(c, r) {
  const { globalIndex, projectIndex, branchNote } = memoryPaths(c, r);
  const g = path4.dirname(globalIndex);
  const p = projectIndex ? path4.dirname(projectIndex) : "";
  const note = branchNote ?? "";
  const header = [
    "[agy-memmark] " + r.state,
    "global index: " + path4.join(g, "MEMORY.md")
  ];
  if (p) header.push("project index: " + path4.join(p, "MEMORY.md"));
  if (r.state === "ambiguous")
    header.push("Project identity conflict; global memory only.");
  if (note) header.push("Branch note: " + note);
  const blocks = [{ rows: header }];
  async function section(label2, dir, file) {
    const actual = await guarded(c.root, dir, file);
    if (!await exists(actual)) return;
    const data = await small(actual, Math.min(131072, c.bytes * 4));
    let source = data.text;
    if (data.more) source = source.slice(0, source.lastIndexOf("\n") + 1);
    const body = data.more && /^---[ \t]*\r?\n/.test(source) && !leadingFrontmatter.test(source) ? "" : source.replace(leadingFrontmatter, "");
    const rows = stripComments(body).split(/\r?\n/).filter((line) => line.trim());
    if (data.more) rows.push(marker);
    if (rows.length) blocks.push({ rows: [label2, ...rows], file, readLimited: data.more });
  }
  if (p) {
    const dir = await guarded(c.root, p, path4.join(p, "branches"));
    if (await exists(dir)) {
      const names = [];
      for await (const item of await fs4.opendir(dir)) {
        if (item.isFile() && item.name !== path4.basename(note) && item.name !== "MEMORY.md" && /\.md$/.test(item.name) && !/[\r\n]/.test(item.name))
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
      path4.join(p, "MEMORY.md")
    );
  await section(
    "Global links (relative to global index)",
    g,
    path4.join(g, "MEMORY.md")
  );
  return blocks;
}
async function render(c, r) {
  const blocks = await snapshotSections(c, r);
  return blocks.length > 1 ? fitSections(blocks, c) : "";
}

// src/capacity.ts
var cardBytes = 8 * 1024;
var cardLines = 200;
function largeCard(path13, text, bytes, complete = true) {
  const lines = complete ? text.split(/\r\n|[\r\n]/).length - Number(!text || /[\r\n]$/.test(text)) : null;
  if (bytes > cardBytes || lines !== null && lines > cardLines)
    return { kind: "large-card", path: path13, bytes, lines, maxBytes: cardBytes, maxLines: cardLines };
}
async function snapshotWarnings(c, cwd, otherSlots = []) {
  const warnings = [];
  let current = { state: "global", slot: "", identity: null };
  try {
    current = await resolve(c.root, cwd);
  } catch {
    warnings.push({ kind: "snapshot-unavailable", scope: "workspace" });
  }
  const scopes = [current];
  for (const slot of otherSlots.sort()) {
    if (slot !== current.slot) scopes.push({ state: "active", slot, identity: null });
  }
  for (const scope of scopes) {
    const name = scope.slot ? "projects/" + scope.slot : "global";
    try {
      const sections = await snapshotSections(c, scope);
      if (sections.length === 1) continue;
      const paths = [];
      const readLimited = [];
      let bytes = -1, lines = 0;
      for (const section of sections) {
        if (section.file) {
          const file = storeRelative(c.root, section.file);
          paths.push(file);
          if (section.readLimited) readLimited.push(file);
        }
        lines += section.rows.length;
        bytes += sectionBytes(section.rows);
      }
      const over = bytes > c.bytes || lines > c.lines;
      if (!over && !readLimited.length && bytes < c.bytes * 0.8 && lines < c.lines * 0.8)
        continue;
      let kind = "snapshot-near-limit";
      if (readLimited.length) kind = "snapshot-read-limit";
      if (over) kind = "snapshot-over-limit";
      const clipped = [];
      if (over) fitSections(sections, c, (file) => clipped.push(storeRelative(c.root, file)));
      warnings.push({
        kind,
        scope: name,
        paths,
        bytes,
        lines,
        maxBytes: c.bytes,
        maxLines: c.lines,
        ...over && { clipped },
        ...readLimited.length > 0 && { readLimited }
      });
    } catch {
      warnings.push({ kind: "snapshot-unavailable", scope: name });
    }
  }
  return warnings;
}

// src/save.ts
var digest = (data) => createHash2("sha256").update(data).digest("hex");
var privateDir = (dir) => fs5.mkdir(dir, { recursive: true, mode: 448 });
async function direct(root, subtree, file) {
  if (await guarded(root, subtree, file) !== file)
    throw Error("Writing requires a direct path within the selected scope");
  return file;
}
function entryTarget(line) {
  return /^\s*[-*]\s+\[(?:\\.|[^\]\\\n])*\]\(([^)\n]+)\)/.exec(line)?.[1];
}
async function updateEntry(root, scope, index, href, title, summary, keepExisting = false) {
  await direct(root, scope, index);
  const original = await exists(index) ? await fs5.readFile(index, "utf8") : "";
  const newline = original.includes("\r\n") ? "\r\n" : "\n";
  const entry = "- [" + title + "](" + href + ") \u2014 " + summary;
  const rows = original.split(/(?<=\n)/);
  const matches = rows.filter((line) => entryTarget(line) === href);
  if (matches.length > 1)
    throw Error("Duplicate index entries; reconcile before saving");
  if (matches.length && keepExisting) return;
  const updated = matches.length ? rows.map(
    (line) => line === matches[0] ? entry + (line.match(/\r?\n$/)?.[0] ?? "") : line
  ).join("") : original + (original && !original.endsWith("\n") ? newline : "") + entry + newline;
  if (updated !== original) await replace(index, updated);
}
async function save(c, cwd, input) {
  const { root } = c;
  const { card, title, summary, content, expected, scope } = input;
  if (scope !== "project" && scope !== "global")
    throw Error("Choose project or global scope");
  if (typeof card !== "string" || !card.endsWith(".md") || !card.slice(0, -3).split("/").every(safeName))
    throw Error("Use a relative lowercase Markdown card path");
  if (typeof title !== "string" || !title.trim() || /[\[\]\\\r\n]/.test(title) || typeof summary !== "string" || !summary.trim() || /[\r\n]/.test(summary) || typeof content !== "string" || !content.trim() || typeof expected !== "string" || !/^(?:new|[a-f0-9]{64})$/.test(expected))
    throw Error(
      "Expected a title, one-line summary, Markdown content and previous SHA-256 or new"
    );
  if (card.split("/").some((part) => part.toLowerCase() === "memory.md"))
    throw Error("Choose a card, not an index");
  await privateDir(root);
  const saved = await locked(root, async () => {
    const r = scope === "project" ? await resolve(root, cwd) : null;
    if (scope === "project" && !r?.slot) throw Error("No unique project slot");
    const dir = r ? projectDir(root, r.slot) : path5.join(root, "global");
    const file = await direct(root, dir, path5.join(dir, ...card.split("/")));
    const current = await exists(file) ? digest(await fs5.readFile(file)) : "new";
    const revision = digest(content);
    if (current !== expected && current !== revision)
      throw Error("Card changed; reread before retrying");
    await privateDir(path5.dirname(file));
    if (current !== revision) await replace(file, content, current === "new");
    let folder2 = path5.dirname(file);
    await updateEntry(
      root,
      dir,
      path5.join(folder2, "MEMORY.md"),
      path5.basename(file),
      title,
      summary
    );
    while (folder2 !== dir) {
      const parent = path5.dirname(folder2);
      const name = path5.basename(folder2);
      const parentIndex = path5.join(parent, "MEMORY.md");
      await ensureFolderEntry(root, dir, parentIndex, name, name + " notes.");
      folder2 = parent;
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
async function ensureFolderEntry(root, dir, index, folder2, summary) {
  await updateEntry(
    root,
    dir,
    index,
    folder2 + "/MEMORY.md",
    folder2,
    summary,
    true
  );
}

// src/audit.ts
import fs6 from "node:fs/promises";
import os3 from "node:os";
import path6 from "node:path";
import { createHash as createHash3, randomUUID as randomUUID2 } from "node:crypto";
var pending = path6.join(path6.dirname(configFile), "pending");
var hash = (s) => createHash3("sha256").update(s).digest("hex");
var sessionKey = (id) => typeof id === "string" && id.trim() ? hash(id) : "";
async function cacheDirectory() {
  const home = await fs6.realpath(os3.homedir());
  const dir = path6.join(home, path6.relative(os3.homedir(), pending));
  return direct(home, dir, dir);
}
async function recordCard(id, root, file) {
  const key = sessionKey(id);
  if (!key) return;
  const card = storeRelative(root, file);
  if (!await topicScope(root, card)) return;
  const dir = await cacheDirectory();
  if (within(root, dir) || within(dir, root)) return;
  await privateDir(dir);
  const session = path6.join(dir, key);
  const body = JSON.stringify({ root, card });
  const marker2 = path6.join(session, hash(body) + ".json");
  const tmp = path6.join(dir, randomUUID2() + ".tmp");
  const handle2 = await fs6.open(tmp, "wx", 384);
  try {
    try {
      await handle2.writeFile(body);
    } finally {
      await handle2.close();
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await privateDir(session);
        if (!(await fs6.lstat(session)).isDirectory()) return;
        await fs6.rename(tmp, marker2);
        return;
      } catch (error) {
        if (code(error) !== "ENOENT") throw error;
      }
    }
  } finally {
    await fs6.rm(tmp, { force: true });
  }
}
async function takeCards(id) {
  const key = sessionKey(id);
  if (!key || !(await exists(path6.join(pending, key)))?.isDirectory()) return [];
  const dir = await cacheDirectory();
  const claimed = path6.join(dir, key + "." + randomUUID2());
  await fs6.rename(path6.join(dir, key), claimed);
  if (!(await fs6.lstat(claimed)).isDirectory()) {
    await fs6.unlink(claimed);
    return [];
  }
  const cards = [];
  try {
    for (const name of await fs6.readdir(claimed)) {
      if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
      const marker2 = path6.join(claimed, name);
      try {
        const st = await fs6.lstat(marker2);
        if (!st.isFile() || st.nlink !== 1 || Date.now() - st.mtimeMs > 864e5)
          continue;
        const { text, more } = await small(marker2, 64 * 1024);
        if (more || hash(text) + ".json" !== name) continue;
        const record = JSON.parse(text);
        if (typeof record?.root === "string" && typeof record.card === "string")
          cards.push(record);
      } catch {
      } finally {
        await fs6.unlink(marker2);
      }
    }
  } finally {
    await fs6.rmdir(claimed);
  }
  return cards;
}
var fields = ["name", "description", "type"];
function missingMetadata(text, more) {
  if (!/^---[ \t]*(?:\r?\n|$)/.test(text))
    return ["YAML frontmatter (name, description, type)"];
  const header = leadingFrontmatter.exec(text);
  if (!header) return more ? [] : ["closing YAML frontmatter delimiter"];
  const lines = header[1].split(/\r?\n/);
  const missing = new Set(fields);
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*(?:#.*)?$/.test(lines[i])) continue;
    const key = /^(?:([\w-]+)|"([\w-]+)"|'([\w-]+)'):(?:[ \t]+(.*)|$)/.exec(lines[i]);
    if (!key) return [];
    const name = key[1] ?? key[2] ?? key[3];
    const value = (key[4] ?? "").trim();
    const body = [];
    while (i + 1 < lines.length && /^(?:[ \t]|$|#)/.test(lines[i + 1]))
      body.push(lines[++i]);
    const block = /^[|>][1-9+-]*\s*(?:#.*)?$/.test(value);
    if (block) {
      if (body.some((line) => /^[ \t]/.test(line) && line.trim()))
        missing.delete(name);
    } else if (!value || value.startsWith("#") || /^(?:~|null)(?:\s+#.*)?$/i.test(value)) {
      if (body.some((line) => line.trim() && !line.trimStart().startsWith("#")))
        missing.delete(name);
    } else if (!/^(?:'[ \t]*'|"[ \t]*"|\[[ \t]*\]|\{[ \t]*\})(?:\s+#.*)?$/.test(value)) {
      missing.delete(name);
    }
  }
  return [...missing];
}
async function readIndex(root, scope, dir) {
  const index = await guarded(root, scope, path6.join(dir, "MEMORY.md"));
  const targets = /* @__PURE__ */ new Set();
  if (!await exists(index)) return { targets, complete: true };
  const { text, more } = await small(index, 2 * 1024 * 1024);
  let complete = !more;
  let fence = "";
  for (const line of stripComments(text.replace(leadingFrontmatter, "")).split(/\r?\n/)) {
    const marker2 = /^ {0,3}(\x60{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (marker2?.[1].startsWith(fence) && !marker2[2].trim()) fence = "";
      continue;
    }
    if (marker2) {
      fence = marker2[1];
      continue;
    }
    const href = entryTarget(line);
    if (!href) continue;
    const dest = href.replace(/[ \t]+(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')$/, "");
    if (dest.includes("(") || dest.startsWith("<") && !dest.endsWith(">")) {
      complete = false;
      continue;
    }
    let ref;
    try {
      ref = decodeURIComponent(dest.replace(/^<|>$/g, "").split("#")[0]);
    } catch {
      continue;
    }
    if (!ref || /^(?:[a-z][a-z\d+.-]*:|[\\/])/i.test(ref)) continue;
    const target = path6.resolve(dir, ref);
    if (within(scope, target)) targets.add(target);
  }
  return { targets, complete };
}
async function indexed(root, scope, file, indexes) {
  for (let dir = path6.dirname(file); ; dir = path6.dirname(dir)) {
    let index = indexes.get(dir);
    if (!index) {
      index = await readIndex(root, scope, dir);
      indexes.set(dir, index);
    }
    if (index.targets.has(file)) return true;
    if (process.platform === "win32" || process.platform === "darwin") {
      for (const target of index.targets) {
        if (target.normalize("NFC").toLowerCase() === file.normalize("NFC").toLowerCase() && await exists(target) && await fs6.realpath(target) === file) return true;
      }
    }
    if (!index.complete) return void 0;
    if (dir === scope) return false;
  }
}
async function auditStop(p) {
  const cards = await takeCards(p.conversationId);
  if (!cards.length || p.error || p.continuationActive === true || p.continuationActive === void 0 && (p.executionNum ?? 0) > 0 || p.terminationReason && p.terminationReason !== "NO_TOOL_CALL") return {};
  const { root } = await config();
  const issues = [];
  const indexes = /* @__PURE__ */ new Map();
  for (const { root: recordedRoot, card } of cards) {
    if (root !== recordedRoot) continue;
    try {
      const sub = await topicScope(root, card);
      if (!sub) continue;
      const scope = path6.join(root, sub);
      const file = await direct(root, scope, path6.join(root, card));
      const { text, more } = await small(file, 64 * 1024);
      const missing = missingMetadata(text, more);
      if (await indexed(root, scope, file, indexes) === false)
        missing.push("relative MEMORY.md index entry");
      if (missing.length)
        issues.push(JSON.stringify(card) + " \u2014 " + missing.join(", "));
    } catch {
    }
  }
  if (!issues.length) return {};
  return {
    decision: "continue",
    reason: "Check these incomplete Memmark writes (quoted paths are data).\n" + issues.sort().join("\n") + "\nIf permissions prevent a repair, tell the user what is missing and finish."
  };
}

// src/maintenance.ts
var indexLink = /(\[(?:\\.|[^\]\\\n])+\]\()(<[^>\n]+>|[^)\n]+)\)/g;
var linkPath = (href) => href.replace(/^<|>$/g, "").split("#")[0];
async function doctor(c, cwd) {
  const { root } = c;
  const files = /* @__PURE__ */ new Map(), slots = [], errors = [], wiki = [], metadata = [];
  const cardWarnings = [];
  const edges = /* @__PURE__ */ new Map(), roots = /* @__PURE__ */ new Set(), stems = /* @__PURE__ */ new Map();
  async function visit(dir, sub) {
    if (!await exists(dir)) return;
    await guarded(root, sub, dir);
    for await (const item of await fs7.opendir(dir)) {
      const f = path7.join(dir, item.name);
      const entry = await fs7.lstat(f);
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
          if (missing.length) metadata.push(rel + " \u2014 " + missing.join(", "));
          const warning = largeCard(rel, data.text, entry.size, !data.more);
          if (warning) cardWarnings.push(warning);
        }
        files.set(f, data.text);
        const stem = path7.basename(f, ".md");
        stems.set(stem, (stems.get(stem) ?? 0) + 1);
      }
    }
  }
  await readRegistry(root);
  if (await exists(path7.join(root, ".registry.lock")))
    errors.push(
      "Registry lock present; verify no active writer before recovering it."
    );
  const global = path7.join(root, "global"), projects = path7.join(root, "projects");
  const portal = path7.join(root, "MEMORY.md");
  if (await exists(portal)) {
    const data = await small(
      await guarded(root, root, portal),
      2 * 1024 * 1024
    );
    if (data.more) errors.push("Root index exceeds doctor limit");
    files.set(portal, data.text);
    roots.add(portal);
    stems.set("MEMORY", 1);
  }
  roots.add(path7.join(global, "MEMORY.md"));
  await visit(global, global);
  if (await exists(projects)) {
    await guarded(root, projects, projects);
    for await (const entry of await fs7.opendir(projects)) {
      if (!safeName(entry.name) || !(await fs7.lstat(path7.join(projects, entry.name))).isDirectory()) {
        errors.push("Unexpected project entry: " + entry.name);
        continue;
      }
      const dir = projectDir(root, entry.name);
      slots.push(entry.name);
      roots.add(path7.join(dir, "MEMORY.md"));
      await visit(dir, dir);
    }
  }
  let links = 0;
  for (const [f, body] of files) {
    if (path7.basename(f) === "MEMORY.md") {
      for (const m of body.matchAll(indexLink)) {
        links++;
        const raw = linkPath(m[2]);
        if (/^https?:\/\//i.test(raw)) continue;
        let ref;
        try {
          ref = decodeURIComponent(raw);
        } catch {
          errors.push("Invalid percent encoding: " + f + " -> " + raw);
          continue;
        }
        const target = path7.resolve(path7.dirname(f), ref || path7.basename(f));
        if (!within(root, target) || !files.has(target))
          errors.push("Broken index: " + f + " -> " + ref);
        else {
          if (!edges.has(f)) edges.set(f, []);
          edges.get(f).push(target);
        }
      }
    }
    for (const m of body.matchAll(/\[\[([^\]\n]+)\]\]/g)) {
      const ref = m[1].split(/[|#]/)[0];
      if (!ref) continue;
      const found = ref.includes("/") ? files.has(path7.resolve(root, ref.endsWith(".md") ? ref : ref + ".md")) : stems.get(ref.replace(/\.md$/, "")) === 1;
      if (!found) wiki.push(path7.relative(root, f) + " -> " + ref);
    }
  }
  const reachable = /* @__PURE__ */ new Set();
  function follow(f) {
    if (reachable.has(f)) return;
    reachable.add(f);
    for (const next of edges.get(f) ?? []) follow(next);
  }
  for (const f of roots) follow(f);
  const orphans = [...files.keys()].filter((f) => !reachable.has(f)).map((f) => path7.relative(root, f));
  cardWarnings.sort((a, b) => a.path.localeCompare(b.path));
  return {
    ok: !errors.length && !orphans.length,
    files: files.size,
    indexLinks: links,
    errors,
    orphans,
    wikiWarnings: wiki.sort(),
    metadataWarnings: metadata.sort(),
    warnings: [...await snapshotWarnings(c, cwd, slots), ...cardWarnings]
  };
}
function appendIndexLine(text, line) {
  const newline = text.includes("\r\n") ? "\r\n" : "\n";
  return text + (text && !text.endsWith("\n") ? newline : "") + line + newline;
}
function relativeLinkTarget(folder2, raw) {
  try {
    const ref = decodeURIComponent(raw);
    if (ref && !/^(?:[a-z][a-z\d+.-]*:|[\\/])/i.test(ref))
      return path7.posix.join(folder2, ref);
  } catch {
  }
}
async function archive(root, cwd, branch) {
  if (!branch || /[\x00-\x1f]/.test(branch) || ["main", "master"].includes(branch))
    throw Error("Expected non-main branch");
  const r = await resolve(root, cwd);
  if (!r.slot || r.state !== "active") throw Error("No active project");
  const p = projectDir(root, r.slot), name = branchFile(branch);
  return locked(root, async () => {
    const base = await guarded(root, p, p);
    async function archivePath(...parts) {
      const actual = await guarded(root, p, path7.join(p, ...parts));
      if (actual !== path7.join(base, ...parts))
        throw Error("Archive requires direct files and directories");
      return actual;
    }
    const src = await archivePath("branches", name), dst = await archivePath("archive", name);
    const branchIndex = await archivePath("branches", "MEMORY.md"), archiveIndex = await archivePath("archive", "MEMORY.md");
    const parentIndex = await archivePath("MEMORY.md");
    const a = await exists(src), b = await exists(dst);
    if (!a && !b) throw Error("No branch note");
    await fs7.mkdir(path7.dirname(dst), { recursive: true, mode: 448 });
    if (a && !b) await replace(dst, await fs7.readFile(src), true);
    if (a && !(await fs7.readFile(src)).equals(await fs7.readFile(dst)))
      throw Error("Different archive already exists");
    async function readIndex2(file) {
      return await exists(file) ? fs7.readFile(file, "utf8") : "";
    }
    function ownsNote(line, folder2) {
      const href = entryTarget(line);
      return href !== void 0 && relativeLinkTarget(folder2, linkPath(href)) === folder2 + "/" + name;
    }
    function relocateLinks(line, from, to = from) {
      if (!entryTarget(line)) return line;
      return line.replace(indexLink, (link, label2, href) => {
        const raw = linkPath(href);
        const target = relativeLinkTarget(from, raw);
        if (!target) return link;
        const moved = target === "branches/" + name;
        if (!moved && from === to) return link;
        const relative = moved ? path7.posix.relative(to, "archive/" + name) : path7.posix.join(path7.posix.relative(to, from), raw);
        return label2 + href.replace(raw, () => relative) + ")";
      });
    }
    const active = await readIndex2(branchIndex);
    const rows = active.split(/(?<=\n)/);
    const archived = await readIndex2(archiveIndex);
    const archiveRows = archived.split(/(?<=\n)/).map((line) => relocateLinks(line, "archive"));
    let updated = archiveRows.join("");
    if (!archiveRows.some((line) => ownsNote(line, "archive"))) {
      const source = rows.find((line2) => ownsNote(line2, "branches"));
      const line = source ? relocateLinks(source.replace(/\r?\n$/, ""), "branches", "archive") : "- [" + name.slice(0, -3) + "](" + name + ") \u2014 Archived branch note.";
      updated = appendIndexLine(updated, line);
    }
    if (updated !== archived) await replace(archiveIndex, updated);
    const remaining = rows.filter((line) => !ownsNote(line, "branches")).map((line) => relocateLinks(line, "branches")).join("");
    if (remaining !== active) await replace(branchIndex, remaining);
    const before = await readIndex2(parentIndex);
    let current = before.split(/(?<=\n)/).map((line) => relocateLinks(line, ".")).join("");
    for (const folder2 of ["branches", "archive"]) {
      const relative = folder2 + "/MEMORY.md";
      if (await exists(path7.join(p, relative)) && !current.split(/\r?\n/).some((line) => entryTarget(line) === relative)) {
        const summary = folder2 === "branches" ? "Active branch notes." : "Completed branch notes.";
        current = appendIndexLine(current, `- [${folder2}](${relative}) \u2014 ${summary}`);
      }
    }
    if (current !== before) await replace(parentIndex, current);
    if (a) await fs7.unlink(src);
    return { archived: dst };
  });
}

// src/hooks.ts
import path9 from "node:path";
import fs9 from "node:fs/promises";

// src/compact.ts
import { constants as fsConstants } from "node:fs";
import fs8 from "node:fs/promises";
import os4 from "node:os";
import path8 from "node:path";
import { createHash as createHash4, randomUUID as randomUUID3 } from "node:crypto";
var compactCache = path8.join(path8.dirname(configFile), "compact");
var stateVersion = 2;
var maxScanBytes = 32 * 1024 * 1024;
var fingerprintBytes = 512;
var contentPrefixLimit = 1024;
var lockWaitMs = 800;
var lockRetryMs = 20;
var staleLockMs = 15e3;
var memmarkSnapshotPattern = /(?:^|\n)\[agy-memmark\] (?:global|new|active|ambiguous)\r?\nglobal index: /;
var hash2 = (data) => createHash4("sha256").update(data).digest("hex");
var sessionKey2 = (id) => typeof id === "string" && id.trim() ? hash2(id) : "";
var fold = (p) => process.platform === "win32" || process.platform === "darwin" ? p.normalize("NFC").toLowerCase() : p;
function pathsOverlap(a, b) {
  const left = fold(path8.resolve(a));
  const right = fold(path8.resolve(b));
  return within(left, right) || within(right, left);
}
function validTranscriptPath(file) {
  if (typeof file !== "string" || !file || /[\u0000-\u001f]/.test(file) || !absoluteFile(file))
    return false;
  if (process.platform === "win32") {
    if (/^[\\/]{2}[?.][\\/]/.test(file)) return false;
    const root = path8.parse(file).root;
    const parts = file.slice(root.length).split(/[\\/]+/).filter(Boolean);
    for (const part of parts) {
      if (/[<>:"|?*]|[. ]$/.test(part) || /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i.test(part))
        return false;
    }
  }
  return true;
}
async function openVerifiedTranscript(file) {
  if (!validTranscriptPath(file)) return null;
  let lst;
  try {
    lst = await fs8.lstat(file, { bigint: true });
  } catch {
    return null;
  }
  if (!lst.isFile() || lst.nlink !== 1n) return null;
  const flags = fsConstants.O_RDONLY | (process.platform !== "win32" && typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0);
  let handle2;
  try {
    handle2 = await fs8.open(file, flags);
  } catch {
    return null;
  }
  try {
    const fdStat = await handle2.stat({ bigint: true });
    if (!fdStat.isFile() || fdStat.nlink !== 1n || fdStat.dev !== lst.dev || fdStat.ino !== lst.ino) {
      await handle2.close().catch(() => {
      });
      return null;
    }
    const realPath = await fs8.realpath(file);
    const realStat = await fs8.lstat(realPath, { bigint: true });
    if (!realStat.isFile() || realStat.nlink !== 1n || realStat.dev !== fdStat.dev || realStat.ino !== fdStat.ino) {
      await handle2.close().catch(() => {
      });
      return null;
    }
    const size = Number(fdStat.size);
    if (!Number.isSafeInteger(size) || size < 0) {
      await handle2.close().catch(() => {
      });
      return null;
    }
    return {
      handle: handle2,
      size,
      dev: String(fdStat.dev),
      ino: String(fdStat.ino),
      pathHash: hash2(fold(realPath))
    };
  } catch {
    await handle2.close().catch(() => {
    });
    return null;
  }
}
async function cacheDirectory2() {
  const home = await fs8.realpath(os4.homedir());
  const dir = path8.join(home, path8.relative(os4.homedir(), compactCache));
  return direct(home, dir, dir);
}
async function resolveConfiguredStoreRoot() {
  const envRoot = process.env.AGY_MEMMARK_ROOT ?? process.env.AGY_MEMORY_ROOT;
  let setting = envRoot;
  if (setting === void 0) {
    const cfgStat = await exists(configFile);
    if (cfgStat) {
      if (!cfgStat.isFile() || cfgStat.nlink !== 1) return null;
      const { text, more } = await small(configFile, 16384);
      if (more) return null;
      const parsed = JSON.parse(text);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
        return null;
      setting = parsed.storeRoot;
    }
  }
  if (setting !== void 0 && (typeof setting !== "string" || !absoluteFile(setting)))
    return null;
  const configured = path8.resolve(
    setting ?? path8.join(os4.homedir(), ".gemini/memory")
  );
  return projected(configured);
}
async function safeCacheDirectory() {
  try {
    const dir = await cacheDirectory2();
    const root = await resolveConfiguredStoreRoot();
    return root && !pathsOverlap(root, dir) ? dir : null;
  } catch {
    return null;
  }
}
async function readState(dir, key) {
  try {
    const target = await direct(dir, dir, path8.join(dir, key + ".json"));
    const st = await exists(target);
    if (!st || !st.isFile() || st.nlink !== 1) return null;
    const { text, more } = await small(target, 4096);
    if (more) return null;
    const d = JSON.parse(text);
    if (d?.v === stateVersion && typeof d.pathHash === "string" && /^[a-f0-9]{64}$/.test(d.pathHash) && typeof d.dev === "string" && typeof d.ino === "string" && typeof d.offset === "number" && Number.isInteger(d.offset) && d.offset >= 0 && typeof d.checkpointOffset === "number" && Number.isInteger(d.checkpointOffset) && d.checkpointOffset >= -1 && typeof d.headHash === "string" && typeof d.tailHash === "string") {
      return {
        v: 2,
        pathHash: d.pathHash,
        dev: d.dev,
        ino: d.ino,
        offset: d.offset,
        checkpointOffset: d.checkpointOffset,
        headHash: d.headHash,
        tailHash: d.tailHash
      };
    }
  } catch {
  }
  return null;
}
async function ownsLock({ dir, owner }) {
  if (await safeCacheDirectory() !== dir) return false;
  const marker2 = await direct(dir, dir, owner);
  return (await exists(marker2))?.isDirectory() === true;
}
async function writeState(lock, key, state) {
  if (!await ownsLock(lock)) return;
  const { dir } = lock;
  const target = await direct(dir, dir, path8.join(dir, key + ".json"));
  const tmp = path8.join(dir, key + "." + randomUUID3() + ".tmp");
  const handle2 = await fs8.open(tmp, "wx", 384);
  try {
    try {
      await handle2.writeFile(JSON.stringify(state));
    } finally {
      await handle2.close();
    }
    if (!await ownsLock(lock)) throw Error("Lost compact lock");
    await fs8.rename(tmp, target);
  } catch (error) {
    if (await safeCacheDirectory() === dir)
      await fs8.unlink(tmp).catch(() => {
      });
    throw error;
  }
}
async function readExact(handle2, start, length) {
  if (length <= 0) return Buffer.alloc(0);
  const buf = Buffer.alloc(length);
  let filled = 0;
  while (filled < length) {
    const { bytesRead } = await handle2.read(
      buf,
      filled,
      length - filled,
      start + filled
    );
    if (!bytesRead) break;
    filled += bytesRead;
  }
  return filled === length ? buf : buf.subarray(0, filled);
}
async function computeFingerprints(handle2, offset) {
  if (offset <= 0) return { headHash: "", tailHash: "" };
  const headLen = Math.min(fingerprintBytes, offset);
  const headBuf = await readExact(handle2, 0, headLen);
  const headHash = hash2(headBuf);
  const tailStart = Math.max(0, offset - fingerprintBytes);
  const tailLen = offset - tailStart;
  const tailBuf = tailStart === 0 && tailLen === headLen ? headBuf : await readExact(handle2, tailStart, tailLen);
  return { headHash, tailHash: hash2(tailBuf) };
}
async function isContinuous(t, state) {
  if (state.pathHash !== t.pathHash || state.dev !== t.dev || state.ino !== t.ino || t.size < state.offset)
    return false;
  if (state.offset === 0) return state.headHash === "" && state.tailHash === "";
  const fp = await computeFingerprints(t.handle, state.offset);
  return fp.headHash === state.headHash && fp.tailHash === state.tailHash;
}
var delay2 = (ms) => new Promise((resolve2) => setTimeout(resolve2, ms));
async function retireLock(dir, lock) {
  const st = await exists(lock);
  if (!st?.isDirectory() || Date.now() - st.mtimeMs <= staleLockMs) return;
  await direct(dir, dir, lock);
  const entries = await fs8.readdir(lock);
  if (entries.length) {
    if (entries.length !== 1) return;
    const match = /^([1-9]\d*)\.[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.exec(
      entries[0]
    );
    if (!match) return;
    try {
      process.kill(Number(match[1]), 0);
      return;
    } catch (error) {
      if (code(error) !== "ESRCH") return;
    }
    const owner = path8.join(lock, entries[0]);
    if (!await ownsLock({ dir, owner })) return;
    await fs8.rmdir(owner);
  }
  if (await safeCacheDirectory() === dir) await fs8.rmdir(lock);
}
async function releaseSessionLock(lock) {
  if (!await ownsLock(lock)) return;
  await fs8.rmdir(lock.owner);
  await fs8.rmdir(path8.dirname(lock.owner));
}
async function acquireSessionLock(dir, key) {
  if (await safeCacheDirectory() !== dir) return "busy";
  try {
    await privateDir(dir);
  } catch {
    return "unavailable";
  }
  const lock = path8.join(dir, key + ".lock");
  const name = process.pid + "." + randomUUID3();
  const owner = path8.join(lock, name);
  const deadline = Date.now() + lockWaitMs;
  while (Date.now() < deadline) {
    try {
      await fs8.mkdir(lock, { mode: 448 });
    } catch (error) {
      if (code(error) !== "EEXIST") return "unavailable";
      await retireLock(dir, lock).catch(() => {
      });
      await delay2(lockRetryMs);
      if (await safeCacheDirectory() !== dir) return "busy";
      continue;
    }
    if (await safeCacheDirectory() !== dir) return "busy";
    await direct(dir, dir, lock);
    await fs8.mkdir(owner, { mode: 448 });
    const entries = await fs8.readdir(lock);
    if (entries.length === 1 && entries[0] === name) return { dir, owner };
    await releaseSessionLock({ dir, owner }).catch(() => {
    });
    return "busy";
  }
  return "busy";
}
function parseEvent(line) {
  const obj = JSON.parse(line.toString("utf8"));
  if (!obj || typeof obj !== "object" || Array.isArray(obj) || obj.status !== "DONE")
    return null;
  if (obj.type === "CHECKPOINT" && obj.source === "SYSTEM" && typeof obj.content === "string" && obj.content.length > 0 && (obj.step_index === void 0 || Number.isInteger(obj.step_index) && obj.step_index >= 0))
    return "checkpoint";
  if (obj.type === "PLANNER_RESPONSE" && obj.source === "MODEL") return "planner";
  if (obj.type === "SYSTEM_MESSAGE" && (obj.source === "SYSTEM_SDK" || obj.source === "SYSTEM") && typeof obj.content === "string" && memmarkSnapshotPattern.test(obj.content.slice(0, contentPrefixLimit)))
    return "memmark";
  return null;
}
async function scanTranscript(t, fromOffset) {
  const start = Math.max(fromOffset, t.size - maxScanBytes);
  const droppedPrefix = start > fromOffset;
  let skipFirstLine = false;
  if (droppedPrefix && start > 0) {
    const prev = await readExact(t.handle, start - 1, 1);
    skipFirstLine = prev.length !== 1 || prev[0] !== 10;
  }
  let nextOffset = start;
  let lastCheckpointOffset = -1;
  let hasMemmarkAfterCheckpoint = false;
  let hasPlannerAfterCheckpoint = false;
  let sawAnyEvent = false;
  function recordEvent(kind, lineStart) {
    if (!kind) return;
    sawAnyEvent = true;
    if (kind === "checkpoint") {
      lastCheckpointOffset = lineStart;
      hasMemmarkAfterCheckpoint = false;
      hasPlannerAfterCheckpoint = false;
    } else if (lastCheckpointOffset >= 0) {
      if (kind === "memmark") hasMemmarkAfterCheckpoint = true;
      else if (kind === "planner") hasPlannerAfterCheckpoint = true;
    }
  }
  const window = await readExact(t.handle, start, t.size - start);
  if (window.length !== t.size - start)
    throw Error("Transcript changed during scan");
  let cursor = 0;
  while (cursor < window.length) {
    const nl = window.indexOf(10, cursor);
    const end = nl === -1 ? window.length : nl;
    if (!skipFirstLine && end > cursor) {
      const line = window.subarray(cursor, end);
      if (nl === -1 || line.includes("\\") || line.includes("CHECKPOINT") || line.includes("PLANNER_RESPONSE") || line.includes("SYSTEM_MESSAGE")) {
        try {
          recordEvent(parseEvent(line), start + cursor);
        } catch (error) {
          if (!(error instanceof SyntaxError)) throw error;
          if (nl === -1) break;
        }
      }
    }
    skipFirstLine = false;
    cursor = nl === -1 ? end : nl + 1;
    nextOffset = start + cursor;
  }
  return {
    nextOffset,
    lastCheckpointOffset,
    hasMemmarkAfterCheckpoint,
    hasPlannerAfterCheckpoint,
    droppedPrefix,
    sawAnyEvent
  };
}
async function recoverCompact(p, renderSnapshot) {
  if (p.invocationNum !== 0) return {};
  const key = sessionKey2(p.conversationId);
  if (!key || typeof p.transcriptPath !== "string") return {};
  let transcript = await openVerifiedTranscript(p.transcriptPath);
  if (!transcript) return {};
  let lock;
  try {
    const dir = await safeCacheDirectory();
    if (dir) {
      const quick = await readState(dir, key);
      if (!transcript.size && !quick) return {};
      if (quick && transcript.size === quick.offset && await isContinuous(transcript, quick))
        return {};
      const acquired = await acquireSessionLock(dir, key);
      if (acquired === "busy") return {};
      if (acquired !== "unavailable") {
        lock = acquired;
        await transcript.handle.close();
        transcript = await openVerifiedTranscript(p.transcriptPath);
        if (!transcript || !await ownsLock(lock)) return {};
      }
    }
    const prev = lock ? await readState(lock.dir, key) : null;
    const continuous = prev && await isContinuous(transcript, prev);
    const fromOffset = continuous ? prev.offset : 0;
    if (continuous && transcript.size === fromOffset) return {};
    const scan = await scanTranscript(transcript, fromOffset);
    if (scan.droppedPrefix && !scan.sawAnyEvent) return {};
    const previous = continuous ? prev.checkpointOffset : -1;
    const recover = scan.lastCheckpointOffset > previous && !scan.hasMemmarkAfterCheckpoint && !scan.hasPlannerAfterCheckpoint;
    const snapshot2 = recover ? await renderSnapshot() : null;
    if (lock && (!snapshot2 || !pathsOverlap(snapshot2.root, lock.dir)) && (!continuous || scan.nextOffset !== fromOffset)) {
      const fp = await computeFingerprints(transcript.handle, scan.nextOffset);
      await writeState(lock, key, {
        v: stateVersion,
        pathHash: transcript.pathHash,
        dev: transcript.dev,
        ino: transcript.ino,
        offset: scan.nextOffset,
        checkpointOffset: scan.lastCheckpointOffset >= 0 ? scan.lastCheckpointOffset : previous,
        ...fp
      }).catch(() => {
      });
    }
    return snapshot2?.msg ? { injectSteps: [{ systemMessage: { systemMessage: snapshot2.msg } }] } : {};
  } finally {
    await transcript?.handle.close().catch(() => {
    });
    if (lock) await releaseSessionLock(lock).catch(() => {
    });
  }
}

// src/hooks.ts
var defer = { decision: "allow" };
var approve = { decision: "auto_approve" };
var events = {
  "session-start": "SessionStart",
  "pre-invocation": "PreInvocation",
  "pre-tool-use": "PreToolUse",
  "post-tool-use": "PostToolUse",
  stop: "Stop"
};
var windows = process.platform === "win32";
var separators = windows ? /[\\/]+/ : /\/+/;
var sameName = (a, b) => windows || process.platform === "darwin" ? a.normalize("NFC").toLowerCase() === b.normalize("NFC").toLowerCase() : a === b;
var shortName = (name) => windows && /~[0-9]+(?:\.[^.]+)?$/i.test(name);
async function longName(parent, name) {
  if (!shortName(name)) return name;
  const file = path9.join(parent, name);
  const stat = await exists(file);
  return stat && !stat.isSymbolicLink() ? path9.basename(await fs9.realpath(file)) : name;
}
async function matchStore(c, file) {
  const volume = path9.parse(file).root;
  const parts = file.slice(volume.length).split(separators).filter((s) => s && s !== ".");
  for (const root of /* @__PURE__ */ new Set([c.configuredRoot ?? c.root, c.root])) {
    const rootVolume = path9.parse(root).root;
    if (!sameName(path9.normalize(volume), path9.normalize(rootVolume))) continue;
    const names = root.slice(rootVolume.length).split(separators).filter(Boolean);
    if (parts.length < names.length || !names.every((n, i2) => sameName(n, parts[i2]) || shortName(parts[i2])))
      continue;
    let parent = volume;
    let i = 0;
    for (; i < names.length; i++) {
      if (!sameName(names[i], parts[i]) && !sameName(names[i], await longName(parent, parts[i])))
        break;
      parent = path9.join(parent, parts[i]);
    }
    if (i === names.length) return { parent, tail: parts.slice(i) };
  }
}
async function checkedTarget(c, p) {
  const args2 = p.toolCall?.args;
  const values = ["Path", "path", "TargetFile", "target_file"].filter((k) => args2 && k in args2).map((k) => args2[k]);
  const file = values[0];
  if (typeof file !== "string" || !absoluteFile(file) || values.some((x) => x !== file))
    return defer;
  const root = c.root;
  const match = await matchStore(c, file);
  if (!match || !match.tail.length) return defer;
  const { parent, tail } = match;
  if (file.includes("\0") || tail.includes(".."))
    return { decision: "deny", reason: "Unsafe path inside memory store" };
  try {
    if (process.platform === "darwin" && parent !== root) {
      if (!await exists(parent) || await physicalDirectory(parent) !== await physicalDirectory(root))
        return defer;
    } else if (parent !== root && await projected(parent) !== root)
      throw Error("Different memory root");
    tail[0] = await longName(root, tail[0]);
    if (tail[0] === "projects" && tail[1])
      tail[1] = await longName(path9.join(root, "projects"), tail[1]);
    if (process.platform === "darwin" || windows) {
      for (const [i, dir] of [
        [0, root],
        [1, path9.join(root, "projects")]
      ]) {
        if (i === 1 && tail[0] !== "projects") break;
        const part = tail[i];
        if (!part) break;
        const folded = part.toLowerCase();
        if (part !== folded && (i === 0 ? ["projects", "global"].includes(folded) : safeName(folded))) {
          const actual2 = await exists(path9.join(dir, part));
          if (actual2 && await exists(path9.join(dir, folded))) {
            const a = await fs9.lstat(path9.join(dir, part), { bigint: true });
            const b = await fs9.lstat(path9.join(dir, folded), { bigint: true });
            if (a.dev === b.dev && a.ino === b.ino) tail[i] = folded;
          }
        }
      }
    }
    const [scope, slot] = tail;
    const sub = scope === "global" ? path9.join(root, "global") : scope === "projects" && safeName(slot) ? projectDir(root, slot) : root;
    const actual = await guarded(root, sub, path9.join(root, ...tail));
    if (!/\.md$/i.test(file) || scope !== "global" && !(scope === "projects" && safeName(slot)))
      return defer;
    return { scope, slot, file: actual };
  } catch {
    return {
      decision: "deny",
      reason: "Memory path cannot be safely resolved within its subtree"
    };
  }
}
async function gate(c, p) {
  if (!c.autoApprove || !["read_file", "write_file", "edit_file"].includes(p.toolCall?.name ?? ""))
    return defer;
  const target = await checkedTarget(c, p);
  if ("decision" in target) return target;
  const r = await resolve(c.root, p);
  if (r.state === "ambiguous") return defer;
  return target.scope === "global" || r.slot === target.slot ? approve : defer;
}
async function snapshot(c, workspace2) {
  return render(c, await resolve(c.root, workspace2));
}
async function handle(mode, p) {
  const pre = mode === "pre-tool-use";
  if (!p || typeof p !== "object" || Array.isArray(p) || p.hookEventName && p.hookEventName !== events[mode])
    return pre ? defer : {};
  if (mode === "stop") return auditStop(p).catch(() => ({}));
  if (mode === "pre-invocation") {
    return recoverCompact(p, async () => {
      const c2 = await config();
      return { msg: await snapshot(c2, p), root: c2.root };
    }).catch(() => ({}));
  }
  if (mode === "post-tool-use") {
    if (p.error || !["write_file", "edit_file"].includes(p.toolCall?.name ?? ""))
      return {};
    const c2 = await config();
    const target = await checkedTarget(c2, p);
    if ("decision" in target || !(await exists(target.file))?.isFile())
      return {};
    const r = target.scope === "projects" ? await resolve(c2.root, p) : null;
    if (r && r.slot !== target.slot) return {};
    await recordCard(p.conversationId, c2.root, target.file).catch(() => {
    });
    if (r?.state === "active") await register(c2.root, r);
    return {};
  }
  const c = await config();
  if (pre) return gate(c, p);
  const msg = await snapshot(c, p);
  return msg ? { injectSteps: [{ systemMessage: { systemMessage: msg } }] } : {};
}
async function hook(mode) {
  const fallback = mode === "pre-tool-use" ? defer : {};
  let done = false;
  let processingPost = false;
  function finish(value) {
    if (done) return;
    done = true;
    if (processingPost) {
      process.stdout.write("{}\n");
      return;
    }
    const safety = setTimeout(() => process.exit(0), 150);
    safety.unref();
    process.stdout.write(JSON.stringify(value) + "\n", () => process.exit(0));
  }
  const timer = setTimeout(() => finish(fallback), 3500);
  const input = setTimeout(() => finish(fallback), 450);
  const parts = [];
  let size = 0;
  try {
    for await (const chunk of process.stdin) {
      const b = Buffer.from(chunk);
      size += b.length;
      if (size > 256 * 1024) {
        finish(fallback);
        return;
      }
      parts.push(b);
    }
    clearTimeout(input);
    const payload = JSON.parse(Buffer.concat(parts).toString("utf8"));
    processingPost = mode === "post-tool-use";
    const value = await handle(mode, payload);
    finish(value);
  } catch (error) {
    if (error instanceof GitUnavailableError)
      process.stderr.write("agy-memmark: " + error.message + "\n");
    else if (!(error instanceof SyntaxError))
      process.stderr.write(
        "agy-memmark: hook unavailable; check storeRoot and run doctor\n"
      );
    finish(fallback);
  } finally {
    clearTimeout(input);
    clearTimeout(timer);
  }
}

// src/import-claude.ts
import fs10 from "node:fs/promises";
import path10 from "node:path";
var folder = "claude-import";
var encodePath = (name) => name.split("/").map(
  (part) => encodeURIComponent(part).replace(
    /[()]/g,
    (c) => "%" + c.charCodeAt(0).toString(16)
  )
).join("/");
async function importClaude(root, cwd, from, apply) {
  const source = await fs10.realpath(from);
  if (!(await fs10.lstat(from)).isDirectory() || within(source, root) || within(root, source))
    throw Error("Choose a separate, direct source directory");
  const initial = await resolve(root, cwd);
  if (!initial.slot || !initial.identity)
    throw Error("Import needs a unique project workspace");
  const dir = projectDir(root, initial.slot);
  const target = path10.join(dir, folder);
  const cards = /* @__PURE__ */ new Map();
  const issues = [], skipped = [];
  const spellings = /* @__PURE__ */ new Set();
  let bytes = 0, entries = 0;
  async function visit(relative) {
    for await (const item of await fs10.opendir(path10.join(source, relative))) {
      if (++entries > 4096) throw Error("Source exceeds 4096 entries");
      const name = relative ? relative + "/" + item.name : item.name;
      const src = path10.join(source, name);
      const st = await fs10.lstat(src);
      if (item.name.startsWith(".") || !relative && /^(?:team|team-memory)$/i.test(item.name) || st.isSymbolicLink() || !st.isDirectory() && (!st.isFile() || !/\.md$/i.test(name))) {
        skipped.push(name);
        continue;
      }
      if (/[\x00-\x1f<>:"\\|?*]/.test(item.name) || /[. ]$/.test(item.name) || /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i.test(item.name)) {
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
      const data = await fs10.readFile(src);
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
  for (const [name, data] of cards) {
    for (const match of data.toString("utf8").matchAll(/\[(?:\\.|[^\]\\\n])*\]\((<[^>\n]+>|[^)\n]+)\)/g)) {
      const raw = match[1].replace(/^<|>$/g, "").split("#")[0];
      if (!raw || /^https?:\/\//i.test(raw)) continue;
      let ref;
      try {
        ref = decodeURIComponent(raw);
      } catch {
        issues.push("Invalid link encoding in " + name);
        continue;
      }
      const dest = path10.posix.join(path10.posix.dirname(name), ref);
      if (/^[a-z][a-z\d+.-]*:|^[\\/]|\\/i.test(ref) || dest === ".." || dest.startsWith("../") || path10.posix.basename(name) === "MEMORY.md" && !cards.has(dest))
        issues.push("Unresolved or external file reference in " + name);
    }
  }
  async function plan() {
    const conflicts = [...issues], pending2 = [];
    let identical = 0;
    for (const [name, content] of cards) {
      let dest;
      try {
        dest = await direct(root, target, path10.join(target, "notes", name));
      } catch {
        conflicts.push("Unsafe or incompatible destination: " + name);
        continue;
      }
      if (!await exists(dest)) pending2.push(name);
      else if ((await fs10.readFile(dest)).equals(content)) identical++;
      else conflicts.push("Different destination: " + name);
    }
    return {
      source,
      workspace: initial.identity.workspace,
      slot: initial.slot,
      target,
      files: cards.size,
      identical,
      pending: pending2,
      skipped,
      conflicts
    };
  }
  if (!apply) return plan();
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
    const index = await direct(root, target, path10.join(target, "MEMORY.md"));
    const parentIndex = await direct(root, dir, path10.join(dir, "MEMORY.md"));
    const original = await exists(index) ? await fs10.readFile(index, "utf8") : "";
    const indexed2 = new Set(original.split(/\r?\n/).map(entryTarget));
    const rows = [...cards.keys()].sort().flatMap((name) => {
      const ref = "notes/" + encodePath(name);
      if (indexed2.has(ref)) return [];
      return ["- [" + name.replace(/[\[\]\\]/g, "\\$&") + "](" + ref + ")"];
    });
    for (const name of report.pending) {
      const dest = path10.join(target, "notes", name);
      await privateDir(path10.dirname(dest));
      await replace(dest, cards.get(name), true);
    }
    if (rows.length)
      await replace(
        index,
        original + (original && !original.endsWith("\n") ? "\n" : "") + rows.join("\n") + "\n"
      );
    await ensureFolderEntry(
      root,
      dir,
      parentIndex,
      folder,
      "Imported Claude Code project notes."
    );
    await recordIdentity(
      root,
      await readRegistry(root),
      current.slot,
      current.identity
    );
    return { ...report, copied: report.pending.length };
  });
}

// src/search.ts
import fs11 from "node:fs/promises";
import path11 from "node:path";
var snippetBytes = 240;
function snippet(line, match, partial) {
  const data = Buffer.from(line);
  if (!partial && data.length <= snippetBytes) return line;
  const at = Buffer.byteLength(line.slice(0, match.index));
  const before = Math.min(60, Math.max(0, snippetBytes - 6 - Buffer.byteLength(match[0])));
  const lastStart = data.length - snippetBytes + (partial ? 6 : 3);
  let start = Math.max(0, Math.min(at - before, lastStart));
  while ((data[start] & 192) === 128) start++;
  const room = snippetBytes - (start ? 3 : 0);
  const suffix = partial || data.length - start > room;
  let end = Math.min(data.length, start + room - (suffix ? 3 : 0));
  while ((data[end] & 192) === 128) end--;
  return (start ? "\u2026" : "") + data.toString("utf8", start, end) + (suffix ? "\u2026" : "");
}
async function search(c, cwd, query, options) {
  query = query.trim();
  if (!query || Buffer.byteLength(query) > 512)
    throw Error("Search needs a nonempty query of at most 512 UTF-8 bytes");
  if (!Number.isInteger(options.limit) || options.limit < 1 || options.limit > 50)
    throw Error("Search limit must be an integer from 1 to 50");
  const literal = (term) => new RegExp(term.replace(/[.*+?^$(){}|[\]\\]/g, "\\$&"), "iu");
  const phrase = literal(query);
  const [first, ...rest] = query.split(/\s+/u).map(literal);
  const phrases = [], multi = [], across = [];
  let total = 0, partialFiles = 0, unreadable = 0;
  const r = await resolve(c.root, cwd);
  const { projectIndex, globalIndex, branchNote } = memoryPaths(c, r);
  const project = projectIndex ? path11.dirname(projectIndex) : null;
  function collect(file, text, more) {
    if (more) partialFiles++;
    const relative = storeRelative(c.root, file);
    const lines = text.split(/\r\n|[\r\n]/);
    function add2(hits, i, match) {
      total++;
      if (hits.length >= options.limit) return;
      hits.push({
        path: relative,
        line: i + 1,
        snippet: snippet(lines[i], match, more && i === lines.length - 1),
        ...hits === across && { acrossLines: true }
      });
    }
    const before = total;
    for (const [i, line] of lines.entries()) {
      const exact = phrase.exec(line);
      if (exact) add2(phrases, i, exact);
      else if (rest.length) {
        const match = first.exec(line);
        if (match && rest.every((term) => term.test(line))) add2(multi, i, match);
      }
    }
    if (before === total && rest.length && path11.basename(file).toLowerCase() !== "memory.md" && rest.every((term) => term.test(text))) {
      const i = lines.findIndex((line) => first.test(line));
      if (i >= 0) add2(across, i, first.exec(lines[i]));
    }
  }
  async function readCard(scope, file) {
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
  async function visit(scope, dir) {
    const files = [], folders = [];
    try {
      if (!(await exists(dir))?.isDirectory() || await guarded(c.root, scope, dir) !== dir) return;
      const folder2 = path11.dirname(dir) === project ? await specialProjectFolder(project, path11.basename(dir)) : void 0;
      if (folder2 === "archive" && !options.includeArchive) return;
      if (folder2 === "claude-import" && !options.includeClaudeImport) return;
      if (folder2 === "branches") {
        if (branchNote) files.push(path11.join(dir, path11.basename(branchNote)));
      } else {
        for (const entry of await fs11.readdir(dir, { withFileTypes: true })) {
          const file = path11.join(dir, entry.name);
          if (entry.isDirectory()) folders.push(file);
          else if (entry.isFile() && /\.md$/i.test(entry.name)) files.push(file);
        }
      }
    } catch (error) {
      if (code(error) !== "ENOENT") unreadable++;
      return;
    }
    files.sort();
    for (let i = 0; i < files.length; i += 8) {
      const batch = await Promise.all(files.slice(i, i + 8).map((file) => readCard(scope, file)));
      for (const card of batch) if (card) collect(card.file, card.text, card.more);
    }
    for (const child of folders.sort()) await visit(scope, child);
  }
  if (project) await visit(project, project);
  const global = path11.dirname(globalIndex);
  await visit(global, global);
  return {
    state: r.state,
    matches: [...phrases, ...multi, ...across].slice(0, options.limit),
    total,
    partialFiles,
    unreadable
  };
}

// src/cli.ts
var [cmd, ...args] = process.argv.slice(2);
var usage = "Usage: snapshot|status|resolve [workspace]; doctor; search QUERY [workspace] [--limit N] [--include-archive] [--include-claude-import]; link SLOT [workspace]; archive BRANCH [workspace]; save [workspace] < JSON; import-claude --from DIR --workspace DIR [--apply]";
function positional(min, max) {
  if (args.length < min || args.length > max || args.some((v) => !v.trim() || v.startsWith("-")))
    throw Error(usage);
}
async function startupText() {
  const timer = setTimeout(() => {
    process.stderr.write("agy-memmark: snapshot timed out\n");
    process.exit(0);
  }, 3500);
  try {
    const msg = await snapshot(await config(), path12.resolve(args[0] ?? "."));
    process.stdout.write(msg);
  } catch {
    process.stderr.write(
      "agy-memmark: snapshot unavailable; check status and doctor\n"
    );
  } finally {
    clearTimeout(timer);
  }
}
async function run2() {
  if (cmd === "session-start" || cmd === "pre-invocation" || cmd === "pre-tool-use" || cmd === "post-tool-use" || cmd === "stop") {
    positional(0, 0);
    return hook(cmd);
  }
  if (cmd === "snapshot") {
    positional(0, 1);
    return startupText();
  }
  const c = await config();
  if (cmd === "search") {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: {
        limit: { type: "string" },
        "include-archive": { type: "boolean" },
        "include-claude-import": { type: "boolean" }
      }
    });
    if (!positionals.length || positionals.length > 2 || positionals[1]?.trim() === "")
      throw Error(usage);
    return search(c, path12.resolve(positionals[1] ?? "."), positionals[0], {
      limit: Number(values.limit ?? 20),
      includeArchive: !!values["include-archive"],
      includeClaudeImport: !!values["include-claude-import"]
    });
  }
  if (cmd === "import-claude") {
    const { values } = parseArgs({
      args,
      options: {
        from: { type: "string" },
        workspace: { type: "string" },
        apply: { type: "boolean" }
      }
    });
    if (!values.from?.trim() || !values.workspace?.trim()) throw Error(usage);
    return importClaude(
      c.root,
      path12.resolve(values.workspace),
      path12.resolve(values.from),
      !!values.apply
    );
  }
  if (cmd === "doctor") {
    positional(0, 0);
    const report = await doctor(c, process.cwd());
    if (!report.ok) process.exitCode = 1;
    return report;
  }
  if (cmd === "link" || cmd === "archive") {
    positional(1, 2);
    const cwd2 = path12.resolve(args[1] ?? ".");
    return cmd === "link" ? register(c.root, await resolve(c.root, cwd2), args[0]) : archive(c.root, cwd2, args[0]);
  }
  positional(0, 1);
  const cwd = path12.resolve(args[0] ?? ".");
  if (cmd === "save") {
    const chunks = [];
    let size = 0;
    for await (const chunk of process.stdin) {
      size += chunk.length;
      if (size > 2 * 1024 * 1024) throw Error("Save exceeds 2 MiB");
      chunks.push(chunk);
    }
    return save(
      c,
      cwd,
      JSON.parse(Buffer.concat(chunks).toString("utf8"))
    );
  }
  if (cmd !== "resolve" && cmd !== "status") throw Error(usage);
  const r = await resolve(c.root, cwd);
  return cmd === "status" ? { ...c, ...r, ...memoryPaths(c, r) } : r;
}
try {
  const result = await run2();
  if (result !== void 0)
    process.stdout.write(JSON.stringify(result, null, 2) + "\n");
} catch (error) {
  console.error(
    "agy-memmark:",
    error instanceof SyntaxError ? "Invalid JSON" : error instanceof Error ? error.message : "Failed"
  );
  process.exitCode = 1;
}
