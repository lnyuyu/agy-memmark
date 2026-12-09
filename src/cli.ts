import path from "node:path";
import { parseArgs } from "node:util";
import { config } from "./store.js";
import { resolve, register } from "./registry.js";
import { archive, doctor } from "./maintenance.js";
import { hook, snapshot } from "./hooks.js";
import { memoryPaths } from "./render.js";
import { importClaude } from "./import-claude.js";
import { save } from "./save.js";
import { search } from "./search.js";

const [cmd, ...args] = process.argv.slice(2);
const usage =
  "Usage: snapshot|status|resolve [workspace]; doctor; search QUERY [workspace] [--limit N] [--include-archive] [--include-claude-import]; link SLOT [workspace]; archive BRANCH [workspace]; save [workspace] < JSON; import-claude --from DIR --workspace DIR [--apply]";
function positional(min: number, max: number) {
  if (
    args.length < min ||
    args.length > max ||
    args.some((v) => !v.trim() || v.startsWith("-"))
  )
    throw Error(usage);
}
async function startupText() {
  const timer = setTimeout(() => {
    process.stderr.write("agy-memmark: snapshot timed out\n");
    process.exit(0);
  }, 3500);
  try {
    const msg = await snapshot(await config(), path.resolve(args[0] ?? "."));
    process.stdout.write(msg);
  } catch {
    process.stderr.write(
      "agy-memmark: snapshot unavailable; check status and doctor\n",
    );
  } finally {
    clearTimeout(timer);
  }
}
async function run() {
  if (
    cmd === "session-start" ||
    cmd === "pre-invocation" ||
    cmd === "pre-tool-use" ||
    cmd === "post-tool-use" ||
    cmd === "stop"
  ) {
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
      args, allowPositionals: true,
      options: {
        limit: { type: "string" },
        "include-archive": { type: "boolean" },
        "include-claude-import": { type: "boolean" },
      },
    });
    if (!positionals.length || positionals.length > 2 || positionals[1]?.trim() === "")
      throw Error(usage);
    return search(c, path.resolve(positionals[1] ?? "."), positionals[0], {
      limit: Number(values.limit ?? 20),
      includeArchive: !!values["include-archive"],
      includeClaudeImport: !!values["include-claude-import"],
    });
  }
  if (cmd === "import-claude") {
    const { values } = parseArgs({
      args,
      options: {
        from: { type: "string" },
        workspace: { type: "string" },
        apply: { type: "boolean" },
      },
    });
    if (!values.from?.trim() || !values.workspace?.trim()) throw Error(usage);
    return importClaude(
      c.root,
      path.resolve(values.workspace),
      path.resolve(values.from),
      !!values.apply,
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
    const cwd = path.resolve(args[1] ?? ".");
    return cmd === "link"
      ? register(c.root, await resolve(c.root, cwd), args[0])
      : archive(c.root, cwd, args[0]);
  }
  positional(0, 1);
  const cwd = path.resolve(args[0] ?? ".");
  if (cmd === "save") {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of process.stdin) {
      size += chunk.length;
      if (size > 2 * 1024 * 1024) throw Error("Save exceeds 2 MiB");
      chunks.push(chunk);
    }
    return save(
      c,
      cwd,
      JSON.parse(Buffer.concat(chunks).toString("utf8")),
    );
  }
  if (cmd !== "resolve" && cmd !== "status") throw Error(usage);
  const r = await resolve(c.root, cwd);
  return cmd === "status" ? { ...c, ...r, ...memoryPaths(c, r) } : r;
}
try {
  const result = await run();
  if (result !== undefined)
    process.stdout.write(JSON.stringify(result, null, 2) + "\n");
} catch (error) {
  console.error(
    "agy-memmark:",
    error instanceof SyntaxError
      ? "Invalid JSON"
      : error instanceof Error
        ? error.message
        : "Failed",
  );
  process.exitCode = 1;
}
