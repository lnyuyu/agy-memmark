import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  absoluteFile,
  code,
  exists,
  physicalDirectory,
  projected,
  small,
  within,
} from "./store.js";

const run = promisify(execFile);
export class GitUnavailableError extends Error {}
async function git(cwd: string, args: string[]) {
  try {
    const { stdout } = await run(
      "git",
      ["--no-optional-locks", "-C", cwd, ...args],
      {
        timeout: 550,
        maxBuffer: 128 * 1024,
        windowsHide: true,
        env: {
          ...process.env,
          GIT_NO_LAZY_FETCH: "1",
          GIT_TERMINAL_PROMPT: "0",
          GIT_OPTIONAL_LOCKS: "0",
        },
      },
    );
    return stdout.trim();
  } catch (error) {
    if (args[0] === "remote" && code(error) === "ENOENT")
      throw new GitUnavailableError(
        "Cannot verify project origin. Check that git is on the Antigravity host PATH.",
      );
    return "";
  }
}
function label(raw: string) {
  return (
    raw
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48) || "project"
  );
}
export function slug(prefix: string, readable: string, identity: string) {
  return (
    prefix +
    label(readable) +
    "--" +
    createHash("sha256").update(identity).digest("hex").slice(0, 20)
  );
}
export const branchFile = (name: string) => slug("b-", name, name) + ".md";
export const directorySlot = (dir: string) =>
  slug("dir--", path.basename(dir), dir);
// Version 1 keys also determine the directory of a direct-written slot that
// hasn't reached the registry yet. Keep that spelling as a lookup candidate.
function remoteKeys(raw: string, base: string): [string, string] {
  if (!raw || /[\r\n\x00]/.test(raw) || /^[\w+-]+::/.test(raw)) return ["", ""];
  const scp = /^(?:[^@/:]+@)?([^@/:]+):([^/].*)$/.exec(raw);
  if (scp && !path.isAbsolute(raw) && !/^[a-z]:/i.test(raw))
    raw = "ssh://" + scp[1] + "/" + scp[2];
  if (!/^[a-z][\w+.-]*:\/\//i.test(raw)) {
    const file = path.resolve(base, raw);
    return [file, file];
  }
  try {
    const u = new URL(raw);
    if (!["https:", "ssh:", "http:", "git:", "file:"].includes(u.protocol))
      return ["", ""];
    const previous =
      ["github.com", "gitlab.com", "bitbucket.org"].includes(u.hostname) &&
      !u.port &&
      u.pathname.split("/").length >= 3
        ? u.hostname + u.pathname.replace(/\/$/, "").replace(/\.git$/, "")
        : u.protocol + "//" + u.host + u.pathname.replace(/\/$/, "");
    return [networkKey(u), previous];
  } catch {
    return ["", ""];
  }
}
function networkKey(url: URL) {
  const pathname = url.pathname.replace(/\/+$/, "");
  if (url.protocol === "file:") return "file://" + url.host + pathname;
  const host = url.hostname.toLowerCase();
  const repo = pathname.replace(/\.git$/i, "");
  if (
    [
      "github.com",
      "gitlab.com",
      "bitbucket.org",
      "gitee.com",
      "codeberg.org",
    ].includes(host) &&
    !url.port &&
    repo.split("/").length >= 3
  )
    return host + repo.toLowerCase();
  return url.protocol + "//" + host + (url.port ? ":" + url.port : "") + repo;
}
export function upgradeRemoteKey(key: string) {
  if (/^(?:github\.com|gitlab\.com|bitbucket\.org)\//i.test(key)) {
    // v1 already removed one lowercase suffix from hosted keys.
    return (
      key.endsWith(".git") ? key : key.replace(/\.git$/i, "")
    ).toLowerCase();
  }
  return /^(?:https?|ssh|git|file):\/\//i.test(key)
    ? networkKey(new URL(key))
    : key;
}
export type Identity = {
  workspace: string;
  main: string;
  common: string;
  remote: string;
  previousSlot?: string;
  roots: string[];
  branch: string;
  git: boolean;
};
export type WorkspaceInput =
  | string
  | { cwd?: unknown; workspacePaths?: unknown; workspace_paths?: unknown };
