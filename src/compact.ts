import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import {
  absoluteFile,
  code,
  configFile,
  exists,
  projected,
  small,
  within,
} from "./store.js";
import { direct, privateDir } from "./save.js";
import type { WorkspaceInput } from "./identity.js";

const compactCache = path.join(path.dirname(configFile), "compact");
const stateVersion = 2;
const maxScanBytes = 32 * 1024 * 1024;
const fingerprintBytes = 512;
const contentPrefixLimit = 1024;
const lockWaitMs = 800;
const lockRetryMs = 20;
const staleLockMs = 15_000;

const memmarkSnapshotPattern =
  /(?:^|\n)\[agy-memmark\] (?:global|new|active|ambiguous)\r?\nglobal index: /;

const hash = (data: string | Buffer) =>
  createHash("sha256").update(data).digest("hex");

const sessionKey = (id: unknown) =>
  typeof id === "string" && id.trim() ? hash(id) : "";

const fold = (p: string) =>
  process.platform === "win32" || process.platform === "darwin"
    ? p.normalize("NFC").toLowerCase()
    : p;

function pathsOverlap(a: string, b: string) {
  const left = fold(path.resolve(a));
  const right = fold(path.resolve(b));
  return within(left, right) || within(right, left);
}

export type PreInvocationPayload = WorkspaceInput & {
  hookEventName?: string;
  conversationId?: string;
  invocationNum?: number;
  initialNumSteps?: number;
  transcriptPath?: string;
};

type CompactState = {
  v: 2;
  pathHash: string;
  dev: string;
  ino: string;
  offset: number;
  checkpointOffset: number;
  headHash: string;
  tailHash: string;
};

type EventKind = "checkpoint" | "planner" | "memmark" | null;

type ScanResult = {
  nextOffset: number;
  lastCheckpointOffset: number;
  hasMemmarkAfterCheckpoint: boolean;
  hasPlannerAfterCheckpoint: boolean;
  droppedPrefix: boolean;
  sawAnyEvent: boolean;
};

type VerifiedTranscript = {
  handle: fs.FileHandle;
  size: number;
  dev: string;
  ino: string;
  pathHash: string;
};

