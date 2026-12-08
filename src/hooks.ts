import path from "node:path";
import fs from "node:fs/promises";
import {
  absoluteFile,
  config,
  type Config,
  exists,
  guarded,
  projected,
  physicalDirectory,
  projectDir,
  safeName,
} from "./store.js";
import { register, resolve } from "./registry.js";
import { GitUnavailableError, type WorkspaceInput } from "./identity.js";
import { render } from "./render.js";
import { auditStop, recordCard, type StopPayload } from "./audit.js";
import { recoverCompact, type PreInvocationPayload } from "./compact.js";

const defer = { decision: "allow" };
const approve = { decision: "auto_approve" };
const events = {
  "session-start": "SessionStart",
  "pre-invocation": "PreInvocation",
  "pre-tool-use": "PreToolUse",
  "post-tool-use": "PostToolUse",
  stop: "Stop",
} as const;
type HookMode = keyof typeof events;
type Payload = StopPayload &
  PreInvocationPayload & {
    hookEventName?: string;
    cwd?: string;
    workspacePaths?: string[];
    workspace_paths?: string[];
    toolCall?: { name?: string; args?: Record<string, unknown> };
  };
const windows = process.platform === "win32";
const separators = windows ? /[\\/]+/ : /\/+/;
const sameName = (a: string, b: string) =>
  windows || process.platform === "darwin"
    ? a.normalize("NFC").toLowerCase() === b.normalize("NFC").toLowerCase()
    : a === b;
const shortName = (name: string) =>
  windows && /~[0-9]+(?:\.[^.]+)?$/i.test(name);

// Expand only the entry's name. Following a junction here would change
// which project's subtree guarded() subsequently checks.
async function longName(parent: string, name: string) {
  if (!shortName(name)) return name;
  const file = path.join(parent, name);
  const stat = await exists(file);
  return stat && !stat.isSymbolicLink()
    ? path.basename(await fs.realpath(file))
    : name;
}
async function matchStore(c: Config, file: string) {
  const volume = path.parse(file).root;
  const parts = file
    .slice(volume.length)
    .split(separators)
    .filter((s) => s && s !== ".");
  for (const root of new Set([c.configuredRoot ?? c.root, c.root])) {
    const rootVolume = path.parse(root).root;
    if (!sameName(path.normalize(volume), path.normalize(rootVolume))) continue;
    const names = root
      .slice(rootVolume.length)
      .split(separators)
      .filter(Boolean);
    if (
      parts.length < names.length ||
      !names.every((n, i) => sameName(n, parts[i]) || shortName(parts[i]))
    )
      continue;
    let parent = volume;
    let i = 0;
    for (; i < names.length; i++) {
      if (
        !sameName(names[i], parts[i]) &&
        !sameName(names[i], await longName(parent, parts[i]))
      )
        break;
      parent = path.join(parent, parts[i]);
    }
    if (i === names.length) return { parent, tail: parts.slice(i) };
  }
}
async function checkedTarget(
  c: Config,
  p: Payload,
): Promise<
  | { decision: string; reason?: string }
  | { scope: string; slot: string; file: string }