async function workspace(input: WorkspaceInput) {
  const payload = typeof input === "string" ? { cwd: input } : input;
  const roots = payload.workspacePaths ?? payload.workspace_paths;
  const paths: string[] = Array.isArray(roots)
    ? roots.filter((p: unknown) => typeof p === "string" && absoluteFile(p))
    : [];
  if (typeof payload.cwd !== "string" || !absoluteFile(payload.cwd)) {
    if (paths.length !== 1) return;
    const cwd = await physicalDirectory(paths[0]);
    return { cwd, workspaceRoot: cwd };
  }
  const cwd = await physicalDirectory(payload.cwd);
  if (!paths.length) return { cwd, workspaceRoot: cwd };
  let workspaceRoot = "";
  for (const p of paths) {
    let candidate: string;
    try {
      candidate = await physicalDirectory(p);
    } catch (error) {
      if (code(error) === "ENOENT" || code(error) === "ENOTDIR") continue;
      throw error;
    }
    if (candidate === cwd) return { cwd, workspaceRoot: cwd };
    const prefix = candidate.endsWith(path.sep) ? candidate : candidate + path.sep;
    if (candidate.length > workspaceRoot.length && cwd.startsWith(prefix))
      workspaceRoot = candidate;
  }
  if (workspaceRoot) return { cwd, workspaceRoot };
}
export async function identify(
  input: WorkspaceInput,
  store: string,
  known: {
    commonDirs: string[];
    remotes: string[];
    rootCommits: string[];
  }[] = [],
): Promise<Identity | null> {
  const location = await workspace(input);
  if (!location) return null;
  const { cwd: start, workspaceRoot } = location;
  const home = await physicalDirectory(os.homedir());
  const homeOrRoot = (dir: string) =>
    dir === home || dir === path.parse(dir).root;
  if (
    !(await fs.stat(start)).isDirectory() ||
    homeOrRoot(start) ||
    within(store, start) ||
    within(await physicalDirectory(os.tmpdir()), start) ||
    within(await projected(path.join(os.homedir(), ".gemini")), start) ||
    (process.env.SystemRoot &&
      within(await projected(process.env.SystemRoot), start))
  )
    return null;
  const result: Identity = {
    workspace: workspaceRoot,
    main: workspaceRoot,
    common: "",
    remote: "",
    roots: [],
    branch: "",
    git: false,
  };
  let top = start;
  while (!(await exists(path.join(top, ".git")))) {
    const parent = path.dirname(top);
    if (parent === top) return homeOrRoot(workspaceRoot) ? null : result;
    top = parent;
  }
  const marker = path.join(top, ".git");
  let dir = marker;
  if (!(await fs.stat(marker)).isDirectory()) {
    const m = /^gitdir: ([^\r\n]+)\s*$/.exec((await small(marker, 16384)).text);
    if (!m) throw Error("Invalid .git file");
    dir = path.resolve(top, m[1]);
  }
  dir = await physicalDirectory(dir);
  const cd = path.join(dir, "commondir");
  const common = (await exists(cd))
    ? await physicalDirectory(
        path.resolve(dir, (await small(cd, 16384)).text.trim()),
      )
    : dir;
  const head = (await small(path.join(dir, "HEAD"), 8192)).text.trim();
  result.workspace = top;
  result.main = path.basename(common) === ".git" ? path.dirname(common) : top;
  if (dir !== common && path.basename(common) !== ".git") {
    const listing = await git(top, ["worktree", "list", "--porcelain", "-z"]);
    const main = /^worktree ([^\x00]+)/.exec(listing)?.[1];
    if (!main || !path.isAbsolute(main))
      throw Error("Cannot identify main worktree");
    result.main = await fs.realpath(main);
  }
  result.common = common;
  result.git = true;
  result.branch = /^ref: refs\/heads\/(.+)$/.exec(head)?.[1] ?? "";
  const conf = await small(path.join(common, "config"), 128 * 1024);
  if (conf.more) throw Error("Git config too large");
  const origin =
    /^\s*\[remote\s+"origin"\]\s*$([\s\S]*?)(?=^\s*\[|(?![\s\S]))/im.exec(
      conf.text,
    );
  const raw = origin && /^\s*url\s*=\s*([^\r\n]+)$/im.exec(origin[1]);
  // Ask Git for its effective fetch URL at first binding and for complex configurations.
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
  if (
    !result.remote &&
    !previous?.rootCommits.length &&
    !(await exists(path.join(common, "shallow")))
  ) {
    const branchRef =
      result.branch &&
      path.join(common, "refs/heads", ...result.branch.split("/"));
    if (
      !result.branch ||
      (branchRef && within(common, branchRef) && (await exists(branchRef))) ||
      (await exists(path.join(common, "packed-refs"))) ||
      (await exists(path.join(common, "reftable")))
    ) {
      result.roots = (await git(top, ["rev-list", "--max-parents=0", "HEAD"]))
        .split(/\s+/)
        .filter((x) => /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(x))
        .sort();
    }
  }
  return result;
}
function remoteSlot(remote: string) {
  return slug("repo--", remote.split("/").slice(-2).join("-"), remote);
}
export function gitSlot(id: Identity) {
  return id.remote ? remoteSlot(id.remote) : directorySlot(id.main);
}
