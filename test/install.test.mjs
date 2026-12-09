import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const installer = fileURLToPath(
  new URL("../scripts/install.mjs", import.meta.url),
);
test("shipped bundle installs without dependencies, survives updates, and uninstalls only its own files", async (t) => {
  const base = await fs.mkdtemp(
    path.join(
      process.env.AGY_MEMMARK_TEST_DIR ?? os.tmpdir(),
      "memmark-install-",
    ),
  );
  t.after(() => fs.rm(base, { recursive: true, force: true, maxRetries: 3 }));
  const home = path.join(base, "中文 home");
  const plugins = path.join(home, ".gemini/config/plugins");
  const target = path.join(plugins, "agy-memmark");
  const store = path.join(base, "store");
  const cache = path.join(home, ".gemini/cache/agy-memmark");
  for (const dir of [plugins, cache, store])
    await fs.mkdir(dir, { recursive: true });
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    AGY_MEMMARK_ROOT: store,
  };
  const run = (...args) =>
    spawnSync(process.execPath, [installer, ...args], {
      env,
      encoding: "utf8",
      cwd: base,
    });
  const ok = (...args) => {
    const r = run(...args);
    assert.equal(r.status, 0, r.stderr);
  };
  const legacy = path.join(plugins, "agy-memory");
  await fs.mkdir(legacy);
  await fs.writeFile(path.join(legacy, "plugin.json"), "some other plugin");
  await fs.writeFile(path.join(cache, "config.json"), "{}");
  await fs.mkdir(path.join(cache, "backups"));
  await fs.writeFile(path.join(cache, "backups", "original"), "preserved");
  assert.notEqual(run("--invalid").status, 0);
  assert.deepEqual(await fs.readdir(plugins), ["agy-memory"]);
  ok("--uninstall");
  await fs.mkdir(target);
  await fs.writeFile(
    path.join(target, "plugin.json"),
    '{"name":"another-plugin"}',
  );
  assert.notEqual(run().status, 0);
  assert.notEqual(run("--uninstall").status, 0);
  assert.equal(
    await fs.readFile(path.join(target, "plugin.json"), "utf8"),
    '{"name":"another-plugin"}',
  );
  await fs.rm(target, { recursive: true });
  ok();
  const bomConfig = "\uFEFF{}";
  await t.test("reinstalls with a UTF-8 BOM in the user config", async () => {
    await fs.writeFile(path.join(cache, "config.json"), bomConfig);
    ok();
  });
  const hooks = JSON.parse(
    await fs.readFile(path.join(target, "hooks.json"), "utf8"),
  )["agy-memmark"];
  assert.equal(hooks.PostToolUse[0].matcher, "write_file|edit_file");
  assert.equal(hooks.PreInvocation.length, 1);
  assert.equal(hooks.PreInvocation[0].timeout, 5);
  assert.equal(hooks.PreInvocation[0].matcher, undefined);
  assert.equal(hooks.Stop.length, 1);
  assert.equal(hooks.Stop[0].timeout, 5);
  assert.equal(hooks.Stop[0].matcher, undefined);
  for (const [handler, expect, input] of [
    [hooks.SessionStart[0], {}, { conversationId: "offline-install" }],
    [hooks.PreInvocation[0], {}, { hookEventName: "PreInvocation", conversationId: "offline-install", invocationNum: 0 }],
    [hooks.PreToolUse[0].hooks[0], { decision: "allow" }, { conversationId: "offline-install" }],
    [hooks.PostToolUse[0].hooks[0], {}, { conversationId: "offline-install" }],
    [hooks.Stop[0], {}, { conversationId: "offline-install" }],
  ]) {
    const r = spawnSync(handler.command, {
      shell: true,
      cwd: target,
      env: { ...env, PATH: "" },
      input: JSON.stringify(input),
      encoding: "utf8",
    });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stderr, "");
    assert.deepEqual(JSON.parse(r.stdout), expect);
  }
  assert.deepEqual(await fs.readdir(store), []);
  for (const file of ["LICENSE", "INSTALL.md", "README.md", "README.zh-CN.md", "dist/cli.mjs"])
    await fs.access(path.join(target, file));
  await assertLocalDocLinks(target, ["README.md", "README.zh-CN.md", "INSTALL.md"]);
  await t.test("both documented startup adapters deliver the snapshot as hook context", async () => {
    const populated = path.join(base, "bridge-store");
    await fs.mkdir(path.join(populated, "global"), { recursive: true });
    await fs.writeFile(path.join(populated, "global/MEMORY.md"), '索引 "offline"\n第二行\n');
    const runNode = (args, root) => {
      const r = spawnSync(process.execPath, args, {
        env: { ...env, AGY_MEMMARK_ROOT: root },
        input: JSON.stringify({ hook_event_name: "SessionStart", source: "startup", cwd: base }),
        encoding: "utf8",
      });
      assert.equal(r.status, 0, r.stderr);
      return r.stdout;
    };
    const snapshot = runNode([path.join(target, "dist/cli.mjs"), "snapshot", base], populated);
    assert.match(snapshot, /索引 "offline"\n第二行/);
    for (const doc of ["README.md", "README.zh-CN.md"]) {
      const markdown = await fs.readFile(path.join(target, doc), "utf8");
      const section = markdown.slice(markdown.indexOf("### Codex CLI"));
      const example = /```js\r?\n([\s\S]*?)\r?\n```/.exec(section);
      assert.ok(example, doc);
      const adapter = path.join(base, "memmark-start.mjs");
      await fs.writeFile(adapter, example[1]);
      assert.equal(runNode([adapter], store), "");
      assert.deepEqual(JSON.parse(runNode([adapter], populated)), {
        hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: snapshot },
      });
    }
  });
  env.AGY_MEMMARK_ROOT = target;
  assert.notEqual(run("--uninstall").status, 0);
  env.AGY_MEMMARK_ROOT = store;
  const localRule = path.join(target, "rules", "AGENTS.local.md");
  await fs.writeFile(localRule, "local override\n");
  await fs.writeFile(path.join(target, "personal.txt"), "keep");
  ok();
  assert.equal(await fs.readFile(localRule, "utf8"), "local override\n");
  ok("--uninstall");
  assert.deepEqual(
    (await fs.readdir(target)).sort(),
    ["personal.txt", "rules"],
  );
  assert.equal(await fs.readFile(localRule, "utf8"), "local override\n");
  ok("--uninstall");
  await fs.rm(target, { recursive: true, force: true });

  await t.test("protects pre-existing INSTALL.md on 0.1.0 upgrades and uninstalls", async () => {
    ok();
    const manifestPath = path.join(target, "plugin.json");
    const oldManifest = {
      ...JSON.parse(await fs.readFile(manifestPath, "utf8")),
      version: "0.1.0",
    };
    await fs.writeFile(manifestPath, JSON.stringify(oldManifest, null, 2) + "\n");
    const customInstall = path.join(target, "INSTALL.md");
    await fs.writeFile(customInstall, "my personal install notes\n");

    const blocked = run();
    assert.notEqual(blocked.status, 0);
    assert.match(blocked.stderr, /Pre-existing file blocks upgrade: INSTALL\.md/);
    await fs.writeFile(
      manifestPath,
      JSON.stringify({ ...oldManifest, version: "0.1.1-rc.1" }, null, 2) + "\n",
    );
    assert.notEqual(run().status, 0);
    assert.equal(
      await fs.readFile(customInstall, "utf8"),
      "my personal install notes\n",
    );

    ok("--uninstall");
    assert.deepEqual(await fs.readdir(target), ["INSTALL.md"]);
    assert.equal(
      await fs.readFile(customInstall, "utf8"),
      "my personal install notes\n",
    );
    await fs.rm(target, { recursive: true, force: true });

    // Clean 0.1.0 installation (without personal INSTALL.md) upgrades and uninstalls cleanly.
    ok();
    await fs.writeFile(manifestPath, JSON.stringify(oldManifest, null, 2) + "\n");
    await fs.rm(customInstall);
    ok();
    await fs.access(customInstall);
    ok("--uninstall");
    await assert.rejects(fs.access(target));
  });
  assert.equal(
    await fs.readFile(path.join(legacy, "plugin.json"), "utf8"),
    "some other plugin",
  );
  assert.equal(
    await fs.readFile(path.join(cache, "backups", "original"), "utf8"),
    "preserved",
  );
  assert.equal(
    await fs.readFile(path.join(cache, "config.json"), "utf8"),
    bomConfig,
  );
});

