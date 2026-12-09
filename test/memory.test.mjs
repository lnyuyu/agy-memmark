import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { spawn, spawnSync, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../dist/cli.mjs", import.meta.url));
const data = async (file, text) => {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, text);
};
async function fixture(t) {
  const rawBase = await fs.mkdtemp(
    path.join(process.env.AGY_MEMMARK_TEST_DIR ?? os.tmpdir(), "agy-test-"),
  );
  const base = await fs.realpath(rawBase);
  const root = path.join(base, "store"),
    work = path.join(base, "中文 workspace"),
    home = path.join(base, "home"),
    tmp = path.join(base, "tmp");
  await Promise.all([root, work, home, tmp].map((dir) => fs.mkdir(dir)));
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
  t.after(() => fs.rm(base, { recursive: true, force: true, maxRetries: 3 }));
  async function run(args, input, opts = {}) {
    const p = spawn(process.execPath, [cli, ...args], {
      cwd: work,
      env: { ...env, ...opts.env },
      stdio: "pipe",
    });
    let out = "",
      err = "";
    p.stdout.setEncoding("utf8");
    p.stderr.setEncoding("utf8");
    p.stdout.on("data", (b) => (out += b));
    p.stderr.on("data", (b) => (err += b));
    p.stdin.on("error", () => {});
    if (opts.keepOpen) p.stdin.write(input ?? "");
    else
      p.stdin.end(
        typeof input === "string"
          ? input
          : input === undefined
            ? ""
            : JSON.stringify(input),
      );
    const code = await new Promise((ok, fail) => {
      p.on("error", fail);
      p.on("close", ok);
    });
    if (opts.fail) {
      assert.notEqual(code, 0);
      return err;
    }
    assert.equal(code, 0, err);
    return opts.raw ? out : JSON.parse(out);
  }
  function git(cwd, ...args) {
    return execFileSync(
      "git",
      [
        "-C",
        cwd,
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=test@example.invalid",
        "-c",
        "commit.gpgSign=false",
        ...args,
      ],
      { env, stdio: ["ignore", "pipe", "pipe"] },
    )
      .toString()
      .trim();
  }
  const res = (cwd = work) => run(["resolve", cwd]);
  const session = (cwd = work, opts) =>
    run(
      ["session-start"],
      { hookEventName: "SessionStart", cwd, workspacePaths: [cwd] },
      opts,
    );
  const gate = (file, cwd = work, opts = {}, key = "Path") =>
    run(
      ["pre-tool-use"],
      {
        hookEventName: "PreToolUse",
        cwd,
        workspacePaths: [cwd],
        toolCall: { name: "write_file", args: { [key]: file } },
      },
      opts,
    );
  return { base, rawBase, work, root, home, run, git, res, session, gate, env };
}

function auditHooks(f, conversationId) {
  const common = { conversationId, cwd: f.work, workspacePaths: [f.work] };
  return {
    post: (file, extra = {}) => f.run(["post-tool-use"], {
      ...common, hookEventName: "PostToolUse",
      toolCall: { name: "edit_file", args: { Path: file } }, ...extra,
    }),
    stop: (extra = {}, options) => f.run(["stop"], {
      ...common, hookEventName: "Stop", terminationReason: "NO_TOOL_CALL", ...extra,
    }, options),
  };
}

test("Stop stays silent without a successful native topic write", async (t) => {
  const f = await fixture(t);
  const h = auditHooks(f, "unrelated");
  const { projectIndex } = await f.run(["status"]);
  const project = path.dirname(projectIndex);
  const cache = path.join(f.home, ".gemini/cache/agy-memmark/pending");
  const card = path.join(project, "topic.md");
  await data(card, "Unindexed historical card");
  await h.post(card, { error: "Permission denied" });
  await h.post(card, { toolCall: { name: "read_file", args: { Path: card } } });
  await h.post(card, { conversationId: "" });
  for (const file of [projectIndex, path.join(project, "child/MEMORY.md"),
    ...["branches", "archive", "claude-import"].map(dir => path.join(project, dir, "a.md")),
    path.join(f.root, "projects/other/a.md"), path.join(f.work, "a.md")]) {
    await data(file, "untouched by audit");
    await h.post(file);
  }
  const probe = path.join(f.base, "idle-stop.cjs");
  await data(probe, [
    "const fs = require('node:fs/promises'), path = require('node:path');",
    "const lstat = fs.lstat;",
    "fs.lstat = (file, ...args) => {",
    "  if (path.basename(file) === 'config.json' || file === process.env.AGY_MEMMARK_ROOT) process.exit(91);",
    "  return lstat(file, ...args);",
    "};",
  ].join("\n"));
  assert.deepEqual(await h.stop({}, { env: {
    AGY_MEMMARK_ROOT: path.join(f.base, "offline"),
    NODE_OPTIONS: '--require "' + probe.replaceAll("\\", "/") + '"',
  } }), {});
  assert.equal(await fs.stat(cache).catch(() => null), null);
});

test("Stop consumes concurrent global and project writes once, including writes during continuation", async (t) => {
  const f = await fixture(t);
  const h = auditHooks(f, "topic/one");
  const other = auditHooks(f, "topic/two");
  const { projectIndex } = await f.run(["status"]);
  const a = path.join(path.dirname(projectIndex), "a.md");
  const b = path.join(f.root, "global/b.md");
  await data(a, "---\nname: a\ntype: project\n---\nPRIVATE BODY");
  await data(b, "PRIVATE BODY");
  await fs.mkdir(path.join(f.root, ".registry.lock"));
  await Promise.all([h.post(a), h.post(b), h.post(a)]);
  await h.post(b, { error: "denied" });
  await data(projectIndex, "- [Other](other.md) — See [A](a.md).\n~~~md\n- [Example](a.md)\n~~~\n<!-- - [Old](a.md) -->\n");
  await h.post(projectIndex);
  assert.deepEqual(await other.stop(), {});
  const results = await Promise.all([h.stop(), h.stop()]);
  const reminders = results.filter(x => x.decision === "continue");
  assert.equal(reminders.length, 1);
  assert.equal(results.filter(x => Object.keys(x).length === 0).length, 1);
  const reason = reminders[0].reason;
  assert.match(reason, /a\.md/);
  assert.match(reason, /b\.md/);
  assert.match(reason, /description/);
  assert.match(reason, /MEMORY\.md/);
  assert.match(reason.split("\n").find(line => line.includes("a.md")), /MEMORY\.md/);
  assert.match(reason, /permission/i);
  assert.doesNotMatch(reason, /PRIVATE BODY/);
  assert.deepEqual(await h.stop(), {});
  const pending = path.join(f.home, ".gemini/cache/agy-memmark/pending");
  assert.deepEqual(await fs.readdir(pending), []);
  for (const payload of [
    { continuationActive: true }, { executionNum: 1 },
    { terminationReason: "USER_CANCELED" }, { terminationReason: "MAX_TOKEN_BUDGET_EXCEEDED" },
    { error: "stopped" },
  ]) {
    await h.post(b);
    assert.deepEqual(await h.stop(payload), {});
    assert.deepEqual(await fs.readdir(pending), []);
    assert.deepEqual(await h.stop(), {});
  }
});

test("Stop discards stale, unreadable or redirected targets without auditing another store", async (t) => {
  const f = await fixture(t);
  const h = auditHooks(f, "moved");
  const dir = path.join(f.root, "global/topics");
  const card = path.join(dir, "a.md");
  await data(card, "needs an index");
  await h.post(card);
  const pending = path.join(f.home, ".gemini/cache/agy-memmark/pending");
  const [batch] = await fs.readdir(pending);
  const [marker] = await fs.readdir(path.join(pending, batch));
  const old = new Date(Date.now() - 2 * 86_400_000);
  await fs.utimes(path.join(pending, batch, marker), old, old);
  assert.deepEqual(await h.stop(), {});
  assert.deepEqual(await fs.readdir(pending), []);
  await h.post(card);
  const otherRoot = path.join(f.base, "other-store");
  await data(path.join(otherRoot, "global/topics/a.md"), "another store");
  assert.deepEqual(await h.stop({}, { env: { AGY_MEMMARK_ROOT: otherRoot } }), {});
  assert.deepEqual(await h.stop(), {});
  await h.post(card);
  await fs.rename(dir, path.join(f.root, "global/old-topics"));
  await data(path.join(f.work, "a.md"), "outside store");
  await fs.symlink(f.work, dir, "junction");
  assert.deepEqual(await h.stop(), {});
  assert.deepEqual(await h.stop(), {});
});

test("Stop cache stays outside the store even with overlapping or redirected cache paths", async (t) => {
  const f = await fixture(t);
  const relativeCache = ".gemini/cache/agy-memmark";
  const cache = path.join(f.home, relativeCache);
  const broadCard = path.join(f.home, "global/a.md");
  await data(broadCard, "note");
  await f.run(["post-tool-use"], {
    conversationId: "broad-root", cwd: f.work,
    toolCall: { name: "write_file", args: { Path: broadCard } },
  }, { env: { AGY_MEMMARK_ROOT: f.home } });
  assert.equal(await fs.stat(path.join(cache, "pending")).catch(() => null), null);
  await fs.mkdir(path.dirname(cache), { recursive: true });
  await fs.symlink(f.root, cache, "junction");
  const card = path.join(f.root, "global/a.md");
  await data(card, "note");
  await auditHooks(f, "redirect").post(card);
  assert.equal(await fs.stat(path.join(f.root, "pending")).catch(() => null), null);
});

test("Stop checks final frontmatter and relative primary links only within the card scope", async (t) => {
  const f = await fixture(t);
  const h = auditHooks(f, "index");
  const { projectIndex } = await f.run(["status"]);
  const card = path.join(path.dirname(projectIndex), "decisions", "old card.md");
  const index = path.join(path.dirname(card), "MEMORY.md");
  const good = "\uFEFF---\r\nname: 'Old card'\r\ndescription: >-\r\n  First line\r\n  second line\r\ntype: project\r\n...\r\nBody";
  await data(card, good);
  await h.post(card);
  await data(projectIndex, "- [Card](decisions/old%20card.md#details)\n");
  await h.post(projectIndex);
  assert.deepEqual(await h.stop(), {});
  await data(projectIndex, "- [Decisions](decisions/MEMORY.md)\n");
  await data(index, '- [Card](<old card.md> "existing index title")\n');
  await h.post(card);
  assert.deepEqual(await h.stop(), {});
  await data(card, "---\nname: ' '\ndescription: |\n\ntype: project\n---\nBody");
  await h.post(card);
  const partial = await h.stop({ terminationReason: "" });
  assert.equal(partial.decision, "continue");
  assert.match(partial.reason, /name/);
  assert.match(partial.reason, /description/);
  await data(card, "---\nname: card\n");
  await h.post(card);
  assert.match((await h.stop()).reason, /frontmatter/i);
  await data(card, "---\ndefaults: &defaults\n  name: Card\n  type: project\n  description: From defaults\n<<: *defaults\n---\nBody");
  await h.post(card);
  assert.deepEqual(await h.stop(), {});
  await h.post(card);
  await fs.unlink(card);
  assert.deepEqual(await h.stop(), {});
});

for (const first of ["MEMORY.md", "nested/card.md"])
  test(
    "unregistered " + first + " survives git init and new worktree",
    async (t) => {
      const f = await fixture(t),
        old = await f.res();
      assert.equal(old.state, "new");
      await f.session();
      assert.deepEqual(await fs.readdir(f.root), []);
      await data(path.join(f.root, "projects", old.slot, first), "retained");
      f.git(f.work, "init", "-q", "-b", "main");
      f.git(
        f.work,
        "remote",
        "add",
        "origin",
        "https://github.com/example/project.git",
      );
      assert.equal((await f.res()).slot, old.slot);
      f.git(f.work, "commit", "--allow-empty", "-qm", "fixture");
      const wt = path.join(f.base, "another wt");
      f.git(f.work, "worktree", "add", "-q", "-b", "feat/a", wt);
      const sub = path.join(wt, "sub");
      await fs.mkdir(sub);
      assert.equal((await f.res(sub)).slot, old.slot);
      assert.equal(
        await fs.stat(path.join(f.root, "registry.json")).catch(() => null),
        null,
      );
      await f.run(["post-tool-use"], {
        hookEventName: "PostToolUse",
        cwd: sub,
        workspacePaths: [wt],
        toolCall: {
          name: "write_file",
          args: { Path: path.join(f.root, "projects", old.slot, first) },
        },
      });
      const msg = JSON.stringify(await f.run(["status", sub]));
      assert.ok(msg.includes(old.slot));
      assert.match(msg, /b-feat-a--/);
      assert.deepEqual(await fs.readdir(path.join(f.root, "projects")), [
        old.slot,
      ]);
      const reg = JSON.parse(
        await fs.readFile(path.join(f.root, "registry.json")),
      );
      assert.deepEqual(reg.projects[old.slot].remotes, [
        "github.com/example/project",
      ]);
    },
  );