function validTranscriptPath(file: unknown): file is string {
  if (
    typeof file !== "string" ||
    !file ||
    /[\u0000-\u001f]/.test(file) ||
    !absoluteFile(file)
  )
    return false;
  if (process.platform === "win32") {
    if (/^[\\/]{2}[?.][\\/]/.test(file)) return false;
    const root = path.parse(file).root;
    const parts = file.slice(root.length).split(/[\\/]+/).filter(Boolean);
    for (const part of parts) {
      if (
        /[<>:"|?*]|[. ]$/.test(part) ||
        /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i.test(part)
      )
        return false;
    }
  }
  return true;
}

async function openVerifiedTranscript(
  file: string,
): Promise<VerifiedTranscript | null> {
  if (!validTranscriptPath(file)) return null;
  let lst: Awaited<ReturnType<typeof fs.lstat>>;
  try {
    lst = await fs.lstat(file, { bigint: true });
  } catch {
    return null;
  }
  if (!lst.isFile() || lst.nlink !== 1n) return null;

  const flags =
    fsConstants.O_RDONLY |
    (process.platform !== "win32" && typeof fsConstants.O_NOFOLLOW === "number"
      ? fsConstants.O_NOFOLLOW
      : 0);
  let handle: fs.FileHandle;
  try {
    handle = await fs.open(file, flags);
  } catch {
    return null;
  }
  try {
    const fdStat = await handle.stat({ bigint: true });
    if (
      !fdStat.isFile() ||
      fdStat.nlink !== 1n ||
      fdStat.dev !== lst.dev ||
      fdStat.ino !== lst.ino
    ) {
      await handle.close().catch(() => {});
      return null;
    }
    const realPath = await fs.realpath(file);
    const realStat = await fs.lstat(realPath, { bigint: true });
    if (
      !realStat.isFile() ||
      realStat.nlink !== 1n ||
      realStat.dev !== fdStat.dev ||
      realStat.ino !== fdStat.ino
    ) {
      await handle.close().catch(() => {});
      return null;
    }
    const size = Number(fdStat.size);
    if (!Number.isSafeInteger(size) || size < 0) {
      await handle.close().catch(() => {});
      return null;
    }
    return {
      handle,
      size,
      dev: String(fdStat.dev),
      ino: String(fdStat.ino),
      pathHash: hash(fold(realPath)),
    };
  } catch {
    await handle.close().catch(() => {});
    return null;
  }
}

async function cacheDirectory() {
  const home = await fs.realpath(os.homedir());
  const dir = path.join(home, path.relative(os.homedir(), compactCache));
  return direct(home, dir, dir);
}

async function resolveConfiguredStoreRoot(): Promise<string | null> {
  const envRoot = process.env.AGY_MEMMARK_ROOT ?? process.env.AGY_MEMORY_ROOT;
  let setting: unknown = envRoot;
  if (setting === undefined) {
    const cfgStat = await exists(configFile);
    if (cfgStat) {
      if (!cfgStat.isFile() || cfgStat.nlink !== 1) return null;
      const { text, more } = await small(configFile, 16384);
      if (more) return null;
      const parsed = JSON.parse(text);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
        return null;
      setting = (parsed as Record<string, unknown>).storeRoot;
    }
  }
  if (
    setting !== undefined &&
    (typeof setting !== "string" || !absoluteFile(setting))
  )
    return null;
  const configured = path.resolve(
    (setting as string | undefined) ?? path.join(os.homedir(), ".gemini/memory"),
  );
  return projected(configured);
}

async function safeCacheDirectory(): Promise<string | null> {
  try {
    const dir = await cacheDirectory();
    const root = await resolveConfiguredStoreRoot();
    return root && !pathsOverlap(root, dir) ? dir : null;
  } catch {
    return null;
  }
}

async function readState(dir: string, key: string): Promise<CompactState | null> {
  try {
    const target = await direct(dir, dir, path.join(dir, key + ".json"));
    const st = await exists(target);
    if (!st || !st.isFile() || st.nlink !== 1) return null;
    const { text, more } = await small(target, 4096);
    if (more) return null;
    const d = JSON.parse(text);
    if (
      d?.v === stateVersion &&
      typeof d.pathHash === "string" &&
      /^[a-f0-9]{64}$/.test(d.pathHash) &&
      typeof d.dev === "string" &&
      typeof d.ino === "string" &&
      typeof d.offset === "number" &&
      Number.isInteger(d.offset) &&
      d.offset >= 0 &&
      typeof d.checkpointOffset === "number" &&
      Number.isInteger(d.checkpointOffset) &&
      d.checkpointOffset >= -1 &&
      typeof d.headHash === "string" &&
      typeof d.tailHash === "string"
    ) {
      return {
        v: 2,
        pathHash: d.pathHash,
        dev: d.dev,
        ino: d.ino,
        offset: d.offset,
        checkpointOffset: d.checkpointOffset,
        headHash: d.headHash,
        tailHash: d.tailHash,
      };
    }
  } catch {
    // Corrupt, redirected, or legacy state falls back to cold scan.
  }
  return null;
}

type SessionLock = { dir: string; owner: string };

async function ownsLock({ dir, owner }: SessionLock) {
  if ((await safeCacheDirectory()) !== dir) return false;
  const marker = await direct(dir, dir, owner);
  return (await exists(marker))?.isDirectory() === true;
}

async function writeState(lock: SessionLock, key: string, state: CompactState) {
  if (!(await ownsLock(lock))) return;
  const { dir } = lock;
  const target = await direct(dir, dir, path.join(dir, key + ".json"));
  const tmp = path.join(dir, key + "." + randomUUID() + ".tmp");
  const handle = await fs.open(tmp, "wx", 0o600);
  try {
    try {
      await handle.writeFile(JSON.stringify(state));
    } finally {
      await handle.close();
    }
    if (!(await ownsLock(lock))) throw Error("Lost compact lock");
    await fs.rename(tmp, target);
  } catch (error) {
    if ((await safeCacheDirectory()) === dir)
      await fs.unlink(tmp).catch(() => {});
    throw error;
  }
}

async function readExact(
  handle: fs.FileHandle,
  start: number,
  length: number,
): Promise<Buffer> {
  if (length <= 0) return Buffer.alloc(0);
  const buf = Buffer.alloc(length);
  let filled = 0;
  while (filled < length) {
    const { bytesRead } = await handle.read(
      buf,
      filled,
      length - filled,
      start + filled,
    );
    if (!bytesRead) break;
    filled += bytesRead;
  }
  return filled === length ? buf : buf.subarray(0, filled);
}

async function computeFingerprints(handle: fs.FileHandle, offset: number) {
  if (offset <= 0) return { headHash: "", tailHash: "" };
  const headLen = Math.min(fingerprintBytes, offset);
  const headBuf = await readExact(handle, 0, headLen);
  const headHash = hash(headBuf);
  const tailStart = Math.max(0, offset - fingerprintBytes);
  const tailLen = offset - tailStart;
  const tailBuf =
    tailStart === 0 && tailLen === headLen
      ? headBuf
      : await readExact(handle, tailStart, tailLen);
  return { headHash, tailHash: hash(tailBuf) };
}

async function isContinuous(
  t: VerifiedTranscript,
  state: CompactState,
): Promise<boolean> {
  if (
    state.pathHash !== t.pathHash ||
    state.dev !== t.dev ||
    state.ino !== t.ino ||
    t.size < state.offset
  )
    return false;
  if (state.offset === 0) return state.headHash === "" && state.tailHash === "";
  const fp = await computeFingerprints(t.handle, state.offset);
  return fp.headHash === state.headHash && fp.tailHash === state.tailHash;
}

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// A lock is nonempty while held. A delayed rmdir of an old, empty lock
// cannot remove a replacement owner's marker.
async function retireLock(dir: string, lock: string) {
  const st = await exists(lock);
  if (!st?.isDirectory() || Date.now() - st.mtimeMs <= staleLockMs) return;
  await direct(dir, dir, lock);
  const entries = await fs.readdir(lock);
  if (entries.length) {
    if (entries.length !== 1) return;
    const match =
      /^([1-9]\d*)\.[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.exec(
        entries[0],
      );
    if (!match) return;
    try {
      process.kill(Number(match[1]), 0);
      return;
    } catch (error) {
      if (code(error) !== "ESRCH") return;
    }
    const owner = path.join(lock, entries[0]);
    if (!(await ownsLock({ dir, owner }))) return;
    await fs.rmdir(owner);
  }
  if ((await safeCacheDirectory()) === dir) await fs.rmdir(lock);
}

async function releaseSessionLock(lock: SessionLock) {
  if (!(await ownsLock(lock))) return;
  await fs.rmdir(lock.owner);
  await fs.rmdir(path.dirname(lock.owner));
}

async function acquireSessionLock(
  dir: string,
  key: string,
): Promise<SessionLock | "busy" | "unavailable"> {
  if ((await safeCacheDirectory()) !== dir) return "busy";
  try {
    await privateDir(dir);
  } catch {
    return "unavailable";
  }
  const lock = path.join(dir, key + ".lock");
  const name = process.pid + "." + randomUUID();
  const owner = path.join(lock, name);
  const deadline = Date.now() + lockWaitMs;
  while (Date.now() < deadline) {
    try {
      await fs.mkdir(lock, { mode: 0o700 });
    } catch (error) {
      if (code(error) !== "EEXIST") return "unavailable";
      await retireLock(dir, lock).catch(() => {});
      await delay(lockRetryMs);
      if ((await safeCacheDirectory()) !== dir) return "busy";
      continue;
    }
    if ((await safeCacheDirectory()) !== dir) return "busy";
    await direct(dir, dir, lock);
    await fs.mkdir(owner, { mode: 0o700 });
    // Two creators can meet in a replacement directory during stale cleanup.
    const entries = await fs.readdir(lock);
    if (entries.length === 1 && entries[0] === name) return { dir, owner };
    await releaseSessionLock({ dir, owner }).catch(() => {});
    return "busy";
  }
  return "busy";
}

function parseEvent(line: Buffer): EventKind {
  const obj = JSON.parse(line.toString("utf8"));
  if (
    !obj ||
    typeof obj !== "object" ||
    Array.isArray(obj) ||
    obj.status !== "DONE"
  )
    return null;
  if (
    obj.type === "CHECKPOINT" &&
    obj.source === "SYSTEM" &&
    typeof obj.content === "string" &&
    obj.content.length > 0 &&
    (obj.step_index === undefined ||
      (Number.isInteger(obj.step_index) && obj.step_index >= 0))
  )
    return "checkpoint";
  if (obj.type === "PLANNER_RESPONSE" && obj.source === "MODEL") return "planner";
  if (
    obj.type === "SYSTEM_MESSAGE" &&
    (obj.source === "SYSTEM_SDK" || obj.source === "SYSTEM") &&
    typeof obj.content === "string" &&
    memmarkSnapshotPattern.test(obj.content.slice(0, contentPrefixLimit))
  )
    return "memmark";
  return null;
}

async function scanTranscript(
  t: VerifiedTranscript,
  fromOffset: number,
): Promise<ScanResult> {
  const start = Math.max(fromOffset, t.size - maxScanBytes);
  const droppedPrefix = start > fromOffset;
  let skipFirstLine = false;
  if (droppedPrefix && start > 0) {
    const prev = await readExact(t.handle, start - 1, 1);
    skipFirstLine = prev.length !== 1 || prev[0] !== 0x0a;
  }

  let nextOffset = start;
  let lastCheckpointOffset = -1;
  let hasMemmarkAfterCheckpoint = false;
  let hasPlannerAfterCheckpoint = false;
  let sawAnyEvent = false;

  function recordEvent(kind: EventKind, lineStart: number) {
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

  // The window bounds the allocation. Line slices share its storage, even
  // for a multi-megabyte record or UTF-8 spanning a short read.
  const window = await readExact(t.handle, start, t.size - start);
  if (window.length !== t.size - start)
    throw Error("Transcript changed during scan");
  let cursor = 0;
  while (cursor < window.length) {
    const nl = window.indexOf(0x0a, cursor);
    const end = nl === -1 ? window.length : nl;
    if (!skipFirstLine && end > cursor) {
      const line = window.subarray(cursor, end);
      // A JSON escape can hide an event name. Only skip terminated records
      // that cannot contain one, and always validate an unterminated tail.
      if (
        nl === -1 ||
        line.includes("\\") ||
        line.includes("CHECKPOINT") ||
        line.includes("PLANNER_RESPONSE") ||
        line.includes("SYSTEM_MESSAGE")
      ) {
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
    sawAnyEvent,
  };
}

export async function recoverCompact(
  p: PreInvocationPayload,
  renderSnapshot: () => Promise<{ msg: string; root: string }>,
) {
  if (p.invocationNum !== 0) return {};
  const key = sessionKey(p.conversationId);
  if (!key || typeof p.transcriptPath !== "string") return {};

  let transcript = await openVerifiedTranscript(p.transcriptPath);
  if (!transcript) return {};
  let lock: SessionLock | undefined;
  try {
    const dir = await safeCacheDirectory();
    if (dir) {
      const quick = await readState(dir, key);
      if (!transcript.size && !quick) return {};
      if (
        quick &&
        transcript.size === quick.offset &&
        (await isContinuous(transcript, quick))
      )
        return {};

      const acquired = await acquireSessionLock(dir, key);
      if (acquired === "busy") return {};
      if (acquired !== "unavailable") {
        lock = acquired;
        // A previous owner may have consumed a longer or rotated log.
        await transcript.handle.close();
        transcript = await openVerifiedTranscript(p.transcriptPath);
        if (!transcript || !(await ownsLock(lock))) return {};
      }
    }

    const prev = lock ? await readState(lock.dir, key) : null;
    const continuous = prev && (await isContinuous(transcript, prev));
    const fromOffset = continuous ? prev.offset : 0;
    if (continuous && transcript.size === fromOffset) return {};
    const scan = await scanTranscript(transcript, fromOffset);
    if (scan.droppedPrefix && !scan.sawAnyEvent) return {};

    const previous = continuous ? prev.checkpointOffset : -1;
    const recover =
      scan.lastCheckpointOffset > previous &&
      !scan.hasMemmarkAfterCheckpoint &&
      !scan.hasPlannerAfterCheckpoint;
    const snapshot = recover ? await renderSnapshot() : null;
    if (
      lock &&
      (!snapshot || !pathsOverlap(snapshot.root, lock.dir)) &&
      (!continuous || scan.nextOffset !== fromOffset)
    ) {
      const fp = await computeFingerprints(transcript.handle, scan.nextOffset);
      await writeState(lock, key, {
        v: stateVersion,
        pathHash: transcript.pathHash,
        dev: transcript.dev,
        ino: transcript.ino,
        offset: scan.nextOffset,
        checkpointOffset:
          scan.lastCheckpointOffset >= 0 ? scan.lastCheckpointOffset : previous,
        ...fp,
      }).catch(() => {});
    }
    return snapshot?.msg
      ? { injectSteps: [{ systemMessage: { systemMessage: snapshot.msg } }] }
      : {};
  } finally {
    await transcript?.handle.close().catch(() => {});
    if (lock) await releaseSessionLock(lock).catch(() => {});
  }
}