async function assertLocalDocLinks(rootDir, docFiles) {
  const mdLink = /\[[^\]\n]+\]\(([^)\n]+)\)/g;
  const hrefAttr = /href="([^"]+)"/g;
  for (const name of docFiles) {
    const content = await fs.readFile(path.join(rootDir, name), "utf8");
    const stripped = content.replace(/```[\s\S]*?```/g, "");
    for (const re of [mdLink, hrefAttr]) {
      for (const m of stripped.matchAll(re)) {
        const raw = m[1].trim().split("#")[0];
        if (!raw || /^https?:\/\//i.test(raw)) continue;
        const resolved = path.resolve(rootDir, raw);
        assert.ok(
          resolved.startsWith(rootDir),
          `${name} link escapes root: ${raw}`,
        );
        await fs.access(resolved);
      }
    }
  }
}

function tableCommands(markdown) {
  const found = [];
  for (const m of markdown.matchAll(/^\|\s*`([a-z-]+)(?:\s[^`]*)?`\s*\|/gm))
    found.push(m[1]);
  return found;
}

test("distribution manifests, versions, CLI commands, and doc links stay aligned", async () => {
  const repoRoot = fileURLToPath(new URL("../", import.meta.url));
  const pkg = JSON.parse(
    await fs.readFile(path.join(repoRoot, "package.json"), "utf8"),
  );
  const plugin = JSON.parse(
    await fs.readFile(path.join(repoRoot, "plugin.json"), "utf8"),
  );
  const lock = JSON.parse(
    await fs.readFile(path.join(repoRoot, "package-lock.json"), "utf8"),
  );
  assert.equal(pkg.name, plugin.name);
  assert.equal(pkg.version, plugin.version);
  assert.equal(lock.version, pkg.version);
  assert.equal(lock.packages?.[""]?.version, pkg.version);

  for (const rel of pkg.files) {
    await fs.access(path.join(repoRoot, rel));
  }

  const readmeEn = await fs.readFile(path.join(repoRoot, "README.md"), "utf8");
  const readmeZh = await fs.readFile(
    path.join(repoRoot, "README.zh-CN.md"),
    "utf8",
  );
  const skill = await fs.readFile(
    path.join(repoRoot, "skills/memory/SKILL.md"),
    "utf8",
  );

  const expectedCliTable = [
    "status",
    "resolve",
    "search",
    "save",
    "link",
    "doctor",
    "archive",
    "import-claude",
  ];
  assert.deepEqual(tableCommands(readmeEn), expectedCliTable);
  assert.deepEqual(tableCommands(readmeZh), expectedCliTable);
  assert.match(readmeEn, /dist\/cli\.mjs snapshot\b/);
  assert.match(readmeZh, /dist\/cli\.mjs snapshot\b/);
  assert.deepEqual(tableCommands(skill), ["status", "search", "save", "doctor", "link"]);

  await assertLocalDocLinks(repoRoot, [
    "README.md",
    "README.zh-CN.md",
    "INSTALL.md",
  ]);
});