test("native writes bind a directory slot, then bind Git and reuse it without spawning Git", async (t) => {
  const f = await fixture(t);
  const { slot } = await f.res();
  const file = path.join(f.root, "projects", slot, "decisions", "offline.md");
  const registry = path.join(f.root, "registry.json");
  const post = (cwd, name, opts) =>
    f.run(
      ["post-tool-use"],
      {
        hookEventName: "PostToolUse",
        cwd,
        workspacePaths: [cwd],
        toolCall: { name, args: { Path: file } },
      },
      opts,
    );
  await data(file, "Keep the last response.");
  assert.deepEqual(await post(f.work, "write_file"), {});
  assert.deepEqual(
    JSON.parse(await fs.readFile(registry)).projects[slot].workspaceDirs,
    [f.work],
  );
  f.git(f.work, "init", "-qb", "main");
  f.git(
    f.work,
    "remote",
    "add",
    "origin",
    "https://github.com/example/project.git",
  );
  f.git(f.work, "commit", "--allow-empty", "-qm", "fixture");
  await fs.appendFile(file, "\nOffline clients need it.");
  assert.deepEqual(
    await post(f.work, "edit_file", { env: { AGY_MEMMARK_AUTO_APPROVE: "0" } }),
    {},
  );
  const wt = path.join(f.base, "worktree");
  f.git(f.work, "worktree", "add", "-qb", "feat/offline", wt);
  const log = path.join(f.base, "git-calls.log");
  const probe = path.join(f.base, "count-git.cjs");
  await data(
    probe,
    `const proto = require("node:child_process").ChildProcess.prototype;
const spawn = proto.spawn;
proto.spawn = function(opts) {
  if (opts.file === "git") require("node:fs").appendFileSync(process.env.TEST_GIT_LOG, "git\\n");
  return spawn.call(this, opts);
};`,
  );
  const opts = {
    env: {
      NODE_OPTIONS: '--require "' + probe.replaceAll("\\", "/") + '"',
      TEST_GIT_LOG: log,
    },
  };
  // An unregistered clone needs an effective remote lookup; confirm the probe sees it.
  const clone = path.join(f.base, "clone");
  f.git(f.work, "clone", "-q", f.work, clone);
  await f.run(["resolve", clone], undefined, opts);
  assert.ok((await fs.readFile(log, "utf8")).includes("git"));
  await fs.writeFile(log, "");
  assert.equal((await f.run(["resolve", wt], undefined, opts)).slot, slot);
  await fs.appendFile(file, "\nVerified from a linked worktree.");
  assert.deepEqual(await post(wt, "edit_file", opts), {});
  await f.session(wt, opts);
  assert.equal((await f.gate(file, wt, opts)).decision, "auto_approve");
  assert.equal(await fs.readFile(log, "utf8"), "");
  const records = JSON.parse(await fs.readFile(registry)).projects;
  assert.deepEqual(Object.keys(records), [slot]);
  assert.deepEqual(records[slot].remotes, ["github.com/example/project"]);
  assert.deepEqual(records[slot].workspaceDirs.sort(), [f.work, wt].sort());
});

test("post-tool-use ignores unrelated events, unsafe or missing targets and a busy registry", async (t) => {
  const f = await fixture(t);
  const dir = path.join(f.root, "projects", (await f.res()).slot);
  const file = path.join(dir, "card.md");
  await data(file, "note");
  await data(path.join(dir, "config.json"), "{}");
  await data(path.join(f.root, "projects", "other", "card.md"), "other");
  await data(path.join(f.root, "global", "card.md"), "global");
  await fs.symlink(f.work, path.join(dir, "outside"), "junction");
  await data(path.join(f.work, "external.md"), "external");
  const send = (name, target, extra = {}) =>
    f.run(["post-tool-use"], {
      hookEventName: "PostToolUse",
      cwd: f.work,
      workspacePaths: [f.work],
      toolCall: { name, args: { Path: target } },
      ...extra,
    });
  for (const [name, target, extra] of [
    ["read_file", file],
    ["write_file", file, { error: "denied" }],
    ["edit_file", file, { hookEventName: "PreToolUse" }],
    ["edit_file", path.join(f.work, "external.md")],
    ["write_file", path.join(f.root, "global", "card.md")],
    ["write_file", path.join(f.root, "projects", "other", "card.md")],
    ["write_file", path.join(dir, "absent.md")],
    ["edit_file", path.join(dir, "config.json")],
    ["write_file", path.join(dir, "outside", "external.md")],
    ["write_file", file + path.sep + ".." + path.sep + "card.md"],
  ])
    assert.deepEqual(await send(name, target, extra), {});
  await fs.mkdir(path.join(f.root, ".registry.lock"));
  const busy = spawnSync(process.execPath, [cli, "post-tool-use"], {
    env: f.env,
    encoding: "utf8",
    input: JSON.stringify({
      cwd: f.work,
      toolCall: { name: "edit_file", args: { Path: file } },
    }),
  });
  assert.equal(busy.status, 0);
  assert.deepEqual(JSON.parse(busy.stdout), {});
  assert.equal(busy.stderr, "");
  assert.deepEqual((await fs.readdir(f.root)).sort(), [
    ".registry.lock",
    "global",
    "projects",
  ]);
});

