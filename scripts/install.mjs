import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const name = "agy-memmark";
const source = fileURLToPath(new URL("../", import.meta.url));
const files = [
  "plugin.json",
  "hooks.json",
  "assets/logo.svg",
  "dist/cli.mjs",
  "rules/AGENTS.md",
  "skills/memory/SKILL.md",
  "README.md",
  "README.zh-CN.md",
  "LICENSE",
];
const directories = [
  ...new Set(
    files.flatMap((file) => {
      const parts = file.split("/").slice(0, -1);
      return parts.map((_, i) => parts.slice(0, i + 1).join("/"));
    }),
  ),
];
async function stat(file) {
  try {
    return await fs.lstat(file);
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
    return null;
  }
}
async function regular(file) {
  const st = await stat(file);
  if (st && (!st.isFile() || st.nlink !== 1))
    throw Error("Unexpected plugin file: " + file);
  return st;
}
async function directory(file) {
  const st = await stat(file);
  if (st && !st.isDirectory())
    throw Error("Expected a direct directory: " + file);
  return st;
}
async function projected(file) {
  if (await stat(file)) return fs.realpath(file);
  return path.join(await projected(path.dirname(file)), path.basename(file));
}
function inside(parent, child) {
  const rel = path.relative(parent, child);
  return (
    !rel ||
    (!path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + path.sep))
  );
}
function hookNode() {
  if (process.platform === "win32") {
    if (/[%!"\r\n]/.test(process.execPath))
      throw Error(
        "Install using a Node path without shell expansion characters",
      );
    return '"' + process.execPath + '"';
  }
  return "'" + process.execPath.replaceAll("'", "'\\''") + "'";
}
async function install() {
  const args = process.argv.slice(2);
  const uninstall = args.length === 1 && args[0] === "--uninstall";
  if (args.length && !uninstall)
    throw Error("Usage: node scripts/install.mjs [--uninstall]");
  const home = await fs.realpath(os.homedir());
  const gemini = path.join(home, ".gemini"),
    cfg = path.join(gemini, "config");
  const plugins = path.join(cfg, "plugins"),
    target = path.join(plugins, name);
  for (const dir of [gemini, cfg, plugins]) await directory(dir);
  if (uninstall && !(await directory(target))) return;
  const configFile = path.join(gemini, "cache", name, "config.json");
  const settings = (await stat(configFile))
    ? JSON.parse((await fs.readFile(configFile, "utf8")).replace(/^\uFEFF/, ""))
    : {};
  const store =
    process.env.AGY_MEMMARK_ROOT ??
    process.env.AGY_MEMORY_ROOT ??
    settings.storeRoot ??
    path.join(gemini, "memory");
  if (typeof store !== "string" || !path.isAbsolute(store))
    throw Error("Invalid memory root");
  for (const other of [await projected(store), await fs.realpath(source)]) {
    if (inside(target, other) || inside(other, target))
      throw Error("Plugin overlaps source or memory data");
  }
  if (!uninstall) {
    if (
      JSON.parse(await fs.readFile(path.join(source, "plugin.json"), "utf8"))
        .name !== name
    )
      throw Error("Source identity mismatch");
    for (const f of files)
      if (!(await regular(path.join(source, f))))
        throw Error("Incomplete distribution: " + f);
  }
  await fs.mkdir(plugins, { recursive: true, mode: 0o700 });
  const lock = path.join(plugins, "." + name + ".install-lock");
  await fs.mkdir(lock, { mode: 0o700 });
  try {
    const existing = await directory(target);
    if (existing) {
      const manifest = path.join(target, "plugin.json");
      const owned = await regular(manifest);
      if (!owned && uninstall) return;
      if (
        !owned ||
        JSON.parse(await fs.readFile(manifest, "utf8")).name !== name
      )
        throw Error("Destination belongs to another installation");
      for (const dir of directories) await directory(path.join(target, dir));
      for (const f of files) await regular(path.join(target, f));
    }
    if (uninstall) {
      if (!existing) return;
      // Keep the identity file until all other owned files have been removed.
      for (const f of [...files.slice(1), files[0]])
        await fs.rm(path.join(target, f), { force: true });
      for (const dir of [...directories].reverse().concat("")) {
        const location = path.join(target, dir);
        if ((await directory(location)) && !(await fs.readdir(location)).length)
          await fs.rmdir(location);
      }
      return;
    }
    const stage = await fs.mkdtemp(path.join(plugins, "." + name + "-stage-"));
    try {
      for (const dir of directories)
        await fs.mkdir(path.join(stage, dir), { recursive: true, mode: 0o700 });
      for (const f of files) {
        const dest = path.join(stage, f);
        let data = await fs.readFile(path.join(source, f));
        if (f === "hooks.json") {
          const hooks = JSON.parse(data.toString("utf8"));
          const spec = hooks[name];
          for (const handler of [
            ...spec.SessionStart,
            ...spec.Stop,
            ...[...spec.PreToolUse, ...spec.PostToolUse].flatMap(
              (entry) => entry.hooks,
            ),
          ]) {
            if (!handler.command.startsWith("node ./dist/cli.mjs "))
              throw Error("Unexpected hook command");
            handler.command = hookNode() + handler.command.slice(4);
          }
          data = Buffer.from(JSON.stringify(hooks, null, 2) + "\n");
        }
        await fs.writeFile(dest, data, { mode: 0o600, flag: "wx" });
      }
      if (!existing) await fs.rename(stage, target);
      else {
        for (const dir of directories)
          await fs.mkdir(path.join(target, dir), {
            recursive: true,
            mode: 0o700,
          });
        for (const f of [...files.slice(1), files[0]])
          await fs.rename(path.join(stage, f), path.join(target, f));
      }
    } finally {
      await fs.rm(stage, { recursive: true, force: true });
    }
    console.log(target);
  } finally {
    await fs.rmdir(lock);
  }
}
try {
  await install();
} catch (err) {
  console.error("agy-memmark:", err.message);
  process.exitCode = 1;
}
