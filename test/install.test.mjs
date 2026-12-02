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
  assert.equal(hooks.Stop.length, 1);
  assert.equal(hooks.Stop[0].timeout, 5);
  assert.equal(hooks.Stop[0].matcher, undefined);
  for (const [handler, expect] of [
    [hooks.SessionStart[0], {}],
    [hooks.PreToolUse[0].hooks[0], { decision: "allow" }],
    [hooks.PostToolUse[0].hooks[0], {}],
    [hooks.Stop[0], {}],
  ]) {
    const r = spawnSync(handler.command, {
      shell: true,
      cwd: target,
      env: { ...env, PATH: "" },
      input: JSON.stringify({ conversationId: "offline-install" }),
      encoding: "utf8",
    });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout), expect);
  }
  assert.deepEqual(await fs.readdir(store), []);
  for (const file of ["LICENSE", "README.zh-CN.md", "dist/cli.mjs"])
    await fs.access(path.join(target, file));
  env.AGY_MEMMARK_ROOT = target;
  assert.notEqual(run("--uninstall").status, 0);
  env.AGY_MEMMARK_ROOT = store;
  await fs.writeFile(path.join(target, "personal.txt"), "keep");
  ok("--uninstall");
  assert.deepEqual(await fs.readdir(target), ["personal.txt"]);
  ok("--uninstall");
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