test("competing worktrees merge registry aliases, repeated registration leaves bytes intact", async (t) => {
  const f = await fixture(t);
  f.git(f.work, "init", "-q", "-b", "main");
  f.git(f.work, "commit", "--allow-empty", "-qm", "init");
  f.git(f.work, "remote", "add", "origin", "https://github.com/example/a.git");
  const wt = path.join(f.base, "wt");
  f.git(f.work, "worktree", "add", "-qb", "other", wt);
  const { slot } = await f.res();
  await data(path.join(f.root, "projects", slot, "MEMORY.md"), "hello");
  await Promise.all([f.run(["link", slot, f.work]), f.run(["link", slot, wt])]);
  const file = path.join(f.root, "registry.json");
  const raw = await fs.readFile(file, "utf8");
  assert.deepEqual(
    JSON.parse(raw).projects[slot].workspaceDirs.sort(),
    [f.work, wt].sort(),
  );
  await f.run(["link", slot]);
  assert.equal(await fs.readFile(file, "utf8"), raw);
});
test("forks remain isolated and two materialized candidates are ambiguous", async (t) => {
  const f = await fixture(t);
  const local = (await f.res()).slot;
  f.git(f.work, "init", "-q", "-b", "main");
  f.git(f.work, "commit", "--allow-empty", "-qm", "init");
  f.git(f.work, "remote", "add", "origin", "https://github.com/alice/a.git");
  const slot = (await f.res()).slot;
  await data(path.join(f.root, "projects", slot, "MEMORY.md"), "PRIVATE");
  await f.session();
  const fork = path.join(f.base, "fork");
  f.git(f.work, "clone", "-q", f.work, fork);
  f.git(fork, "remote", "set-url", "origin", "https://github.com/bob/a.git");
  f.git(fork, "remote", "add", "upstream", "https://github.com/alice/a.git");
  assert.notEqual((await f.res(fork)).slot, slot);
  await data(path.join(f.root, "projects", local, "note.md"), "retained");
  assert.equal((await f.res()).state, "ambiguous");
  assert.ok(!JSON.stringify(await f.session()).includes("PRIVATE"));
  assert.equal(
    (await f.gate(path.join(f.root, "projects", slot, "MEMORY.md"))).decision,
    "allow",
  );
});
test("gate limits native tools, scope, extension, path parameters and switches", async (t) => {
  const f = await fixture(t);
  const slot = (await f.res()).slot;
  for (const key of ["Path", "path", "TargetFile", "target_file"])
    assert.equal(
      (
        await f.gate(
          path.join(f.root, "projects", slot, "branches/new.md"),
          f.work,
          {},
          key,
        )
      ).decision,
      "auto_approve",
    );
  const global = path.join(f.root, "global", "note.md");
  assert.equal((await f.gate(global)).decision, "auto_approve");
  for (const file of [
    "registry.json",
    "global/evil.mjs",
    "global-evil/n.md",
    "projects/another/a.md",
  ])
    assert.equal((await f.gate(path.join(f.root, file))).decision, "allow");
  assert.equal((await f.gate(path.join(f.work, "note.md"))).decision, "allow");
  assert.equal(
    (await f.gate(global, f.work, { env: { AGY_MEMMARK_AUTO_APPROVE: "0" } }))
      .decision,
    "allow",
  );
  assert.equal((await f.gate(global + "\0.md")).decision, "deny");
  const traversal =
    path.join(f.root, "global") + path.sep + ".." + path.sep + "outside.md";
  assert.equal((await f.gate(traversal)).decision, "deny");
  assert.equal(
    (
      await f.run(["pre-tool-use"], {
        toolCall: { name: "other", args: { Path: global } },
      })
    ).decision,
    "allow",
  );
});
test("dangling, escaping, cyclic links and linked subtree roots are denied", async (t) => {
  const f = await fixture(t),
    g = path.join(f.root, "global");
  await fs.mkdir(g);
  for (const [name, target] of [
    ["jump", f.work],
    ["missing", path.join(f.base, "missing")],
    ["loop", path.join(g, "loop")],
  ]) {
    await fs.symlink(target, path.join(g, name), "junction");
    assert.equal(
      (await f.gate(path.join(g, name, "future/n.md"))).decision,
      "deny",
    );
  }
  await fs.symlink(f.work, path.join(f.root, "projects"), "junction");
  assert.equal(
    (await f.gate(path.join(f.root, "projects", "slot", "n.md"))).decision,
    "deny",
  );
  await data(path.join(g, "a.md"), "sensitive");
  await fs.link(path.join(g, "a.md"), path.join(f.work, "copy"));
  assert.equal((await f.gate(path.join(g, "a.md"))).decision, "deny");
});
test("HTML comments, fenced and inline code, CJK budgets", async (t) => {
  const f = await fixture(t);
  const src = [
    "use <!-- omit",
    "remark --> facts",
    "~~~txt",
    "<!--fence-->",
    "~~~",
    "\x60\x60\x60js",
    "<!--js-->",
    "\x60\x60\x60",
    "a \x60<!--inline-->\x60 b",
    "\x60\x60a \x60 <!--two-->\x60\x60",
    "细节".repeat(3000),
  ].join("\n");
  const file = path.join(f.root, "global/MEMORY.md");
  await data(file, src);
  const msg = (await f.session()).injectSteps[0].systemMessage.systemMessage;
  for (const value of [
    "<!--fence-->",
    "<!--js-->",
    "<!--inline-->",
    "<!--two-->",
  ])
    assert.ok(msg.includes(value));
  assert.ok(
    !msg.includes("omit") && !msg.includes("remark") && !msg.includes("\uFFFD"),
  );
  assert.ok(Buffer.byteLength(msg) <= 12288 && msg.split("\n").length <= 160);
  assert.equal(await fs.readFile(file, "utf8"), src);
});
test("invalid stdin, missing EOF, missing explicit root and slow Git fall back", async (t) => {
  const f = await fixture(t);
  for (const [cmd, want] of [
    ["pre-tool-use", { decision: "allow" }],
    ["session-start", {}],
  ]) {
    assert.deepEqual(await f.run([cmd], "{"), want);
    assert.deepEqual(await f.run([cmd], "{", { keepOpen: true }), want);
  }
  assert.deepEqual(
    await f.session(f.work, {
      env: { AGY_MEMMARK_ROOT: path.join(f.base, "gone") },
    }),
    {},
  );
  f.git(f.work, "init", "-q");
  f.git(f.work, "remote", "add", "origin", "https://github.com/example/slow");
  // Delay execFile before dispatch, preserving the real child timeout.
  const shim = path.join(f.base, "slow.cjs");
  await data(
    shim,
    "const c=require('node:child_process'),orig=c.execFile;c.execFile=(bin,args,opts,cb)=>orig(process.execPath,['-e','setTimeout(()=>{},10000)'],opts,cb);require('node:module').syncBuiltinESMExports();",
  );
  const start = performance.now();
  assert.deepEqual(
    await f.session(f.work, {
      env: { NODE_OPTIONS: '--require "' + shim.replaceAll("\\", "/") + '"' },
    }),
    {},
  );
  assert.ok(performance.now() - start < 3500);
});
test("missing Git reports the host PATH and skips project resolution", async (t) => {
  const f = await fixture(t);
  f.git(f.work, "init", "-qb", "main");
  f.git(f.work, "remote", "add", "origin", "https://example.org/private/project");
  const env = { PATH: path.join(f.base, "tmp") };
  const result = spawnSync(process.execPath, [cli, "session-start"], {
    cwd: f.work,
    env: { ...f.env, ...env },
    input: JSON.stringify({ cwd: f.work, workspacePaths: [f.work] }),
    encoding: "utf8",
  });
  assert.equal(result.status, 0);
  assert.deepEqual(JSON.parse(result.stdout), {});
  assert.match(result.stderr, /git.*PATH/i);
  assert.doesNotMatch(result.stderr, /example\.org/);
  assert.match(await f.run(["status"], undefined, { env, fail: true }), /git.*PATH/i);
  assert.deepEqual(await fs.readdir(f.root), []);
});
test("doctor identifies orphan, missing index target and legacy wiki issue", async (t) => {
  const f = await fixture(t);
  await data(path.join(f.root, "global/a.md"), "[[lost]]");
  await data(path.join(f.root, "global/MEMORY.md"), "- [wrong](missing.md)");
  await f.run(["doctor"], "", { fail: true });
  await data(path.join(f.root, "global/MEMORY.md"), "- [right](a.md)");
  const report = await f.run(["doctor"]);
  assert.equal(report.indexLinks, 1);
  assert.equal(report.wikiWarnings.length, 1);
  assert.deepEqual(report.orphans, []);
});
test("branch archive preserves content and can be retried", async (t) => {
  const f = await fixture(t);
  f.git(f.work, "init", "-qb", "feat/a");
  let { slot } = await f.res();
  const note = (await f.run(["status"])).branchNote;
  await data(note, "branch detail");
  const entry =
    "- [note](" + path.basename(note) + ") — Keep the original summary.";
  await data(path.join(path.dirname(note), "MEMORY.md"), entry + "\n");
  await f.session();
  const result = await f.run(["archive", "feat/a", f.work]);
  assert.equal(await fs.readFile(result.archived, "utf8"), "branch detail");
  assert.ok(result.archived.includes(slot));
  assert.equal(
    (
      await fs.readFile(
        path.join(path.dirname(result.archived), "MEMORY.md"),
        "utf8",
      )
    ).trim(),
    entry,
  );
  await f.run(["archive", "feat/a", f.work]);
  assert.equal((await f.run(["doctor"])).ok, true);
});
test("archiving A preserves B's index entry and redirects its cross-references", async (t) => {
  const f = await fixture(t);
  f.git(f.work, "init", "-qb", "feat/a");
  const { branchNote, projectIndex } = await f.run(["status"]);
  const name = path.basename(branchNote);
  const branches = path.dirname(branchNote);
  const active = path.join(branches, "MEMORY.md");
  const archived = path.join(path.dirname(projectIndex), "archive", "MEMORY.md");
  const b = (href, details) => `- [B](b.md) — See [A](${href}) and [details](${details}#details).`;
  const a = (href) => `- [A](${name}) — Follow [B](${href}).`;
  const c = (href) => `- [C](c.md) — See [A](${href}).`;
  await data(branchNote, "A");
  await data(path.join(branches, "b.md"), "B");
  await data(active, b(name, "./" + name) + "\r\n" + a("b.md") + "\r\n");
  await data(archived, c("../branches/" + name) + "\n");
  await data(path.join(path.dirname(archived), "c.md"), "C");
  await data(projectIndex, `- [Branches](branches/MEMORY.md) — See [A](branches/${name}).\n`);
  const moved = "../archive/" + name;
  for (let i = 0; i < 2; i++) {
    await f.run(["archive", "feat/a"]);
    assert.equal(await fs.readFile(active, "utf8"), b(moved, moved) + "\r\n");
    assert.equal(
      await fs.readFile(archived, "utf8"),
      c(name) + "\n" + a("../branches/b.md") + "\n",
    );
    assert.ok((await fs.readFile(projectIndex, "utf8")).includes(`[A](archive/${name})`));
    assert.equal((await f.run(["doctor"])).ok, true);
  }
});
test("unborn, detached, nested repositories and worktree branch isolation", async (t) => {
  const f = await fixture(t);
  f.git(f.work, "init", "-q", "-b", "main");
  assert.deepEqual((await f.res()).identity.roots, []);
  f.git(f.work, "commit", "--allow-empty", "-qm", "empty");
  f.git(f.work, "checkout", "-q", "--detach");
  assert.equal((await f.res()).identity.branch, "");
  const nested = path.join(f.work, "module");
  await fs.mkdir(nested);
  f.git(nested, "init", "-q", "-b", "master");
  assert.equal((await f.res(nested)).identity.workspace, nested);
  const external = path.join(f.base, "external");
  f.git(f.work, "submodule", "absorbgitdirs");
  await fs.mkdir(external);
  const sub = path.join(f.base, "child");
  await fs.mkdir(sub);
  f.git(sub, "init", "-q", "--separate-git-dir=" + external);
  assert.equal((await f.res(sub)).identity.common, external);
  const g = path.join(f.root, "global/MEMORY.md");
  await data(g, "global");
  const body = (
    await f.run(["session-start"], { workspacePaths: [f.work, sub] })
  ).injectSteps[0].systemMessage.systemMessage;
  assert.ok(!body.includes("project index:"));
});
test("config precedence, budget, note-only branch injection and credential redaction", async (t) => {
  const f = await fixture(t);
  const conf = path.join(f.home, ".gemini/cache/agy-memmark/config.json");
  await data(
    conf,
    JSON.stringify({
      storeRoot: path.join(f.base, "absent"),
      autoApprove: false,
      maxLines: 5,
      maxBytes: 512,
    }),
  );
  const childEnv = { ...f.env };
  delete childEnv.AGY_MEMMARK_AUTO_APPROVE;
  const file = path.join(f.root, "global/MEMORY.md");
  const payload = {
    hookEventName: "PreToolUse",
    toolCall: { name: "read_file", args: { Path: file } },
  };
  assert.deepEqual(
    JSON.parse(
      execFileSync(process.execPath, [cli, "pre-tool-use"], {
        env: childEnv,
        input: JSON.stringify(payload),
      }),
    ),
    { decision: "allow" },
  );
  delete childEnv.AGY_MEMMARK_ROOT;
  assert.deepEqual(
    JSON.parse(
      execFileSync(process.execPath, [cli, "session-start"], {
        env: childEnv,
        input: JSON.stringify({ cwd: f.work }),
      }),
    ),
    {},
  );
  await data(conf, JSON.stringify({ maxLines: 48, maxBytes: 4096 }));
  f.git(f.work, "init", "-q", "-b", "feat/中文");
  f.git(
    f.work,
    "remote",
    "add",
    "origin",
    "https://fixture:sample@github.com/sandbox/one.git?fake=sample",
  );
  const resolved = await f.res();
  assert.ok(!JSON.stringify(resolved).includes("sample"));
  const note = (await f.run(["status"])).branchNote;
  await data(note, "current branch only");
  await data(
    path.join(path.dirname(note), "b-other.md"),
    "OTHER PRIVATE DETAILS",
  );
  await data(
    path.join(path.dirname(path.dirname(note)), "MEMORY.md"),
    "- [x](x.md)\n".repeat(64),
  );
  await data(path.join(f.root, "global/MEMORY.md"), "- [y](y.md)\n".repeat(64));
  const msg2 = (await f.session()).injectSteps[0].systemMessage.systemMessage;
  assert.ok(
    msg2.includes("current branch only") &&
      msg2.includes("b-other.md") &&
      msg2.includes("Global links") &&
      !msg2.includes("OTHER PRIVATE DETAILS"),
  );
  await data(conf, JSON.stringify({ maxBytes: 125, maxLines: 2 }));
  const capped = (await f.session()).injectSteps[0].systemMessage.systemMessage;
  assert.ok(Buffer.byteLength(capped) <= 125 && capped.split("\n").length <= 2);
});
test("corrupt registry stays intact and a busy lock never grants an ambiguous scope", async (t) => {
  const f = await fixture(t);
  const file = path.join(f.root, "registry.json");
  await data(file, "{broken");
  assert.deepEqual(await f.session(), {});
  assert.equal(await fs.readFile(file, "utf8"), "{broken");
  assert.equal(
    (await f.gate(path.join(f.root, "projects", "demo", "a.md"))).decision,
    "allow",
  );
  await fs.unlink(file);
  const r = await f.res();
  await data(path.join(f.root, "projects", r.slot, "card.md"), "fact");
  await fs.mkdir(path.join(f.root, ".registry.lock"));
  assert.deepEqual(await f.session(), {});
  assert.equal((await f.res()).slot, r.slot);
  assert.equal(await fs.stat(file).catch(() => null), null);
});
test("R1: complete rows, visible truncation, and exact text budgets", async (t) => {
  const f = await fixture(t),
    index = path.join(f.root, "global/MEMORY.md");
  const conf = path.join(f.home, ".gemini/cache/agy-memmark/config.json");
  const msg = async () =>
    (await f.run(["session-start"], {})).injectSteps?.[0].systemMessage
      .systemMessage ?? "";
  const marker = "[… see file]";
  const rows = [
    "- [一](1.md) — 第一条完整摘要",
    "- [二](2.md) — 第二条完整摘要",
    "- [三](3.md) — 第三条完整摘要",
    "x",
  ];
  await data(index, rows.join("\n"));
  const full = await msg(),
    n = Buffer.byteLength(full),
    lines = full.split("\n").length;
  assert.deepEqual(full.split("\n").slice(-rows.length), rows);
  for (const [maxBytes, maxLines, clipped] of [
    [n, lines, false],
    [n - 1, lines, true],
    [n, lines - 1, true],
    [n, 3, true],
    [17, 2, true],
    [5, 1, true],
  ]) {
    await data(conf, JSON.stringify({ maxBytes, maxLines }));
    const output = await msg();
    assert.ok(
      Buffer.byteLength(output) <= maxBytes &&
        (!output || output.split("\n").length <= maxLines),
    );
    if (!clipped) assert.equal(output, full);
    else if (maxLines > 2) assert.ok(output.endsWith(marker), output);
  }
  await data(conf, JSON.stringify({ maxBytes: 256, maxLines: 10 }));
  await data(index, "长".repeat(5000));
  assert.ok((await msg()).endsWith(marker));
});
test("R1: anchored YAML and HTML are removed only from the snapshot", async (t) => {
  const f = await fixture(t);
  f.git(f.work, "init", "-q", "-b", "notes");
  const file = (await f.run(["status"])).branchNote;
  for (const [source, rows] of [
    [
      "\uFEFF---\r\nname: hidden\r\ntype: project\r\n---\r\none<!-- hidden -->\r\n---\r\ntwo",
      ["one", "---", "two"],
    ],
    ["---\nname: hidden\n...\nbody", ["body"]],
    ["body\n---\nname: visible\n---", ["body", "---", "name: visible", "---"]],
    ["---\nname: unclosed", ["---", "name: unclosed"]],
  ]) {
    await data(file, source);
    const msg = (await f.session()).injectSteps[0].systemMessage.systemMessage;
    assert.deepEqual(msg.split("Current branch\n")[1].split("\n"), rows);
    assert.equal(await fs.readFile(file, "utf8"), source);
  }
});
test("R1: project growth reserves global rows and labels both truncated sections", async (t) => {
  const f = await fixture(t),
    conf = path.join(f.home, ".gemini/cache/agy-memmark/config.json");
  const slot = (await f.res()).slot;
  const project = path.join(f.root, "projects", slot, "MEMORY.md"),
    global = path.join(f.root, "global/MEMORY.md");
  const rows = Array.from(
    { length: 80 },
    (_, i) => "- [主题 " + i + "](card.md) — 简短摘要",
  );
  await data(project, rows.join("\n"));
  await data(global, rows.join("\n"));
  for (const [maxBytes, maxLines] of [
    [12288, 24],
    [650, 160],
  ]) {
    await data(conf, JSON.stringify({ maxBytes, maxLines }));
    const msg = (await f.session()).injectSteps[0].systemMessage.systemMessage;
    const parts = msg.split(
      /(?:Project|Global) links \(relative to (?:project|global) index\)\n/,
    );
    assert.equal(parts.length, 3);
    for (const block of parts.slice(1)) {
      assert.ok(
        block.startsWith(rows[0]) && block.trimEnd().endsWith("[… see file]"),
        block,
      );
    }
    assert.ok(
      Buffer.byteLength(msg) <= maxBytes && msg.split("\n").length <= maxLines,
    );
  }
});
test("R1: store root spelling preserves the lexical gate decision", async (t) => {
  const f = await fixture(t);
  const note = path.join(f.root, "global", "note.md");
  const parent =
    path.join(f.root, "global") + path.sep + ".." + path.sep + "other.md";
  for (const suffix of [path.sep, path.sep.repeat(2), "/"]) {
    const env = { AGY_MEMMARK_ROOT: f.root + suffix };
    for (const [file, decision] of [
      [note, "auto_approve"],
      [parent, "deny"],
      [f.root + "-other" + path.sep + "note.md", "allow"],
    ])
      assert.equal((await f.gate(file, f.work, { env })).decision, decision);
  }
});
test(
  "Windows short and long paths select the same protected memory tree",
  { skip: process.platform !== "win32" },
  async (t) => {
    const f = await fixture(t);
    const slot = (await f.res()).slot;
    const project = path.join(f.root, "projects", slot);
    await data(path.join(project, "card.md"), "fixture");
    const shortPath = (dir) =>
      execFileSync(
        "cmd.exe",
        ["/d", "/u", "/c", "for %I in (.) do @echo %~fsI"],
        { cwd: dir, encoding: "utf16le" },
      ).trim();
    const rawRoot = path.join(f.rawBase, "store");
    const shortRoot = rawRoot === f.root ? shortPath(f.root) : rawRoot;
    const shortProject = shortPath(project);
    if (
      shortRoot.toLowerCase() === f.root.toLowerCase() &&
      shortProject.toLowerCase() === project.toLowerCase()
    ) {
      t.skip("No distinct DOS short name on the fixture volume");
      return;
    }
    await fs.symlink(f.work, path.join(project, "linked"), "junction");
    for (const [configured, target] of [
      [shortRoot, project],
      [f.root, path.join(shortRoot, "projects", slot)],
      [f.root, shortProject],
    ]) {
      const opts = { env: { AGY_MEMMARK_ROOT: configured } };
      assert.equal(
        (await f.run(["status", f.work], undefined, opts)).root,
        f.root,
      );
      for (const [file, decision] of [
        [path.join(target, "card.md"), "auto_approve"],
        [path.join(target, "new", "deeper", "note.md"), "auto_approve"],
        [target + path.sep + ".." + path.sep + "other.md", "deny"],
        [path.join(target, "bad\0.md"), "deny"],
        [path.join(target, "linked", "note.md"), "deny"],
        [path.join(shortRoot, "projects", "other", "note.md"), "allow"],
        [path.join(f.work, "note.md"), "allow"],
      ])
        assert.equal(
          (await f.gate(file, f.work, opts)).decision,
          decision,
          file,
        );
    }
  },
);
test("R1: equivalent hosted remotes, case-sensitive custom hosts and v1 slots", async (t) => {
  const f = await fixture(t);
  f.git(f.work, "init", "-q");
  f.git(f.work, "remote", "add", "origin", "https://github.com/a/b");
  for (const host of [
    "github.com",
    "gitlab.com",
    "bitbucket.org",
    "gitee.com",
    "codeberg.org",
  ]) {
    for (const remote of [
      "https://" + host + "/Group/Repo.GIT/",
      "git@" + host + ":group/repo.git",
    ]) {
      f.git(f.work, "remote", "set-url", "origin", remote);
      assert.equal((await f.res()).identity.remote, host + "/group/repo");
    }
  }
  for (const [remote, expected] of [
    [
      "ssh://builder@Git.Example:2222/Team/Name.GIT",
      "ssh://git.example:2222/Team/Name",
    ],
    ["https://git.example/Team/name.git", "https://git.example/Team/name"],
    ["https://github.com/Group/Repo.Git.git", "github.com/group/repo.git"],
    ["https://github.com/group/repo.git.GIT", "github.com/group/repo.git"],
  ]) {
    f.git(f.work, "remote", "set-url", "origin", remote);
    assert.equal((await f.res()).identity.remote, expected);
  }
  f.git(
    f.work,
    "remote",
    "set-url",
    "origin",
    "https://github.com/Owner/Mixed.git",
  );
  const fresh = await f.res();
  assert.ok(fresh.identity.previousSlot);
  await data(
    path.join(f.root, "projects", fresh.identity.previousSlot, "card.md"),
    "orphan on upgrade",
  );
  assert.equal((await f.res()).slot, fresh.identity.previousSlot);
  const reg = path.join(f.root, "registry.json"),
    slot = fresh.identity.previousSlot;
  const v1 = {
    version: 1,
    projects: {
      [slot]: {
        remotes: ["github.com/Owner/Mixed"],
        commonDirs: [],
        workspaceDirs: [],
        rootCommits: [],
      },
    },
  };
  await data(reg, JSON.stringify(v1));
  f.git(
    f.work,
    "remote",
    "set-url",
    "origin",
    "https://github.com/owner/mixed.git",
  );
  assert.equal((await f.res()).slot, slot);
  assert.deepEqual(JSON.parse(await fs.readFile(reg)), v1);
  const before = await fs.stat(reg);
  await f.session();
  await f.run(["snapshot"], undefined, { raw: true });
  assert.deepEqual(JSON.parse(await fs.readFile(reg)), v1);
  assert.equal((await fs.stat(reg)).mtimeMs, before.mtimeMs);
  await f.run(["link", slot]);
  assert.deepEqual(JSON.parse(await fs.readFile(reg)).projects[slot].remotes, [
    "github.com/owner/mixed",
  ]);
});
test("R1: workspace field compatibility and fresh defaults", async (t) => {
  const f = await fixture(t),
    slot = (await f.res()).slot;
  const { bytes, lines } = await f.run(["status", f.work]);
  assert.deepEqual([bytes, lines], [12288, 160]);
  await data(path.join(f.root, "global/MEMORY.md"), "global");
  for (const [payload, selects] of [
    [{ workspace_paths: [f.work] }, true],
    [{ workspacePaths: [f.work] }, true],
    [{ workspacePaths: [], workspace_paths: [f.work] }, false],
    [{ workspace_paths: [f.work, f.home] }, false],
  ]) {
    const msg = (await f.run(["session-start"], payload)).injectSteps[0]
      .systemMessage.systemMessage;
    assert.equal(msg.includes(slot), selects);
    const result = await f.run(["pre-tool-use"], {
      ...payload,
      toolCall: {
        name: "read_file",
        args: { Path: path.join(f.root, "projects", slot, "a.md") },
      },
    });
    assert.equal(result.decision, selects ? "auto_approve" : "allow");
  }
});

