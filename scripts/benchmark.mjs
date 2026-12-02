import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
const cli = fileURLToPath(new URL("../dist/cli.mjs", import.meta.url));
const base = await fs.mkdtemp(
  path.join(process.env.AGY_MEMMARK_TEST_DIR ?? os.tmpdir(), "agy-bench-"),
);
try {
  const [root, cwd, home, tmp] = ["store", "workspace", "home", "temp"].map(
    (n) => path.join(base, n),
  );
  for (const d of [root, cwd, home, tmp]) await fs.mkdir(d);
  const preload = path.join(base, "metrics.cjs");
  await fs.writeFile(
    preload,
    "const proto=require('node:child_process').ChildProcess.prototype,original=proto.spawn;let count=0;proto.spawn=function(opts){if(opts.file==='git')count++;return original.call(this,opts)};process.on('exit',()=>process.stderr.write('git='+count+'\\n'));",
  );
  const env = {
    ...process.env,
    AGY_MEMMARK_ROOT: root,
    AGY_MEMMARK_AUTO_APPROVE: "true",
    HOME: home,
    USERPROFILE: home,
    TMPDIR: tmp,
    TEMP: tmp,
    TMP: tmp,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: path.join(home, ".gitconfig"),
  };
  execFileSync("git", ["-C", cwd, "init", "-q", "-b", "main"], { env });
  execFileSync(
    "git",
    [
      "-C",
      cwd,
      "remote",
      "add",
      "origin",
      "https://github.com/fixtures/benchmark.git",
    ],
    { env },
  );
  const { slot } = JSON.parse(
    execFileSync(process.execPath, [cli, "resolve", cwd], { env }),
  );
  const dir = path.join(root, "projects", slot),
    file = path.join(dir, "MEMORY.md");
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(
    file,
    Array.from(
      { length: 32 },
      (_, i) => "- [本地经验卡片 " + i + "](topic-" + i + ".md)",
    ).join("\n"),
  );
  const commands = {
    SessionStart: "session-start",
    PreToolUse: "pre-tool-use",
    PostToolUse: "post-tool-use",
  };
  function measure(event, target = file) {
    const session = event === "SessionStart";
    const post = event === "PostToolUse";
    const input = JSON.stringify({
      hookEventName: event,
      cwd,
      workspacePaths: [cwd],
      toolCall: session
        ? undefined
        : { name: post ? "write_file" : "read_file", args: { Path: target } },
    });
    const begin = performance.now();
    const r = spawnSync(
      process.execPath,
      ["--require", preload, cli, commands[event]],
      { env, input },
    );
    const ms = performance.now() - begin,
      output = JSON.parse(r.stdout);
    if (
      r.status ||
      !(session
        ? output.injectSteps
        : post
          ? JSON.stringify(output) === "{}"
          : output.decision === "auto_approve")
    )
      throw Error("Unexpected hook response");
    return {
      ms: +ms.toFixed(1),
      bytes: r.stdout.length,
      git: Number(/git=(\d+)/.exec(String(r.stderr))[1]),
    };
  }
  const report = { node: process.version, platform: process.platform };
  for (const name of Object.keys(commands))
    report[name] = { firstUnregistered: measure(name) };
  await fs.access(path.join(root, "registry.json"));
  report.PostToolUse.workspaceFile = measure(
    "PostToolUse",
    path.join(cwd, "README.md"),
  );
  for (const name of Object.keys(commands)) {
    const measurements = Array.from({ length: 25 }, () => measure(name)).sort(
      (a, b) => a.ms - b.ms,
    );
    report[name].registered = {
      samples: measurements.length,
      p50: measurements[12].ms,
      p95: measurements[23].ms,
      maxBytes: Math.max(...measurements.map((x) => x.bytes)),
      gitCalls: measurements.reduce((s, x) => s + x.git, 0),
    };
  }
  console.log(JSON.stringify(report, null, 2));
} finally {
  await fs.rm(base, { recursive: true, force: true });
}