> {
  const args = p.toolCall?.args;
  const values = ["Path", "path", "TargetFile", "target_file"]
    .filter((k) => args && k in args)
    .map((k) => args![k]);
  const file = values[0];
  if (
    typeof file !== "string" ||
    !absoluteFile(file) ||
    values.some((x) => x !== file)
  )
    return defer;
  const root = c.root;
  const match = await matchStore(c, file);
  if (!match || !match.tail.length) return defer;
  const { parent, tail } = match;
  if (file.includes("\0") || tail.includes(".."))
    return { decision: "deny", reason: "Unsafe path inside memory store" };
  try {
    if (process.platform === "darwin" && parent !== root) {
      if (
        !(await exists(parent)) ||
        (await physicalDirectory(parent)) !== (await physicalDirectory(root))
      )
        return defer;
    } else if (parent !== root && (await projected(parent)) !== root)
      throw Error("Different memory root");
    tail[0] = await longName(root, tail[0]);
    if (tail[0] === "projects" && tail[1])
      tail[1] = await longName(path.join(root, "projects"), tail[1]);
    if (process.platform === "darwin" || windows) {
      for (const [i, dir] of [
        [0, root],
        [1, path.join(root, "projects")],
      ] as const) {
        if (i === 1 && tail[0] !== "projects") break;
        const part = tail[i];
        if (!part) break;
        const folded = part.toLowerCase();
        if (
          part !== folded &&
          (i === 0 ? ["projects", "global"].includes(folded) : safeName(folded))
        ) {
          const actual = await exists(path.join(dir, part));
          if (actual && (await exists(path.join(dir, folded)))) {
            const a = await fs.lstat(path.join(dir, part), { bigint: true });
            const b = await fs.lstat(path.join(dir, folded), { bigint: true });
            if (a.dev === b.dev && a.ino === b.ino) tail[i] = folded;
          }
        }
      }
    }
    const [scope, slot] = tail;
    const sub =
      scope === "global"
        ? path.join(root, "global")
        : scope === "projects" && safeName(slot)
          ? projectDir(root, slot)
          : root;
    const actual = await guarded(root, sub, path.join(root, ...tail));
    if (
      !/\.md$/i.test(file) ||
      (scope !== "global" && !(scope === "projects" && safeName(slot)))
    )
      return defer;
    return { scope, slot, file: actual };
  } catch {
    return {
      decision: "deny",
      reason: "Memory path cannot be safely resolved within its subtree",
    };
  }
}
async function gate(c: Config, p: Payload) {
  if (
    !c.autoApprove ||
    !["read_file", "write_file", "edit_file"].includes(p.toolCall?.name ?? "")
  )
    return defer;
  const target = await checkedTarget(c, p);
  if ("decision" in target) return target;
  const r = await resolve(c.root, p);
  if (r.state === "ambiguous") return defer;
  return target.scope === "global" || r.slot === target.slot ? approve : defer;
}
export async function snapshot(c: Config, workspace: WorkspaceInput) {
  return render(c, await resolve(c.root, workspace));
}
export async function handle(mode: HookMode, p: Payload) {
  const pre = mode === "pre-tool-use";
  if (
    !p ||
    typeof p !== "object" ||
    Array.isArray(p) ||
    (p.hookEventName && p.hookEventName !== events[mode])
  )
    return pre ? defer : {};
  if (mode === "stop") return auditStop(p).catch(() => ({}));
  if (mode === "pre-invocation") {
    return recoverCompact(p, async () => {
      const c = await config();
      return { msg: await snapshot(c, p), root: c.root };
    }).catch(() => ({}));
  }
  if (mode === "post-tool-use") {
    if (
      p.error ||
      !["write_file", "edit_file"].includes(p.toolCall?.name ?? "")
    )
      return {};
    const c = await config();
    const target = await checkedTarget(c, p);
    if ("decision" in target || !(await exists(target.file))?.isFile())
      return {};
    const r = target.scope === "projects" ? await resolve(c.root, p) : null;
    if (r && r.slot !== target.slot) return {};
    // Cache failure must not interfere with binding an authorized native write.
    await recordCard(p.conversationId, c.root, target.file).catch(() => {});
    if (r?.state === "active") await register(c.root, r);
    return {};
  }
  const c = await config();
  if (pre) return gate(c, p);
  const msg = await snapshot(c, p);
  return msg
    ? { injectSteps: [{ systemMessage: { systemMessage: msg } }] }
    : {};
}
export async function hook(mode: HookMode) {
  const fallback = mode === "pre-tool-use" ? defer : {};
  let done = false;
  let processingPost = false;
  function finish(value: unknown) {
    if (done) return;
    done = true;
    if (processingPost) {
      // A timeout can deliver the empty response while register still owns the lock.
      // Let its finally block release the lock before normal process exit.
      process.stdout.write("{}\n");
      return;
    }
    const safety = setTimeout(() => process.exit(0), 150);
    safety.unref();
    process.stdout.write(JSON.stringify(value) + "\n", () => process.exit(0));
  }
  const timer = setTimeout(() => finish(fallback), 3500);
  const input = setTimeout(() => finish(fallback), 450);
  const parts: Buffer[] = [];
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
    // Never echo payloads, remote URLs or note contents.
    if (error instanceof GitUnavailableError)
      process.stderr.write("agy-memmark: " + error.message + "\n");
    else if (!(error instanceof SyntaxError))
      process.stderr.write(
        "agy-memmark: hook unavailable; check storeRoot and run doctor\n",
      );
    finish(fallback);
  } finally {
    clearTimeout(input);
    clearTimeout(timer);
  }
}