test("non-Git hooks use the most specific declared workspace from a subdirectory", async (t) => {
  const f = await fixture(t);
  const project = path.join(f.work, "nested");
  const cwd = path.join(project, "src");
  await fs.mkdir(cwd, { recursive: true });
  const { projectIndex } = await f.run(["status", project]);
  await data(projectIndex, "Project decision");
  const gate = (workspacePaths, file) =>
    f.run(["pre-tool-use"], {
      cwd, workspacePaths,
      toolCall: { name: "edit_file", args: { Path: file } },
    });
  for (const workspacePaths of [[f.work, project], [project, f.work]]) {
    const session = await f.run(["session-start"], { cwd, workspacePaths });
    assert.ok(session.injectSteps[0].systemMessage.systemMessage.includes(projectIndex));
    assert.equal(
      (await gate(workspacePaths, projectIndex)).decision,
      "auto_approve",
    );
  }
  f.git(cwd, "init", "-qb", "main");
  const gitIndex = (await f.run(["status", cwd])).projectIndex;
  assert.notEqual(gitIndex, projectIndex);
  assert.equal((await gate([project], gitIndex)).decision, "auto_approve");
  assert.equal((await gate([project], projectIndex)).decision, "allow");
});

test("snapshot and SessionStart are byte-stable read-only consumers", async (t) => {
  const f = await fixture(t);
  const snap = () => f.run(["snapshot", f.work], undefined, { raw: true });
  assert.equal(await snap(), "");
  assert.deepEqual(await f.session(), {});
  assert.deepEqual(await fs.readdir(f.root), []);
  const status = await f.run(["status", f.work]);
  assert.equal(status.globalIndex, path.join(f.root, "global", "MEMORY.md"));
  assert.equal(status.branchNote, null);
  await data(
    status.projectIndex,
    "---\ntype: project\n---\nuse <!-- hidden -->缓存",
  );
  let previous = await fs.stat(status.projectIndex);
  for (let i = 0; i < 2; i++) {
    const output = await snap();
    assert.equal(
      output,
      (await f.session()).injectSteps[0].systemMessage.systemMessage,
    );
    assert.match(output, /缓存/);
    assert.doesNotMatch(output, /hidden|type: project/);
    assert.deepEqual(await fs.readdir(f.root), ["projects"]);
    assert.equal(
      (await fs.stat(status.projectIndex)).mtimeMs,
      previous.mtimeMs,
    );
  }
  assert.equal(
    await f.run(["snapshot"], undefined, {
      raw: true,
      env: { AGY_MEMMARK_ROOT: path.join(f.base, "offline") },
    }),
    "",
  );
  await f.run(["snapshot", "--unknown"], undefined, { fail: true });
  await f.run(["snapshot", f.work, f.work], undefined, { fail: true });
});

test("concurrent saves merge different entries and reject stale edits", async (t) => {
  const f = await fixture(t);
  const note = (key) => ({
    scope: "project",
    card: "decisions/" + key + ".md",
    title: key,
    summary: "Offline cache",
    expected: "new",
    content: key,
  });
  const [a] = await Promise.all(
    ["alpha", "beta"].map((key) => f.run(["save"], note(key))),
  );
  const index = path.join(path.dirname(a.file), "MEMORY.md");
  const contents = await fs.readFile(index, "utf8");
  assert.match(contents, /alpha\.md/);
  assert.match(contents, /beta\.md/);
  const sameCard = await Promise.allSettled(
    ["changed once", "changed twice"].map((content) =>
      f.run(["save"], { ...note("alpha"), expected: a.revision, content }),
    ),
  );
  assert.equal(sameCard.filter((row) => row.status === "fulfilled").length, 1);
  assert.equal((await f.run(["doctor"])).ok, true);
  if (process.platform !== "win32") {
    assert.equal((await fs.stat(a.file)).mode & 0o777, 0o600);
    assert.equal((await fs.stat(path.dirname(a.file))).mode & 0o777, 0o700);
  }
});

test("explicit Claude import previews, preserves existing notes, retries and reports conflicts", async (t) => {
  const f = await fixture(t);
  const src = path.join(f.base, "unrelated--encoded", "memory");
  await data(path.join(src, "MEMORY.md"), "- [card](sub/card.md)");
  await data(path.join(src, "sub/card.md"), "中文");
  await data(path.join(src, "team/private.md"), "exclude");
  await data(path.join(src, "extra.jsonl"), "exclude");
  const args = ["import-claude", "--workspace", f.work, "--from", src];
  const where = await f.run(["status"]);
  const preview = await f.run(args);
  assert.equal(preview.files, 2);
  assert.deepEqual(preview.conflicts, []);
  assert.deepEqual(await fs.readdir(f.root), []);
  await data(where.projectIndex, "Preserve this original line.\r\n");
  assert.equal((await f.run([...args, "--apply"])).copied, 2);
  const after = await fs.readFile(where.projectIndex, "utf8");
  assert.ok(after.startsWith("Preserve this original line.\r\n"));
  assert.equal((await f.run([...args, "--apply"])).copied, 0);
  assert.equal(await fs.readFile(where.projectIndex, "utf8"), after);
  assert.equal((await f.run(["doctor"])).ok, true);
  await data(path.join(src, "sub/card.md"), "different");
  assert.ok((await f.run(args)).conflicts.length);
  await f.run([...args, "--apply"], undefined, { fail: true });
  assert.equal(
    await fs.readFile(path.join(preview.target, "notes/sub/card.md"), "utf8"),
    "中文",
  );
  assert.equal(
    await fs.readFile(path.join(src, "sub/card.md"), "utf8"),
    "different",
  );
});

test("doctor continues past malformed percent encoding and ignores HTTPS destinations", async (t) => {
  const f = await fixture(t);
  await data(
    path.join(f.root, "global/MEMORY.md"),
    "[bad](bad%2.md)\n[site](https://example.org/%)\n[missing](missing.md)",
  );
  const r = spawnSync(process.execPath, [cli, "doctor"], {
    env: f.env,
    encoding: "utf8",
  });
  assert.equal(r.status, 1);
  const report = JSON.parse(r.stdout);
  assert.equal(report.errors.length, 2);
  assert.ok(report.errors.some((e) => e.includes("encoding")));
  assert.ok(report.errors.some((e) => e.includes("missing.md")));
});

test("temporary-directory aliases and case-preserving volumes respect physical scope", async (t) => {
  const f = await fixture(t);
  const tmpAlias = path.join(f.base, "alias");
  await fs.symlink(f.work, tmpAlias, "junction");
  const r = await f.run(["status", f.work], undefined, {
    env: { TMPDIR: tmpAlias, TEMP: tmpAlias, TMP: tmpAlias },
  });
  assert.equal(r.projectIndex, null);
  const slot = (await f.res()).slot;
  const project = path.join(f.root, "projects", slot);
  await data(path.join(project, "a.md"), "card");
  const upper = path.join(f.root, "PROJECTS", slot.toUpperCase(), "a.md");
  const equivalent = await fs.stat(upper).then(
    () => true,
    () => false,
  );
  assert.equal(
    (await f.gate(upper)).decision,
    equivalent ? "auto_approve" : "allow",
  );
});

test("updating a card preserves other entries that mention it in their summary", async (t) => {
  const f = await fixture(t);
  const globalIndex = path.join(f.root, "global/MEMORY.md");
  const other = "- [A](a.md) — Also read [B](b.md).\r\n";
  await data(globalIndex, other);
  await data(path.join(f.root, "global/a.md"), "A");
  await f.run(["save"], {
    scope: "global",
    card: "b.md",
    title: "B",
    summary: "Own entry",
    content: "B",
    expected: "new",
  });
  assert.equal(
    await fs.readFile(globalIndex, "utf8"),
    other + "- [B](b.md) — Own entry\r\n",
  );
  assert.equal((await f.run(["doctor"])).ok, true);
});

test("a hung filesystem cannot stall the external startup adapter", async (t) => {
  const f = await fixture(t);
  const shim = path.join(f.base, "slow-fs.cjs");
  await data(
    shim,
    "require('node:fs/promises').realpath = () => new Promise(r => setTimeout(r, 30000));",
  );
  const result = spawnSync(
    process.execPath,
    ["--require", shim, cli, "snapshot", f.work],
    {
      env: f.env,
      encoding: "utf8",
      timeout: 6500,
    },
  );
  assert.equal(result.status, 0);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /timed out/);
  assert.deepEqual(await fs.readdir(f.root), []);
});

test("read-only store remains usable and explicit imports never follow source links", async (t) => {
  const f = await fixture(t);
  const src = path.join(f.base, "memory");
  await data(path.join(src, "card.md"), "My note");
  await fs.symlink(f.work, path.join(src, "redirect"), "junction");
  await data(path.join(src, "MEMORY.md"), "- [bad](../private.md)");
  const args = ["import-claude", "--from", src, "--workspace", f.work];
  const report = await f.run(args);
  assert.ok(report.skipped.includes("redirect") && report.conflicts.length);
  await f.run([...args, "--apply"], undefined, { fail: true });
  assert.deepEqual(await fs.readdir(f.root), []);
  const slotDir = path.dirname((await f.run(["status"])).projectIndex);
  await fs.mkdir(slotDir, { recursive: true });
  await fs.symlink(src, path.join(slotDir, "linked"), "junction");
  assert.equal((await f.res()).state, "new");
  const checked = spawnSync(process.execPath, [cli, "doctor"], {
    env: f.env,
    encoding: "utf8",
  });
  assert.equal(checked.status, 1);
  assert.ok(
    JSON.parse(checked.stdout).errors.some((e) =>
      e.startsWith("Inspect link:"),
    ),
  );
  await data(path.join(f.root, "global/MEMORY.md"), "Readable");
  if (process.platform !== "win32") {
    await fs.chmod(f.root, 0o500);
  }
  try {
    assert.match(
      await f.run(["snapshot"], undefined, { raw: true }),
      /Readable/,
    );
  } finally {
    if (process.platform !== "win32") await fs.chmod(f.root, 0o700);
  }
});

test("doctor reports topic-card metadataWarnings without breaking ok and skips non-topic scopes", async (t) => {
  const f = await fixture(t);
  await data(
    path.join(f.root, "global/valid.md"),
    "---\nname: valid\ndescription: complete card\ntype: user\n---\nBody.\n",
  );
  await data(path.join(f.root, "global/no-header.md"), "Legacy card without YAML.\n");
  await data(
    path.join(f.root, "global/partial.md"),
    "---\nname: partial\n---\nMissing description and type.\n",
  );
  await data(
    path.join(f.root, "global/MEMORY.md"),
    "- [v](valid.md)\n- [n](no-header.md)\n- [p](partial.md)\n",
  );
  await data(
    path.join(f.root, "projects/demo/decisions/unclosed.md"),
    "---\nname: unclosed\nno closing delimiter\n",
  );
  await data(path.join(f.root, "projects/demo/branches/feat.md"), "Branch note.\n");
  await data(path.join(f.root, "projects/demo/branches/MEMORY.md"), "- [f](feat.md)\n");
  await data(path.join(f.root, "projects/demo/archive/old.md"), "Archived note.\n");
  await data(path.join(f.root, "projects/demo/archive/MEMORY.md"), "- [o](old.md)\n");
  await data(path.join(f.root, "projects/demo/claude-import/notes/raw.md"), "Imported.\n");
  await data(
    path.join(f.root, "projects/demo/claude-import/MEMORY.md"),
    "- [r](notes/raw.md)\n",
  );
  await data(
    path.join(f.root, "projects/demo/MEMORY.md"),
    [
      "- [u](decisions/unclosed.md)",
      "- [b](branches/MEMORY.md)",
      "- [a](archive/MEMORY.md)",
      "- [c](claude-import/MEMORY.md)",
    ].join("\n") + "\n",
  );

  const report = await f.run(["doctor"]);
  assert.equal(report.ok, true);
  assert.deepEqual(report.errors, []);
  assert.deepEqual(report.orphans, []);
  assert.deepEqual(report.metadataWarnings, [
    "global/no-header.md — YAML frontmatter (name, description, type)",
    "global/partial.md — description, type",
    "projects/demo/decisions/unclosed.md — closing YAML frontmatter delimiter",
  ]);
});

