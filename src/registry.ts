import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import {
  code,
  exists,
  guarded,
  jsonFile,
  projectDir,
  safeName,
} from "./store.js";
import {
  upgradeRemoteKey,
  directorySlot,
  gitSlot,
  identify,
  type Identity,
  type WorkspaceInput,
} from "./identity.js";

type RecordSet = {
  remotes: string[];
  rootCommits: string[];
  commonDirs: string[];
  workspaceDirs: string[];
};
export type Registry = { version: 1 | 2; projects: Record<string, RecordSet> };
const keys = ["remotes", "rootCommits", "commonDirs", "workspaceDirs"] as const;
export async function readRegistry(root: string): Promise<Registry> {
  const file = path.join(root, "registry.json");
  const stat = await exists(file);
  if (!stat) return { version: 2, projects: Object.create(null) };
  if (!stat.isFile() || stat.nlink !== 1) throw Error("Invalid registry file");
  const data = await jsonFile(file, 4 * 1024 * 1024);
  if (
    ![1, 2].includes(data?.version) ||
    !data.projects ||
    Array.isArray(data.projects) ||
    typeof data.projects !== "object"
  )
    throw Error("Unsupported registry");
  for (const [slot, record] of Object.entries(data.projects)) {
    const r = record as RecordSet;
    if (
      !safeName(slot) ||
      !keys.every(
        (k) =>
          Array.isArray(r?.[k]) && r[k].every((x) => typeof x === "string"),
      )
    )
      throw Error("Invalid registry record");
    if (data.version === 1)
      r.remotes = [...new Set(r.remotes.map(upgradeRemoteKey))].sort();
  }
  data.projects = Object.assign(Object.create(null), data.projects);
  return data;
}
async function populated(root: string, slot: string) {
  const dir = projectDir(root, slot);
  await guarded(root, dir, dir);
  if (!(await exists(dir))) return false;
  const index = path.join(dir, "MEMORY.md");
  if (await exists(index))
    return (await fs.stat(await guarded(root, dir, index))).isFile();
  let count = 0;
  async function visit(folder: string): Promise<boolean> {
    for await (const item of await fs.opendir(folder)) {
      if (++count > 2048)
        throw Error("Project inventory exceeds startup budget");
      const file = path.join(folder, item.name);
      const entry = await fs.lstat(file);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory() && (await visit(file))) return true;
      if (/\.md$/i.test(item.name)) {
        const actual = await guarded(root, dir, file);
        const stat = await fs.stat(actual);
        if (stat.isFile() && (item.name === "MEMORY.md" || stat.size > 0))
          return true;
      }
    }
    return false;
  }
  return visit(dir);
}
export type Resolution = {
  state: "global" | "new" | "active" | "ambiguous";
  slot: string;
  candidates: string[];
  identity: Identity | null;
};
async function choose(
  root: string,
  registry: Registry,
  id: Identity | null,
): Promise<Resolution> {
  if (!id) return { state: "global", slot: "", candidates: [], identity: null };
  const slots = new Set<string>();
  let conflict = false;
  for (const [slot, r] of Object.entries(registry.projects)) {
    const remote = !!id.remote && r.remotes.includes(id.remote);
    const local =
      r.workspaceDirs.includes(id.workspace) ||
      r.workspaceDirs.includes(id.main) ||
      (!!id.common && r.commonDirs.includes(id.common));
    if (remote || local) slots.add(slot);
    if (local && id.remote && r.remotes.length && !remote) conflict = true;
  }
  const preferred = gitSlot(id);
  for (const s of new Set([
    preferred,
    id.previousSlot ?? preferred,
    directorySlot(id.workspace),
    directorySlot(id.main),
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
    slot: ambiguous ? "" : (candidates[0] ?? preferred),
    candidates,
    identity: id,
  };
}
export async function resolve(root: string, workspace: WorkspaceInput) {
  const registry = await readRegistry(root);
  const id = await identify(workspace, root, Object.values(registry.projects));
  return choose(root, registry, id);
}
function add(registry: Registry, slot: string, id: Identity) {
  const r = (registry.projects[slot] ??= {
    remotes: [],
    rootCommits: [],
    workspaceDirs: [],
    commonDirs: [],
  });
  const before = JSON.stringify(r);
  const delta = {
    remotes: [id.remote],
    rootCommits: id.roots,
    workspaceDirs: [id.workspace, id.main],
    commonDirs: [id.common],
  };
  for (const k of keys)
    r[k] = [...new Set([...r[k], ...delta[k].filter(Boolean)])].sort();
  const upgraded = registry.version === 1;
  registry.version = 2;
  return upgraded || before !== JSON.stringify(r);
}
export async function locked<T>(
  root: string,
  work: () => Promise<T>,
  onBusy?: () => T,
) {
  const lock = path.join(root, ".registry.lock");
  const deadline = Date.now() + 650;
  for (;;) {
    try {
      await fs.mkdir(lock, { mode: 0o700 });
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
    await fs.rmdir(lock);
  }
}
async function renameReplacement(tmp: string, file: string) {
  const waits = [10, 20, 40];
  let firstError: unknown;
  for (let attempt = 0; ; attempt++) {
    try {
      await fs.rename(tmp, file);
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

export async function replace(
  file: string,
  data: string | Buffer,
  exclusive = false,
) {
  const tmp = file + "." + randomUUID() + ".tmp";
  const handle = await fs.open(tmp, "wx", 0o600);
  try {
    try {
      await handle.writeFile(data);
      await handle.sync();
    } finally {
      await handle.close();
    }
    if (exclusive) {
      try {
        await fs.link(tmp, file);
      } catch (error) {
        if (
          !["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS"].includes(
            code(error) ?? "",
          )
        )
          throw error;
        await fs.copyFile(tmp, file, fs.constants.COPYFILE_EXCL);
      }
    } else await renameReplacement(tmp, file);
  } catch (error) {
    // A locked temp file must not mask the original write error.
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
  await fs.rm(tmp, { force: true });
}
export async function register(
  root: string,
  initial: Resolution,
  explicit?: string,
): Promise<Resolution> {
  const id = initial.identity;
  if (!id && explicit) throw Error("No project identity to link");
  if (!id || (!explicit && initial.state !== "active")) return initial;
  if (explicit && (!safeName(explicit) || !(await populated(root, explicit))))
    throw Error("link requires an existing Markdown slot");
  const registry = await readRegistry(root);
  if (!explicit && !add(registry, initial.slot, id)) return initial;
  return locked(
    root,
    async () => {
      const latest = await readRegistry(root);
      const resolved = await choose(root, latest, id);
      if (
        !explicit &&
        (resolved.state !== "active" || resolved.slot !== initial.slot)
      )
        return resolved;
      const slot = explicit ?? resolved.slot;
      if (explicit && resolved.candidates.some((other) => other !== slot))
        throw Error(
          "Conflicting slots; reconcile their content before linking",
        );
      await recordIdentity(root, latest, slot, id);
      return { ...resolved, slot, state: "active" as const };
    },
    explicit ? undefined : () => initial,
  );
}

// Caller holds the store lock, which also serializes card and index writes.
export async function recordIdentity(
  root: string,
  registry: Registry,
  slot: string,
  id: Identity,
) {
  if (add(registry, slot, id))
    await replace(
      path.join(root, "registry.json"),
      JSON.stringify(registry, null, 2) + "\n",
    );
}
