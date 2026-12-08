import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { spawn, spawnSync, execFileSync } from "node:child_process";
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