test("capacity measures the same combined UTF-8 rows as a branch startup", async (t) => {
  const f = await fixture(t);
  f.git(f.work, "init", "-q", "-b", "feat/capacity");
  const { slot, projectIndex, branchNote, globalIndex } = await f.run(["status"]);
  const branchPath = "branches/" + path.basename(branchNote);
  await data(projectIndex, "- [Current](" + branchPath + ")\r\n项目\n");
  await data(branchNote, "---\nname: hidden\n---\n分支 <!-- hide this -->🙂\n");
  await data(globalIndex, Array(12).fill("全局摘要").join("\r\n"));
  const note = { scope: "global", card: "fact.md", title: "Fact",
    summary: "use this", content: "fact", expected: "new" };
  const saved = await f.run(["save"], note);
  const full = await f.run(["snapshot"], undefined, { raw: true });
  const bytes = Buffer.byteLength(full), lines = full.split("\n").length;
  const paths = [branchNote, projectIndex, globalIndex].map(p => path.relative(f.root, p).split(path.sep).join("/"));
  const config = path.join(f.home, ".gemini/cache/agy-memmark/config.json");
  for (const [maxBytes, maxLines, kind] of [
    [Math.floor(bytes * 1.25) + 1, lines * 2, null],
    [Math.floor(bytes * 1.25), lines * 2, "snapshot-near-limit"],
    [bytes, lines, "snapshot-near-limit"],
    [bytes - 1, lines * 2, "snapshot-over-limit"],
    [bytes * 2, lines - 1, "snapshot-over-limit"],
    [bytes * 2, 1, "snapshot-over-limit"],
  ]) {
    await data(config, JSON.stringify({ maxBytes, maxLines }));
    const scope = "projects/" + slot;
    const expected = kind ? [{ kind, scope, paths, bytes, lines, maxBytes, maxLines }] : [];
    const retry = await f.run(["save"], note);
    assert.equal(retry.revision, saved.revision);
    const report = await f.run(["doctor"]);
    assert.equal(report.ok, true);
    const snapshot = await f.run(["snapshot"], undefined, { raw: true });
    assert.equal(snapshot === full, kind !== "snapshot-over-limit");
    if (kind === "snapshot-over-limit") {
      const labels = ["Current branch", "Project links (relative to project index)",
        "Global links (relative to global index)"];
      const sections = output => labels.map((label, i) => {
        const body = output.split("\n" + label + "\n")[1];
        return body?.split("\n" + labels[i + 1] + "\n")[0];
      });
      const shown = sections(snapshot), whole = sections(full);
      expected[0].clipped = paths.filter((_, i) => shown[i] !== whole[i]);
    }
    assert.deepEqual(retry.warnings, expected);
    assert.deepEqual(report.warnings, expected);
  }
  await data(config, JSON.stringify({ maxBytes: 2048 }));
  await data(globalIndex, "前".repeat(9000) + "\n- [Fact](fact.md)\n");
  const capped = (await f.run(["doctor"])).warnings[0];
  assert.equal(capped.kind, "snapshot-read-limit");
  assert.deepEqual(capped.readLimited, ["global/MEMORY.md"]);
});

test("capacity distinguishes card bytes and physical lines, remains advisory on save and Stop", async (t) => {
  const f = await fixture(t);
  const h = auditHooks(f, "capacity");
  const header = "---\r\nname: card\r\ndescription: Note\r\ntype: project\r\n---\r\n";
  const note = { scope: "project", card: "notes/card.md", title: "Card",
    summary: "short", expected: "new" };
  const body = header + "x".repeat(8192 - Buffer.byteLength(header));
  let expected = "new";
  for (const [content, warn, lines] of [
    [body, false, 6], [body + "界", true, 6],
    [header + "行\r\n".repeat(195), false, 200],
    [header + "行\r\n".repeat(196), true, 201],
  ]) {
    const saved = await f.run(["save"], { ...note, expected, content });
    expected = saved.revision;
    assert.equal(await fs.readFile(saved.file, "utf8"), content);
    const warnings = warn ? [{ kind: "large-card", path: path.relative(f.root, saved.file).split(path.sep).join("/"),
      bytes: Buffer.byteLength(content), lines, maxBytes: 8192, maxLines: 200 }] : [];
    assert.deepEqual(saved.warnings, warnings);
    const report = await f.run(["doctor"]);
    assert.equal(report.ok, true);
    assert.deepEqual(report.warnings, warnings);
    await h.post(saved.file);
    assert.deepEqual(await h.stop(), {});
  }
  await data(path.join(f.root, "projects/other/MEMORY.md"), Array(180).fill("row").join("\n"));
  assert.ok((await f.run(["doctor"])).warnings.some(w => w.paths?.includes("projects/other/MEMORY.md")));
  await fs.mkdir(path.join(f.root, "global/MEMORY.md"), { recursive: true });
  const saved = await f.run(["save"], { ...note, expected, content: header + "still saved" });
  assert.ok(saved.warnings.some(w => w.kind === "snapshot-unavailable"));
  assert.equal(await fs.readFile(saved.file, "utf8"), header + "still saved");
});

test("capacity exempts reserved directories only at the project root", async (t) => {
  const f = await fixture(t);
  const { slot } = await f.res();
  const content = "---\nname: card\ndescription: Note\ntype: project\n---\n" + "row\n".repeat(196);
  const largeCards = report => report.warnings.filter(w => w.kind === "large-card").map(w => w.path);
  const expected = [];
  for (const name of ["branches", "archive", "claude-import"]) {
    for (const [scope, card, isTopic] of [
      ["global", `${name}/card.md`, true],
      ["project", `topics/${name}/card.md`, true],
      ["project", `${name}/card.md`, false],
    ]) {
      const file = (scope === "global" ? "global/" : `projects/${slot}/`) + card;
      const saved = await f.run(["save"], { scope, card, content, title: "Card", summary: "Note", expected: "new" });
      assert.deepEqual(largeCards(saved), isTopic ? [file] : [], file);
      if (isTopic) expected.push(file);
    }
  }
  const report = await f.run(["doctor"]);
  assert.equal(report.ok, true);
  assert.deepEqual(largeCards(report).sort(), expected.sort());
});

test("search ranks literal phrases before all-word lines and returns bounded UTF-8 excerpts", async (t) => {
  const f = await fixture(t);
  const { slot } = await f.res();
  const project = "projects/" + slot + "/";
  const query = "a+b [规格]";
  const prefix = "İ🙂".repeat(250);
  const matchedLine = prefix + "A+B [规格]" + "尾🙂".repeat(200);
  await data(path.join(f.root, project, "a.md"), "A+B\n[规格]\n[规格] then A+B\n".repeat(30));
  await data(path.join(f.root, project, "z/中文.md"), "\uFEFFheading\r\n\r\n" + matchedLine);
  await data(path.join(f.root, "global/fact.md"), "literal a+b [规格]\n");
  await data(path.join(f.root, "global/history.md"), "Past\rA+B\rCurrent\r[规格]\r");
  await data(path.join(f.root, "global/MEMORY.md"), "A+B\n[规格]\n");
  const run = (...args) => f.run(["search", query, f.work, ...args]);
  const result = await run();
  assert.equal(result.total, 33);
  assert.equal(result.matches.length, 20);
  const [first, second, third] = result.matches;
  assert.deepEqual([first.path, first.line], [project + "z/中文.md", 3]);
  assert.match(first.snippet, /^….*A\+B \[规格\].*…$/u);
  assert.ok(Buffer.byteLength(first.snippet) <= 240 && !first.snippet.includes("\uFFFD"));
  assert.ok(matchedLine.includes(first.snippet.slice(1, -1)));
  assert.deepEqual(second, { path: "global/fact.md", line: 1, snippet: "literal a+b [规格]" });
  assert.deepEqual(third, { path: project + "a.md", line: 3, snippet: "[规格] then A+B" });
  assert.deepEqual((await run("--limit", "1")).matches, [first]);
  const last = (await run("--limit", "50")).matches.at(-1);
  assert.deepEqual(last, { path: "global/history.md", line: 2, snippet: "A+B", acrossLines: true });
  for (const limit of ["0", "51", "1.5", "no"])
    assert.match(await f.run(["search", query, "--limit", limit], undefined, { fail: true }), /limit/i);
  for (const invalid of [" ", "汉".repeat(171)])
    await f.run(["search", invalid], undefined, { fail: true });

  const cap = 512 * 1024, tail = "end-marker";
  await data(path.join(f.root, "global/long.md"), "x".repeat(cap - tail.length - 1) + tail + "界beyond-limit");
  const limited = await f.run(["search", tail]);
  assert.equal(limited.partialFiles, 1);
  assert.match(limited.matches[0].snippet, /end-marker…$/);
  assert.ok(Buffer.byteLength(limited.matches[0].snippet) <= 240);
  assert.equal((await f.run(["search", "beyond-limit"])).total, 0);
});

test("search filters special directories only at the project root", async (t) => {
  const f = await fixture(t);
  const { slot } = await f.res();
  const prefix = "projects/" + slot + "/";
  const word = "folder-scope-needle";
  const topics = ["archive", "branches", "claude-import"].flatMap(dir => [
    prefix + "topics/" + dir + "/card.md", "global/" + dir + "/card.md",
  ]);
  const archived = prefix + "archive/claude-import/card.md";
  for (const file of [...topics, archived, prefix + "branches/other.md"])
    await data(path.join(f.root, file), word);

  const source = path.join(f.base, "source");
  const originals = ["archive/decision.md", "branches/decision.md"];
  for (const file of originals) await data(path.join(source, file), word);
  await f.run(["import-claude", "--from", source, "--workspace", f.work, "--apply"]);
  const imported = originals.map(file => prefix + "claude-import/notes/" + file);

  const paths = async (...flags) =>
    (await f.run(["search", word, f.work, ...flags])).matches.map(hit => hit.path).sort();
  assert.deepEqual(await paths(), [...topics].sort());
  assert.deepEqual(await paths("--include-archive"), [...topics, archived].sort());
  assert.deepEqual(await paths("--include-claude-import"), [...topics, ...imported].sort());
});

test("search isolates projects, active branches, imports, archives and filesystem links", async (t) => {
  const f = await fixture(t);
  const local = (await f.res()).slot;
  f.git(f.work, "init", "-q", "-b", "feat/first");
  f.git(f.work, "remote", "add", "origin", "https://github.com/example/search.git");
  const { slot, projectIndex, branchNote } = await f.run(["status"]);
  const project = path.dirname(projectIndex);
  const rel = p => path.relative(f.root, p).split(path.sep).join("/");
  const word = "same-needle";
  await data(branchNote, word);
  await data(projectIndex, "Project links");
  for (const name of ["branches/MEMORY.md", "archive/old.md", "claude-import/notes/import.md",
    "not-markdown.txt"]) await data(path.join(project, name), word);
  await data(path.join(f.root, "projects/stranger/fact.md"), word);
  await data(path.join(f.root, "global/fact.md"), word);
  await fs.symlink(path.join(project, "archive"), path.join(project, "alias"), "junction");
  await fs.symlink(path.join(f.root, "projects/stranger"), path.join(project, "jump"), "junction");
  await fs.link(path.join(f.root, "projects/stranger/fact.md"), path.join(project, "hard.md"));
  const run = (...args) => f.run(["search", word, f.work, ...args]);
  const paths = async (...args) => (await run(...args)).matches.map(hit => hit.path);
  assert.deepEqual(await paths(), [rel(branchNote), "global/fact.md"]);
  const archive = "projects/" + slot + "/archive/old.md";
  const imported = "projects/" + slot + "/claude-import/notes/import.md";
  assert.deepEqual(await paths("--include-archive"), [archive, rel(branchNote), "global/fact.md"]);
  assert.deepEqual(await paths("--include-claude-import"), [rel(branchNote), imported, "global/fact.md"]);
  f.git(f.work, "symbolic-ref", "HEAD", "refs/heads/feat/second");
  const second = (await f.run(["status"])).branchNote;
  await data(second, word);
  assert.deepEqual(await paths(), [rel(second), "global/fact.md"]);
  f.git(f.work, "symbolic-ref", "HEAD", "refs/heads/main");
  assert.deepEqual(await paths(), ["global/fact.md"]);
  await data(path.join(f.root, "projects", local, "fact.md"), word);
  const ambiguous = await run("--include-archive", "--include-claude-import");
  assert.equal(ambiguous.state, "ambiguous");
  assert.deepEqual(ambiguous.matches.map(hit => hit.path), ["global/fact.md"]);
  assert.equal(await fs.stat(path.join(f.root, "registry.json")).catch(() => null), null);
});

test("search and doctor recognize the physical project branches directory", async (t) => {
  const f = await fixture(t);
  const { slot, projectIndex } = await f.run(["status"]);
  const project = path.dirname(projectIndex);
  const card = "Branches/note.md";
  await data(path.join(project, card), "mixed-case-needle\n" + "row\n".repeat(200));
  await data(projectIndex, "- [Note](" + card + ")\n");
  const isBranchDirectory = await fs.stat(path.join(project, "branches")).then(
    () => true,
    error => {
      assert.equal(error.code, "ENOENT");
      return false;
    },
  );
  const expected = isBranchDirectory ? [] : ["projects/" + slot + "/" + card];
  // Case-sensitive volumes now contain both directories side by side.
  await fs.mkdir(path.join(project, "branches"), { recursive: true });
  const { matches } = await f.run(["search", "mixed-case-needle"]);
  assert.deepEqual(matches.map(hit => hit.path), expected);
  const { warnings } = await f.run(["doctor"]);
  assert.deepEqual(warnings.filter(w => w.kind === "large-card").map(w => w.path), expected);
});

test("store replacement preserves errors and retries only brief Windows locks", async (t) => {
  const f = await fixture(t);
  const note = { scope: "global", card: "fact.md", title: "Fact",
    expected: "new", content: "original card", summary: "original link" };
  await f.run(["save"], note);
  const index = path.join(f.root, "global/MEMORY.md"), trace = path.join(f.base, "attempts");
  const shim = path.join(f.base, "rename.cjs");
  await data(shim, [
    "const fs = require('node:fs/promises'), sync = require('node:fs');",
    "const rename = fs.rename, codes = process.env.LOCK_CODES.split(',');",
    "let attempts = 0;",
    "fs.rename = async (from, to) => {",
    "  if (to === process.env.LOCK_TARGET) {",
    "    sync.writeFileSync(process.env.ATTEMPTS, String(++attempts));",
    "    const code = codes.shift();",
    "    if (code) throw Object.assign(Error(code + ' attempt ' + attempts), {code});",
    "  }",
    "  return rename(from, to);",
    "};",
  ].join("\n"));
  const options = (codes, fail) => ({ fail, env: {
    NODE_OPTIONS: '--require "' + shim.replaceAll("\\", "/") + '"',
    LOCK_TARGET: index, LOCK_CODES: codes, ATTEMPTS: trace,
  } });
  const changed = { ...note, summary: "updated link" };
  for (const [codes, attempts] of [
    ["EACCES,EPERM,EBUSY,EACCES", process.platform === "win32" ? "4" : "1"],
    ["EXDEV", "1"],
  ]) {
    const err = await f.run(["save"], changed, options(codes, true));
    assert.ok(err.includes(codes.split(",")[0] + " attempt 1"), err);
    assert.equal(await fs.readFile(trace, "utf8"), attempts);
    assert.match(await fs.readFile(index, "utf8"), /original link/);
    assert.deepEqual((await fs.readdir(path.dirname(index))).sort(), ["MEMORY.md", "fact.md"]);
  }
  if (process.platform === "win32") {
    await f.run(["save"], changed, options("EPERM,EACCES,EBUSY", false));
    assert.equal(await fs.readFile(trace, "utf8"), "4");
    assert.match(await fs.readFile(index, "utf8"), /updated link/);
  }
});

function compactHook(f, conversationId, transcriptPath) {
  return (extra = {}, options) =>
    f.run(
      ["pre-invocation"],
      {
        hookEventName: "PreInvocation",
        conversationId,
        invocationNum: 0,
        cwd: f.work,
        workspacePaths: [f.work],
        transcriptPath,
        ...extra,
      },
      options,
    );
}

async function runPreRaw(f, input, extraEnv = {}) {
  const r = spawnSync(process.execPath, [cli, "pre-invocation"], {
    cwd: f.work,
    env: { ...f.env, ...extraEnv },
    input: typeof input === "string" ? input : JSON.stringify(input),
    encoding: "utf8",
  });
  return r;
}

const jsonl = (...rows) => rows.map((r) => JSON.stringify(r)).join("\n") + "\n";

const checkpointRow = (step_index, content = "# Resuming from a compaction") => ({
  step_index,
  source: "SYSTEM",
  type: "CHECKPOINT",
  status: "DONE",
  content,
});

const plannerRow = (step_index, content = "ok") => ({
  step_index,
  source: "MODEL",
  type: "PLANNER_RESPONSE",
  status: "DONE",
  content,
});

const userRow = (step_index, content = "hi") => ({
  step_index,
  source: "USER_EXPLICIT",
  type: "USER_INPUT",
  status: "DONE",
  content,
});

test("PreInvocation enforces strict invocationNum === 0 with zero FS access on non-zero and skips store content on normal turns", async (t) => {
  const f = await fixture(t);
  const { projectIndex } = await f.run(["status"]);
  await data(projectIndex, "- [边界守则](guard.md) — 压缩后仍需遵守。\n");
  const transcript = path.join(f.base, "transcript_full.jsonl");
  const pre = compactHook(f, "conv-compact-1", transcript);

  await data(
    transcript,
    jsonl(
      userRow(0, "hi"),
      {
        step_index: 1,
        source: "SYSTEM_SDK",
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        content: "<SYSTEM_MESSAGE>\n[agy-memmark] active\nglobal index: /x/MEMORY.md\n</SYSTEM_MESSAGE>",
      },
      plannerRow(2, "hello"),
    ),
  );

  // Preload that fails on any business fs.promises call (allowing Node 20's ESM loader to read the CLI bundle).
  const noFsProbe = path.join(f.base, "no-fs.cjs");
  await data(
    noFsProbe,
    [
      "const fsp = require('node:fs/promises'), path = require('node:path'), { fileURLToPath } = require('node:url');",
      "const repo = path.resolve(process.env.AGY_PROBE_REPO).toLowerCase();",
      "for (const k of ['lstat','stat','open','realpath','readdir','mkdir','readFile','writeFile']) {",
      "  const orig = fsp[k];",
      "  fsp[k] = (file, ...args) => {",
      "    const raw = file instanceof URL ? fileURLToPath(file) : Buffer.isBuffer(file) ? file.toString('utf8') : String(file);",
      "    const p = path.resolve(raw).toLowerCase();",
      "    if ((k === 'readFile' || k === 'stat' || k === 'realpath' || k === 'lstat' || k === 'open') && (p === repo || p.startsWith(repo + path.sep))) {",
      "      return orig(file, ...args);",
      "    }",
      "    process.exit(93);",
      "  };",
      "}",
    ].join("\n"),
  );
  const noFsOpts = {
    env: {
      AGY_PROBE_REPO: path.dirname(path.dirname(cli)),
      NODE_OPTIONS: '--require "' + noFsProbe.replaceAll("\\", "/") + '"',
    },
  };
  for (const badInv of [1, -1, "0", "1", null, undefined]) {
    assert.deepEqual(await pre({ invocationNum: badInv }, noFsOpts), {});
  }

  // Preload that forbids reading config.json OR any content inside storeRoot (registry/MEMORY/cards).
  const noStoreContentProbe = path.join(f.base, "no-store-content.cjs");
  await data(
    noStoreContentProbe,
    [
      "const fsp = require('node:fs/promises'), path = require('node:path');",
      "const store = path.resolve(process.env.AGY_MEMMARK_ROOT).toLowerCase();",
      "function check(file, op) {",
      "  const p = path.resolve(String(file)).toLowerCase();",
      "  if (path.basename(p) === 'config.json') process.exit(94);",
      "  if ((op === 'open' || op === 'readFile' || op === 'readdir') && (p === store || p.startsWith(store + path.sep))) process.exit(95);",
      "}",
      "for (const k of ['lstat','stat','open','realpath','readdir','readFile']) {",
      "  const orig = fsp[k];",
      "  fsp[k] = (file, ...args) => { check(file, k); return orig(file, ...args); };",
      "}",
    ].join("\n"),
  );
  const noStoreContentOpts = {
    env: { NODE_OPTIONS: '--require "' + noStoreContentProbe.replaceAll("\\", "/") + '"' },
  };
  // First normal turn (cold) with env storeRoot: zero config.json access, zero store content reads.
  assert.deepEqual(await pre({}, noStoreContentOpts), {});
  // An unchanged log still needs physical isolation before reading state.
  // Reuse the content guard and additionally forbid taking a lock or writing.
  const noWriteProbe = path.join(f.base, "no-write.cjs");
  await data(
    noWriteProbe,
    [
      "require('./no-store-content.cjs');",
      "const fs = require('node:fs/promises'), open = fs.open;",
      "for (const k of ['mkdir','rename','unlink','rmdir','rm','writeFile']) fs[k] = () => process.exit(96);",
      "fs.open = (p, flags, ...args) => {",
      "  if (flags !== 'r' && flags !== 0 && flags !== fs.constants.O_NOFOLLOW) process.exit(96);",
      "  return open(p, flags, ...args);",
      "};",
    ].join("\n"),
  );
  assert.deepEqual(
    await pre({}, { env: { NODE_OPTIONS: '--require "' + noWriteProbe.replaceAll("\\", "/") + '"' } }),
    {},
  );
  // Hot cache normal append without CHECKPOINT: still zero config.json access and zero store content reads.
  await fs.appendFile(transcript, jsonl(userRow(3, "normal question"), plannerRow(4, "normal answer")));
  assert.deepEqual(await pre({}, noStoreContentOpts), {});

  // Append a real compaction CHECKPOINT + next user turn.
  await fs.appendFile(transcript, jsonl(checkpointRow(5), userRow(6, "继续修 bug")));
  // Mid-turn tool loop still executes zero FS calls even with pending CHECKPOINT.
  assert.deepEqual(await pre({ invocationNum: 1 }, noFsOpts), {});

  // First invocation of the post-compaction turn injects the fresh snapshot once.
  const recovered = await pre({ invocationNum: 0 });
  const msg = recovered.injectSteps?.[0]?.systemMessage?.systemMessage ?? "";
  assert.match(msg, /^\[agy-memmark\] active/m);
  assert.match(msg, /边界守则/);

  // Subsequent turn without a new CHECKPOINT stays silent.
  await fs.appendFile(
    transcript,
    jsonl(
      { step_index: 7, source: "SYSTEM_SDK", type: "SYSTEM_MESSAGE", status: "DONE", content: msg },
      plannerRow(8, "ok"),
      userRow(9, "next"),
    ),
  );
  assert.deepEqual(await pre({ invocationNum: 0 }), {});
});

test("PreInvocation enforces consistent expiry, strict event schemas, concurrent exclusivity, and failure recovery", async (t) => {
  const f = await fixture(t);
  const { projectIndex } = await f.run(["status"]);
  await data(projectIndex, "- [一致语义卡](semantic.md) — 严格校验。\n");

  // 1. Hot cache: compaction -> config failure on first turn -> PLANNER_RESPONSE written -> config restored -> must NOT inject stale checkpoint.
  const staleHot = path.join(f.base, "stale-hot.jsonl");
  const hotPre = compactHook(f, "hot-stale", staleHot);
  await data(staleHot, jsonl(userRow(0, "start"), plannerRow(1, "hi")));
  assert.deepEqual(await hotPre(), {});
  await fs.appendFile(staleHot, jsonl(checkpointRow(2), userRow(3, "after compact")));
  const failRes = await runPreRaw(
    f,
    {
      hookEventName: "PreInvocation",
      conversationId: "hot-stale",
      invocationNum: 0,
      cwd: f.work,
      workspacePaths: [f.work],
      transcriptPath: staleHot,
    },
    { AGY_MEMMARK_ROOT: path.join(f.base, "missing-store") },
  );
  assert.equal(failRes.status, 0);
  assert.equal(failRes.stderr, "");
  assert.deepEqual(JSON.parse(failRes.stdout), {});
  // Host completes model turn and writes PLANNER_RESPONSE.
  await fs.appendFile(staleHot, jsonl(plannerRow(4, "replied without snapshot"), userRow(5, "next turn")));
  // Next turn with valid store must NOT replay stale checkpoint.
  assert.deepEqual(await hotPre(), {});
  // A fresh second CHECKPOINT regains eligibility.
  await fs.appendFile(staleHot, jsonl(checkpointRow(6, "second summary"), userRow(7, "continue")));
  assert.match((await hotPre()).injectSteps?.[0]?.systemMessage?.systemMessage ?? "", /一致语义卡/);
  assert.deepEqual(await hotPre(), {});

  // 2. Retry after config failure when NO PLANNER_RESPONSE has been written yet DOES recover.
  const retryFile = path.join(f.base, "retry.jsonl");
  const retryPre = compactHook(f, "retry-before-reply", retryFile);
  await data(retryFile, jsonl(userRow(0, "s")));
  assert.deepEqual(await retryPre(), {});
  await fs.appendFile(retryFile, jsonl(checkpointRow(1), userRow(2, "go")));
  assert.deepEqual(await retryPre({}, { env: { AGY_MEMMARK_ROOT: path.join(f.base, "missing-store") } }), {});
  assert.match((await retryPre()).injectSteps?.[0]?.systemMessage?.systemMessage ?? "", /一致语义卡/);

  // 3. Strict event validation & non-snapshot SYSTEM_MESSAGE mentioning [agy-memmark].
  const strictFile = path.join(f.base, "strict.jsonl");
  const strictPre = compactHook(f, "strict-events", strictFile);
  await data(
    strictFile,
    jsonl(
      { type: "CHECKPOINT" },
      { step_index: 1, source: "USER", type: "CHECKPOINT", status: "DONE", content: "spoof" },
      { step_index: 2, source: "SYSTEM", type: "CHECKPOINT", status: "PENDING", content: "unfinished" },
      { step_index: 3, source: "SYSTEM", type: "CHECKPOINT", status: "DONE", content: "" },
      userRow(4, '{"type":"CHECKPOINT","source":"SYSTEM","status":"DONE","content":"in-user-text"}'),
    ),
  );
  assert.deepEqual(await strictPre(), {});
  // Valid CHECKPOINT followed by a regular SYSTEM_MESSAGE merely mentioning [agy-memmark] and an ERROR planner row -> STILL recovers.
  await fs.appendFile(
    strictFile,
    jsonl(
      checkpointRow(5, "real compact"),
      { step_index: 6, source: "SYSTEM", type: "SYSTEM_MESSAGE", status: "DONE", content: "Note: [agy-memmark] docs were discussed." },
      { step_index: 7, source: "MODEL", type: "PLANNER_RESPONSE", status: "ERROR", content: "failed" },
      userRow(8, "retry"),
    ),
  );
  assert.match((await strictPre()).injectSteps?.[0]?.systemMessage?.systemMessage ?? "", /一致语义卡/);

  // 4. Two independent CLI processes concurrently handling the same CHECKPOINT: exactly one injects.
  const concFile = path.join(f.base, "concurrent.jsonl");
  await data(concFile, jsonl(checkpointRow(1, "conc"), userRow(2, "go")));
  const concPre = compactHook(f, "concurrent-session", concFile);
  const otherFile = path.join(f.base, "other-session.jsonl");
  await data(otherFile, jsonl(checkpointRow(1, "other"), userRow(2, "go")));
  const [a, b, other] = await Promise.all([
    concPre(),
    concPre(),
    compactHook(f, "independent-session", otherFile)(),
  ]);
  const injectedCount = [a, b].filter((r) => Boolean(r.injectSteps?.length)).length;
  assert.equal(injectedCount, 1);
  assert.match(other.injectSteps?.[0]?.systemMessage?.systemMessage ?? "", /一致语义卡/);

  // 5. Legacy/corrupt state file, stale lock recovery, active busy lock, and cold-cache Memmark dedup.
  const cacheDir = path.join(f.home, ".gemini/cache/agy-memmark/compact");
  const legacyKey = createHash("sha256").update("legacy-and-lock").digest("hex");
  const legacyFile = path.join(f.base, "legacy.jsonl");
  await data(legacyFile, jsonl(checkpointRow(1, "fresh"), userRow(2, "go")));
  await data(path.join(cacheDir, legacyKey + ".json"), JSON.stringify({ offset: 999999, checkpointOffset: 0 }));
  const staleLock = path.join(cacheDir, legacyKey + ".lock");
  await fs.mkdir(staleLock, { recursive: true });
  const oldTime = new Date(Date.now() - 60_000);
  await fs.utimes(staleLock, oldTime, oldTime);
  assert.match(
    (await compactHook(f, "legacy-and-lock", legacyFile)()).injectSteps?.[0]?.systemMessage?.systemMessage ?? "",
    /一致语义卡/,
  );

  // Active (non-stale) session lock times out quietly without hanging or leaking stderr.
  const busyKey = createHash("sha256").update("busy-lock-session").digest("hex");
  const busyFile = path.join(f.base, "busy.jsonl");
  await data(busyFile, jsonl(checkpointRow(1, "busy"), userRow(2, "go")));
  await fs.mkdir(path.join(cacheDir, busyKey + ".lock"), { recursive: true });
  const busyRes = await runPreRaw(f, {
    hookEventName: "PreInvocation",
    conversationId: "busy-lock-session",
    invocationNum: 0,
    cwd: f.work,
    workspacePaths: [f.work],
    transcriptPath: busyFile,
  });
  assert.equal(busyRes.status, 0);
  assert.equal(busyRes.stderr, "");
  assert.deepEqual(JSON.parse(busyRes.stdout), {});

  // Cold cache with real Memmark SYSTEM_MESSAGE already after CHECKPOINT -> deduped.
  const dedupFile = path.join(f.base, "cold-memmark-dedup.jsonl");
  await data(
    dedupFile,
    jsonl(
      checkpointRow(1, "summary"),
      {
        step_index: 2,
        source: "SYSTEM_SDK",
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        content: "<SYSTEM_MESSAGE>\nThe following system message was injected by a PreInvocation hook:\n[agy-memmark] active\nglobal index: /x/MEMORY.md\n</SYSTEM_MESSAGE>",
      },
      userRow(3, "next"),
    ),
  );
  assert.deepEqual(await compactHook(f, "cold-memmark-dedup", dedupFile)(), {});
});

test("PreInvocation handles log rotation, equal/longer replacement, empty-file truncation, and transcriptPath change", async (t) => {
  const f = await fixture(t);
  const { projectIndex } = await f.run(["status"]);
  await data(projectIndex, "- [轮转卡](rotate.md) — 轮转不漏注。\n");
  const fileA = path.join(f.base, "rot-a.jsonl");
  const pre = compactHook(f, "conv-rotate", fileA);

  // Initial normal log.
  const line0 = JSON.stringify(userRow(0, "A".repeat(80))) + "\n";
  await data(fileA, line0);
  assert.deepEqual(await pre(), {});

  // 1. Equal-length replacement containing a CHECKPOINT.
  const baseCpBytes = Buffer.byteLength(JSON.stringify(checkpointRow(1, ""))) + 1;
  const equalPayload =
    JSON.stringify(checkpointRow(1, "B".repeat(Math.max(1, Buffer.byteLength(line0) - baseCpBytes)))) + "\n";
  assert.equal(Buffer.byteLength(equalPayload), Buffer.byteLength(line0));
  const tmpEq = path.join(f.base, "rot-eq.tmp");
  await data(tmpEq, equalPayload);
  await fs.rm(fileA);
  await fs.rename(tmpEq, fileA);
  assert.match((await pre()).injectSteps?.[0]?.systemMessage?.systemMessage ?? "", /轮转卡/);

  // 2. Longer replacement file containing a new CHECKPOINT.
  const tmpLong = path.join(f.base, "rot-long.tmp");
  await data(tmpLong, jsonl(userRow(0, "brand new"), checkpointRow(1, "longer replacement " + "L".repeat(200)), userRow(2, "go")));
  await fs.rm(fileA);
  await fs.rename(tmpLong, fileA);
  assert.match((await pre()).injectSteps?.[0]?.systemMessage?.systemMessage ?? "", /轮转卡/);

  // 3. Truncate in place and regrow past previous offset before next check.
  await fs.writeFile(fileA, jsonl(userRow(0, "regrown " + "R".repeat(400)), checkpointRow(1, "after truncate"), userRow(2, "go")));
  assert.match((await pre()).injectSteps?.[0]?.systemMessage?.systemMessage ?? "", /轮转卡/);

  // 4. Observe empty file, then regrow past old offset.
  await fs.writeFile(fileA, "");
  assert.deepEqual(await pre(), {});
  await fs.writeFile(fileA, jsonl(userRow(0, "after empty " + "E".repeat(600)), checkpointRow(1, "post empty"), userRow(2, "go")));
  assert.match((await pre()).injectSteps?.[0]?.systemMessage?.systemMessage ?? "", /轮转卡/);

  // 5. Same conversationId switches to a different transcriptPath.
  const fileB = path.join(f.base, "rot-b.jsonl");
  await data(fileB, jsonl(checkpointRow(1, "new path"), userRow(2, "go")));
  assert.match((await compactHook(f, "conv-rotate", fileB)()).injectSteps?.[0]?.systemMessage?.systemMessage ?? "", /轮转卡/);
});

test("PreInvocation handles >2MiB records, >4MiB user turns, UTF-8 boundaries, CRLF/no-EOF, and aligned windows", async (t) => {
  const f = await fixture(t);
  const { projectIndex } = await f.run(["status"]);
  await data(projectIndex, "- [流式大行卡](stream.md) — 大日志不漏注。\n");

  // 1. >2MiB CHECKPOINT with content BEFORE type/source/status + UTF-8 multibyte chars straddling 64KiB chunks.
  const bigCpFile = path.join(f.base, "big-cp.jsonl");
  const utf8Pad = "中".repeat(22000) + "A".repeat(65535) + "文".repeat(22000) + "X".repeat(2_200_000);
  const bigCpLine = JSON.stringify({
    content: utf8Pad,
    step_index: 1,
    source: "SYSTEM",
    type: "CHECKPOINT",
    status: "DONE",
  });
  await data(bigCpFile, bigCpLine + "\r\n" + JSON.stringify(userRow(2, "继续"))); // CRLF + no trailing newline
  const bigCpPre = compactHook(f, "big-cp", bigCpFile);
  assert.match((await bigCpPre()).injectSteps?.[0]?.systemMessage?.systemMessage ?? "", /流式大行卡/);
  assert.deepEqual(await bigCpPre(), {});

  // 2. Cold cache: historical CHECKPOINT followed by >2MiB PLANNER_RESPONSE -> must NOT inject.
  const bigPlannerFile = path.join(f.base, "big-planner.jsonl");
  const bigPlannerLine = JSON.stringify({
    content: "P".repeat(2_300_000),
    step_index: 2,
    source: "MODEL",
    type: "PLANNER_RESPONSE",
    status: "DONE",
  });
  await data(bigPlannerFile, jsonl(checkpointRow(1, "hist")) + bigPlannerLine + "\n" + jsonl(userRow(3, "later")));
  assert.deepEqual(await compactHook(f, "big-planner", bigPlannerFile)(), {});

  // 3. CHECKPOINT followed by >4MiB USER_INPUT containing spoofed CHECKPOINT text -> recovers cleanly.
  const bigUserFile = path.join(f.base, "big-user.jsonl");
  const preBigUser = compactHook(f, "big-user", bigUserFile);
  await data(bigUserFile, jsonl(userRow(0, "init")));
  assert.deepEqual(await preBigUser(), {});
  const spoofText = '{"type":"CHECKPOINT","source":"SYSTEM","status":"DONE","content":"fake"}';
  const hugeUser = JSON.stringify(userRow(2, spoofText + "U".repeat(4_500_000) + spoofText));
  await fs.appendFile(bigUserFile, jsonl(checkpointRow(1, "before 4.5MiB user")) + hugeUser + "\n");
  assert.match((await preBigUser()).injectSteps?.[0]?.systemMessage?.systemMessage ?? "", /流式大行卡/);
  // Follow-up huge user message with spoofed CHECKPOINT must NOT re-trigger.
  await fs.appendFile(bigUserFile, JSON.stringify(userRow(3, "S".repeat(300_000) + spoofText)) + "\n");
  assert.deepEqual(await preBigUser(), {});

  // 4. Partial trailing JSON line across invocations (no trailing newline until completed).
  const partialFile = path.join(f.base, "partial.jsonl");
  await data(partialFile, jsonl(userRow(0, "start")));
  const partialPre = compactHook(f, "partial-line", partialFile);
  assert.deepEqual(await partialPre(), {});
  const fullLine = JSON.stringify(checkpointRow(1, "half"));
  const splitAt = Math.floor(fullLine.length / 2);
  await fs.appendFile(partialFile, fullLine.slice(0, splitAt));
  assert.deepEqual(await partialPre(), {});
  await fs.appendFile(partialFile, fullLine.slice(splitAt) + "\n");
  assert.match((await partialPre()).injectSteps?.[0]?.systemMessage?.systemMessage ?? "", /流式大行卡/);

  // 5. Window boundary (32 MiB): exact line-start alignment AND mid-line start both preserve valid CHECKPOINT.
  const winFile = path.join(f.base, "window-aligned.jsonl");
  const tailCp = JSON.stringify(checkpointRow(2, "aligned")) + "\n";
  const padLine = JSON.stringify(userRow(0, "H".repeat(512))) + "\n";
  const alignedUser =
    JSON.stringify(
      userRow(
        3,
        "Z".repeat(
          32 * 1024 * 1024 -
            Buffer.byteLength(tailCp) -
            Buffer.byteLength(JSON.stringify(userRow(3, ""))) -
            1,
        ),
      ),
    ) + "\n";
  assert.equal(Buffer.byteLength(tailCp) + Buffer.byteLength(alignedUser), 32 * 1024 * 1024);
  await data(winFile, padLine + tailCp + alignedUser);
  assert.match((await compactHook(f, "win-aligned", winFile)()).injectSteps?.[0]?.systemMessage?.systemMessage ?? "", /流式大行卡/);

  const midWinFile = path.join(f.base, "window-midline.jsonl");
  const midTailCp = JSON.stringify(checkpointRow(2, "after-midline")) + "\n";
  const midUser =
    JSON.stringify(
      userRow(
        3,
        "M".repeat(
          32 * 1024 * 1024 -
            Buffer.byteLength(midTailCp) -
            Buffer.byteLength(JSON.stringify(userRow(3, ""))) -
            40,
        ),
      ),
    ) + "\n";
  // Window starts in the middle of padLine, skips that partial line, then reads midTailCp cleanly.
  await data(midWinFile, padLine + midTailCp + midUser);
  assert.match((await compactHook(f, "win-midline", midWinFile)()).injectSteps?.[0]?.systemMessage?.systemMessage ?? "", /流式大行卡/);
});

test("PreInvocation blocks config.json/env/symlink store overlaps, never deletes unrelated cache files, and rejects unsafe transcripts", async (t) => {
  const f = await fixture(t);
  const { projectIndex } = await f.run(["status"]);
  await data(projectIndex, "- [安全卡](safe.md) — 防越界。\n");

  // 1. config.json-only storeRoot overlapping compact cache (NO env var) on a NORMAL turn without CHECKPOINT:
  //    must NOT write cache AND must NOT delete an unrelated >7d 64-hex JSON file.
  const fCfg = await fixture(t);
  const cfgCompactDir = path.join(fCfg.home, ".gemini/cache/agy-memmark/compact");
  const unrelatedHex = path.join(cfgCompactDir, "a".repeat(64) + ".json");
  await data(unrelatedHex, '{"keep":true}');
  const ancient = new Date(Date.now() - 30 * 86_400_000);
  await fs.utimes(unrelatedHex, ancient, ancient);
  await data(
    path.join(fCfg.home, ".gemini/cache/agy-memmark/config.json"),
    JSON.stringify({ storeRoot: cfgCompactDir }),
  );
  const normalLog = path.join(fCfg.base, "normal-overlap.jsonl");
  await data(normalLog, jsonl(userRow(0, "no checkpoint here"), plannerRow(1, "ok")));
  const envNoRoot = { ...fCfg.env };
  delete envNoRoot.AGY_MEMMARK_ROOT;
  delete envNoRoot.AGY_MEMORY_ROOT;
  const rCfg = spawnSync(process.execPath, [cli, "pre-invocation"], {
    cwd: fCfg.work,
    env: envNoRoot,
    input: JSON.stringify({
      hookEventName: "PreInvocation",
      conversationId: "cfg-overlap",
      invocationNum: 0,
      cwd: fCfg.work,
      workspacePaths: [fCfg.work],
      transcriptPath: normalLog,
    }),
    encoding: "utf8",
  });
  assert.equal(rCfg.status, 0);
  assert.equal(rCfg.stderr, "");
  assert.deepEqual(JSON.parse(rCfg.stdout), {});
  assert.deepEqual(await fs.readdir(cfgCompactDir), ["a".repeat(64) + ".json"]);
  assert.equal(await fs.readFile(unrelatedHex, "utf8"), '{"keep":true}');

  // 2. Unrelated >7d 64-hex JSON in a normal (non-overlapping) compact cache is ALSO never deleted.
  const normalCompactDir = path.join(f.home, ".gemini/cache/agy-memmark/compact");
  const keeper = path.join(normalCompactDir, "b".repeat(64) + ".json");
  await data(keeper, '{"foreign":true}');
  await fs.utimes(keeper, ancient, ancient);
  const okLog = path.join(f.base, "ok-log.jsonl");
  await data(okLog, jsonl(userRow(0, "hello")));
  assert.deepEqual(await compactHook(f, "keep-foreign", okLog)(), {});
  assert.equal(await fs.readFile(keeper, "utf8"), '{"foreign":true}');

  // 3. Invalid/malformed inputs & unsafe transcripts (missing, relative, directory, hardlink, reserved name, corrupt stdin).
  for (const bad of [
    undefined,
    "",
    "relative/transcript.jsonl",
    path.join(f.base, "missing.jsonl"),
    f.base,
    ...(process.platform === "win32" ? ["C:\\CON", "C:\\NUL.jsonl"] : []),
  ]) {
    const r = await runPreRaw(f, {
      hookEventName: "PreInvocation",
      conversationId: "bad-path",
      invocationNum: 0,
      cwd: f.work,
      workspacePaths: [f.work],
      transcriptPath: bad,
    });
    assert.equal(r.status, 0);
    assert.equal(r.stderr, "");
    assert.deepEqual(JSON.parse(r.stdout), {});
  }
  const badStdin = await runPreRaw(f, "{not valid json");
  assert.equal(badStdin.status, 0);
  assert.equal(badStdin.stderr, "");
  assert.deepEqual(JSON.parse(badStdin.stdout), {});

  // Hardlinked transcript (nlink === 2) must be rejected silently.
  const hardSrc = path.join(f.base, "hard-src.jsonl");
  const hardLink = path.join(f.base, "hard-link.jsonl");
  await data(hardSrc, jsonl(checkpointRow(1, "hardlink"), userRow(2, "go")));
  await fs.link(hardSrc, hardLink);
  assert.deepEqual(await compactHook(f, "hardlink-test", hardLink)(), {});

  // 4. Env overlap (AGY_MEMMARK_ROOT = home) & redirected cache junction never write into storeRoot.
  const fEnv = await fixture(t);
  const overlapLog = path.join(fEnv.base, "overlap.jsonl");
  await data(overlapLog, jsonl(checkpointRow(1, "s"), userRow(2, "go")));
  await data(path.join(fEnv.home, "global/MEMORY.md"), "- [全局卡](g.md) — 存在。\n");
  const overlapRes = await compactHook(fEnv, "overlap-root", overlapLog)(
    {},
    { env: { AGY_MEMMARK_ROOT: fEnv.home } },
  );
  assert.match(overlapRes.injectSteps?.[0]?.systemMessage?.systemMessage ?? "", /全局卡/);
  assert.equal(
    await fs.stat(path.join(fEnv.home, ".gemini/cache/agy-memmark/compact")).catch(() => null),
    null,
  );

  // Symlink/junction storeRoot alias pointing to compact cache must also be blocked on normal turn.
  const fAlias = await fixture(t);
  const aliasCompact = path.join(fAlias.home, ".gemini/cache/agy-memmark/compact");
  await fs.mkdir(aliasCompact, { recursive: true });
  const aliasStore = path.join(fAlias.base, "store-alias");
  await fs.symlink(aliasCompact, aliasStore, "junction");
  await data(
    path.join(fAlias.home, ".gemini/cache/agy-memmark/config.json"),
    JSON.stringify({ storeRoot: aliasStore }),
  );
  const aliasLog = path.join(fAlias.base, "alias.jsonl");
  await data(aliasLog, jsonl(userRow(0, "hi")));
  const aliasEnv = { ...fAlias.env };
  delete aliasEnv.AGY_MEMMARK_ROOT;
  delete aliasEnv.AGY_MEMORY_ROOT;
  const rAlias = spawnSync(process.execPath, [cli, "pre-invocation"], {
    cwd: fAlias.work,
    env: aliasEnv,
    input: JSON.stringify({
      hookEventName: "PreInvocation",
      conversationId: "alias-overlap",
      invocationNum: 0,
      cwd: fAlias.work,
      workspacePaths: [fAlias.work],
      transcriptPath: aliasLog,
    }),
    encoding: "utf8",
  });
  assert.equal(rAlias.status, 0);
  assert.equal(rAlias.stderr, "");
  assert.deepEqual(await fs.readdir(aliasCompact), []);

  // Redirected cache junction into storeRoot must never write compact/ into storeRoot.
  const cacheDir = path.join(fEnv.home, ".gemini/cache/agy-memmark");
  await fs.rm(cacheDir, { recursive: true, force: true });
  await fs.mkdir(path.dirname(cacheDir), { recursive: true });
  await fs.symlink(fEnv.root, cacheDir, "junction");
  await data(path.join(fEnv.root, "global/MEMORY.md"), "- [全局安全](g.md) — 存在。\n");
  const redirectRes = await compactHook(fEnv, "redirect-cache", overlapLog)();
  assert.match(redirectRes.injectSteps?.[0]?.systemMessage?.systemMessage ?? "", /全局安全/);
  assert.equal(await fs.stat(path.join(fEnv.root, "compact")).catch(() => null), null);

  // Unwritable cache (blocked by a regular file at compact path) still recovers gracefully without error.
  const fBlocked = await fixture(t);
  await data(path.join(fBlocked.root, "global/MEMORY.md"), "- [只读降级](ro.md) — 存在。\n");
  await data(path.join(fBlocked.home, ".gemini/cache/agy-memmark/compact"), "not-a-dir");
  const blockedLog = path.join(fBlocked.base, "blocked.jsonl");
  await data(blockedLog, jsonl(checkpointRow(1, "s"), userRow(2, "go")));
  const blockedRes = await runPreRaw(fBlocked, {
    hookEventName: "PreInvocation",
    conversationId: "unwritable-cache",
    invocationNum: 0,
    cwd: fBlocked.work,
    workspacePaths: [fBlocked.work],
    transcriptPath: blockedLog,
  });
  assert.equal(blockedRes.status, 0);
  assert.equal(blockedRes.stderr, "");
  assert.match(JSON.parse(blockedRes.stdout).injectSteps?.[0]?.systemMessage?.systemMessage ?? "", /只读降级/);
});

async function recoveryFixture(t) {
  const f = await fixture(t);
  const id = "recovery-race";
  const key = createHash("sha256").update(id).digest("hex");
  const dir = path.join(f.home, ".gemini/cache/agy-memmark/compact");
  const config = path.join(path.dirname(dir), "config.json");
  const log = path.join(f.base, "transcript.jsonl");
  const state = path.join(dir, key + ".json");
  const lock = path.join(dir, key + ".lock");
  await data(path.join(f.root, "global/MEMORY.md"), "Recovery test");
  await data(log, jsonl(checkpointRow(1)));
  const pre = compactHook(f, id, log);

  // Hold one real hook process at a filesystem boundary while another caller runs.
  async function pause(op, suffix) {
    const probe = path.join(f.base, op + ".cjs");
    await data(probe, [
      "const fs = require('node:fs/promises');",
      "const { op, suffix } = JSON.parse(process.env.BARRIER);",
      "const orig = fs[op];",
      "fs[op] = async (p, ...args) => {",
      "  if (p.endsWith(suffix)) {",
      "    fs[op] = orig;",
      "    await new Promise(resolve => { process.once('message', resolve); process.send('paused'); });",
      "  }",
      "  return orig(p, ...args);",
      "};",
    ].join("\n"));
    const child = spawn(process.execPath, ["--require", probe, cli, "pre-invocation"], {
      env: { ...f.env, BARRIER: JSON.stringify({ op, suffix }) },
      cwd: f.work,
      stdio: ["pipe", "pipe", "pipe", "ipc"],
    });
    let out = "", err = "";
    child.stdout.on("data", (b) => out += b);
    child.stderr.on("data", (b) => err += b);
    const done = once(child, "close");
    const paused = once(child, "message");
    child.stdin.end(JSON.stringify({ conversationId: id, invocationNum: 0, transcriptPath: log }));
    assert.equal((await Promise.race([paused, done]))[0], "paused", err);
    return async () => {
      child.send("resume");
      assert.deepEqual(await done, [0, null], err);
      assert.equal(err, "");
      return JSON.parse(out);
    };
  }
  return { f, dir, config, log, state, lock, pre, pause };
}

test("PreInvocation reopens the transcript after waiting for the session lock", async (t) => {
  const { log, state, pre, pause } = await recoveryFixture(t);
  const resume = await pause("mkdir", ".lock");
  await fs.appendFile(log, jsonl(userRow(2)));
  assert.ok((await pre()).injectSteps);
  assert.deepEqual(await resume(), {});
  assert.equal(JSON.parse(await fs.readFile(state)).offset, (await fs.stat(log)).size);
});

test("PreInvocation rechecks isolation on lock acquisition for both append and reset", async (t) => {
  for (const text of [jsonl(userRow(0), userRow(1)), ""]) {
    const { f, dir, config, log, state, pre, pause } = await recoveryFixture(t);
    delete f.env.AGY_MEMMARK_ROOT;
    delete f.env.AGY_MEMORY_ROOT;
    await data(config, JSON.stringify({ storeRoot: f.root }));
    await data(log, jsonl(userRow(0)));
    await pre();
    const original = await fs.readFile(state);
    await data(log, text);
    const resume = await pause("mkdir", ".lock");
    await data(config, JSON.stringify({ storeRoot: dir }));
    assert.deepEqual(await resume(), {});
    assert.deepEqual(await fs.readFile(state), original);
  }
});

test("PreInvocation never opens a same-name cache file inside the store", async (t) => {
  const { f, dir, log, state, pre } = await recoveryFixture(t);
  await data(state, '{"foreign":true}');
  f.env.AGY_MEMMARK_ROOT = dir;
  const probe = path.join(f.base, "deny-state.cjs");
  await data(probe, [
    "const fs = require('node:fs/promises'), orig = fs.open;",
    "fs.open = (file, ...args) => {",
    "  if (file === process.env.FORBIDDEN) process.exit(97);",
    "  return orig(file, ...args);",
    "};",
  ].join("\n"));
  await data(log, jsonl(userRow(0)));
  assert.deepEqual(await pre({}, { env: {
    NODE_OPTIONS: '--require "' + probe.replaceAll("\\", "/") + '"', FORBIDDEN: state,
  } }), {});
  assert.equal(await fs.readFile(state, "utf8"), '{"foreign":true}');
});

test("PreInvocation cannot reclaim a replacement lock while its owner is writing", async (t) => {
  const { lock, pause } = await recoveryFixture(t);
  await fs.mkdir(lock, { recursive: true });
  await fs.utimes(lock, 0, 0);
  const reclaim = await pause("rmdir", ".lock");
  const publish = await pause("open", ".tmp");
  const competitor = await reclaim();
  const owner = await publish();
  assert.deepEqual(competitor, {});
  assert.ok(owner.injectSteps);
});

test("PreInvocation never publishes or releases through a replaced lock", async (t) => {
  const { lock, state, pause } = await recoveryFixture(t);
  const resume = await pause("open", ".tmp");
  await fs.rename(lock, lock + ".previous");
  await fs.mkdir(lock);
  await resume();
  assert.deepEqual(await fs.readdir(lock), []);
  await assert.rejects(fs.stat(state), { code: "ENOENT" });
});

test("PreInvocation reclaims a dead owner but leaves an old live owner alone", async (t) => {
  const { lock, pre } = await recoveryFixture(t);
  const marker = (pid) => path.join(lock, pid + ".01234567-1234-4000-8000-0123456789ab");
  await fs.mkdir(marker(process.pid), { recursive: true });
  await fs.utimes(lock, 0, 0);
  assert.deepEqual(await pre(), {});
  const dead = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
  assert.equal(dead.status, 0);
  await fs.rename(marker(process.pid), marker(dead.pid));
  await fs.utimes(lock, 0, 0);
  assert.ok((await pre()).injectSteps);
  await assert.rejects(fs.stat(lock), { code: "ENOENT" });
});

test("PreInvocation bounds stale lock retries and preserves foreign contents", async (t) => {
  const { f, pre, lock } = await recoveryFixture(t);
  const probe = path.join(f.base, "lock-errors.cjs");
  await data(probe, [
    "const fs = require('node:fs/promises'), orig = fs.rmdir;",
    "let attempts = 0;",
    "fs.rmdir = async (p, ...args) => {",
    "  if (!p.endsWith('.lock')) return orig(p, ...args);",
    "  if (++attempts > 50) process.exit(98);",
    "  throw Object.assign(Error(), { code: process.env.LOCK_ERROR });",
    "};",
  ].join("\n"));
  await fs.mkdir(lock, { recursive: true });
  for (const code of ["EPERM", "EACCES", "ENOTEMPTY"]) {
    await fs.utimes(lock, 0, 0);
    assert.deepEqual(await pre({}, { env: {
      NODE_OPTIONS: '--require "' + probe.replaceAll("\\", "/") + '"', LOCK_ERROR: code,
    } }), {});
  }
  const keep = path.join(lock, "foreign");
  await data(keep, "keep");
  await fs.utimes(lock, 0, 0);
  assert.deepEqual(await pre(), {});
  assert.equal(await fs.readFile(keep, "utf8"), "keep");
});

test("PreInvocation applies native JSON semantics to short and long event lines", async (t) => {
  const { log, pre } = await recoveryFixture(t);
  const cp = JSON.stringify(checkpointRow(1));
  const planner = JSON.stringify(plannerRow(2));
  const escaped = cp.replace("CHECKPOINT", "CHECK\\u0050OINT");
  const message = JSON.stringify({
    type: "SYSTEM_MESSAGE", source: "SYSTEM_SDK", status: "DONE",
    content: "[agy-memmark] active\nglobal index: /x",
  });
  const failures = [];
  let index = 0;
  for (const size of [0, 280000]) {
    const pad = ',"pad":"' + "x".repeat(size) + '"';
    const padded = (row) => row.slice(0, -1) + pad;
    for (const [label, text, inject] of [
      ["literal", padded(cp) + ',"x":invalid}', false],
      ["brackets", padded(cp) + ',"x":[1,2}}', false],
      ["comma", padded(cp) + ',}', false],
      ["duplicate", padded(cp) + ',"type":{}}', false],
      ["exponent", padded(cp) + ',"step_index":1e0}', true],
      ["broken planner", cp + "\n" + padded(planner) + ",}", true],
      ["escaped", padded(escaped) + "}", true],
      ["planner", cp + "\n" + padded(planner.replace("PLANNER", "PL\\u0041NNER")) + "}", false],
      ["message", cp + "\n" + padded(message.replace("SYSTEM_MESSAGE", "SYSTEM_MESS\\u0041GE")) + "}", false],
    ]) {
      for (const end of ["\n", ""]) {
        await data(log, text + end);
        const result = await pre({ conversationId: "json-" + index++ });
        if (!!result.injectSteps !== inject) failures.push({ label, size, end });
      }
    }
  }
  assert.deepEqual(failures, []);
});
