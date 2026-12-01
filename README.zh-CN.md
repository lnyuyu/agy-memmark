# Memmark — 本地 Markdown 记忆本

[English](README.md)

下载并解压发布包，或克隆仓库，在目录中运行：

```sh
node scripts/install.mjs
```

需要 Node.js 20 或更高版本，新安装建议选仍受支持的 LTS。包内已有可直接运行的 CLI，安装无需编译或下载 npm 依赖。在 Antigravity 已安装插件中启用 **Memmark**，再开一个新会话。卸载时从源码或发布包运行 `node scripts/install.mjs --uninstall`。安装器按清单移除程序文件，保留记忆、配置、备份和用户额外放入的文件。

在允许写入的协作中，遇到会重复用到的纠偏、代码解释不了的取舍或影响下次接手的分支节点，Agent 可主动更新主题卡和索引。两步都成功后顺口说明记下了什么。只读审查、普通问答和一次性修复无需建卡。

## 文件放在哪里

| 位置 | 用途 |
| --- | --- |
| `~/.gemini/config/plugins/agy-memmark/` | 插件程序、AGY hooks、规则和技能 |
| `~/.gemini/cache/agy-memmark/config.json` | 可选的用户配置 |
| `~/.gemini/memory/` | 各宿主使用同一 CLI 时的默认记忆根 |
| `global/MEMORY.md` | 全局偏好索引 |
| `projects/<slot>/MEMORY.md` | 当前项目决定索引 |
| `projects/<slot>/branches/` | 按实际分支名区分的分支便签 |
| `registry.json` | 项目绑定，包含本地路径、远端标识等信息 |

启动时只加载全局索引、项目索引与当前分支便签。标题区可能列出其他分支文件名，独立主题卡按需打开。快照中的文字与本机路径会进入所接入模型的上下文。只在可信、具有相同数据访问权限的宿主和工作区之间共享，记忆中的文字仅是历史资料。

AGY 每个新会话注入一次。快照移除文件开头完整的 YAML 元数据以及代码外的 HTML 注释，按 UTF-8 字节和行数裁剪。会话期间保存的修改留给下一次快照或显式读取。这能减少对稳定提示前缀的改动，实际缓存命中取决于宿主与模型服务。

自定义存储时，在上表的配置文件中填写已经存在的绝对目录。例如：

```json
{"storeRoot":"D:/notes/memory","maxBytes":12288,"maxLines":160,"autoApprove":true}
```

优先读取 `AGY_MEMMARK_ROOT` 和 `AGY_MEMMARK_AUTO_APPROVE`，其次读取对应旧名 `AGY_MEMORY_*` 环境变量，再取新名配置文件。开关接受 true/false 或 1/0。显式根不可用时本次读取或写入中止；默认根可由首次获准的保存创建。公共安装器只管理新名插件。

AGY 只对经校验、位于允许范围的原生 Markdown 操作请求自动批准，仍遵循宿主的显式规则。普通源码操作交回宿主。门卫启用时，受控树中不安全的路径会被拒绝。保持记忆目录由本机用户独占。安装副本的 hooks 使用安装时 Node 的绝对路径，更换 Node 位置后重新安装。Marketplace 直接加载的便携清单依赖宿主 PATH，首次解析 Git 远端也可能需要该 PATH 中有 Git。

## 接入其他 Agent

在分发目录运行 `node dist/cli.mjs snapshot <工作区绝对路径>`，也可直接使用已安装 CLI 的绝对路径。stdout 只有预算内的 UTF-8 文本。没有可读记忆时返回零字节；离线和超时也以零字节、退出码 0 结束，简短原因在 stderr。参数错误返回非零。快照和 AGY SessionStart 都不会创建目录、注册别名或申请写锁。

**dsh 和自研 Node 宿主**可以在新会话开始时传入实际工作区，将返回值作为历史上下文追加到稳定指令之后：

```js
import { spawnSync } from "node:child_process";
const r = spawnSync(process.execPath, [installedCli, "snapshot", workspace], {
  encoding: "utf8", timeout: 4500, windowsHide: true
});
if (r.status === 0 && r.stdout) context.push(r.stdout);
```

**Codex CLI 和 Claude Code** 可共用一个启动适配器。将下面内容保存在自己管理的 `memmark-start.mjs` 中，从事件读取当前工作区：

```js
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
try {
  const { cwd } = JSON.parse(readFileSync(0, "utf8"));
  if (typeof cwd === "string" && path.isAbsolute(cwd)) {
    const cli = path.join(homedir(), ".gemini/config/plugins/agy-memmark/dist/cli.mjs");
    const r = spawnSync(process.execPath, [cli, "snapshot", cwd], { encoding: "utf8", timeout: 4500 });
    if (r.status === 0) process.stdout.write(r.stdout);
  }
} catch { /* 宿主继续启动 */ }
```

把以下配置合入 Codex 的 `~/.codex/hooks.json` 或 Claude Code 的 `~/.claude/settings.json`。将示例命令替换为本机实际路径，并按宿主使用的 shell 处理引号。匹配 `startup` 可避免会话恢复或压缩时重复注入。

```json
{"hooks":{"SessionStart":[{"matcher":"startup","hooks":[{"type":"command","command":"node /absolute/path/memmark-start.mjs"}]}]}}
```

如需主动保存，将[记忆规则](rules/AGENTS.md)纳入该宿主的可信指令，写入仍使用自己的权限。只挂快照即可获得只读接入。[Codex hooks](https://developers.openai.com/codex/hooks) · [Claude Code hooks](https://code.claude.com/docs/en/hooks)

## 保存、导入与维护

下列命令均接在 `node dist/cli.mjs` 后：

| 命令 | 用途 |
| --- | --- |
| `status [workspace]` | 查看生效配置、身份，以及绝对路径 `globalIndex`、`projectIndex`、`branchNote`。不可用路径为 null。 |
| `resolve [workspace]` | 查看槽位、身份依据和候选。归属冲突时暂停项目上下文。 |
| `save [workspace]` | 从 stdin 读取 JSON，在同一把锁下检查卡片修订、保存卡与索引、登记项目。 |
| `link SLOT [workspace]` | 将经确认的工作区绑定到已有内容的槽位，沿用其名称。 |
| `doctor` | 检查本地索引链接、孤卡、注册表与残留锁，单独报告 wiki 链接警告。 |
| `archive BRANCH [workspace]` | 将已完成分支的便签归档并更新索引。 |

多个写方共同使用 `save` 时，stdin 传一个 JSON 对象，例如：

```json
{"scope":"project","card":"decisions/offline.md","title":"离线缓存","summary":"请求失败时保留上次响应。","expected":"new","content":"---\nname: offline\ndescription: 保留上次响应\ntype: project\n---\n离线客户仍须读取最近一次成功响应。\n"}
```

新卡用 `expected: "new"`，编辑已有卡时填写之前读取的原始文件字节的 SHA-256。成功响应包含新修订值。文件名使用可移植的小写字符。共用写入口的参与方可合并并发索引更新，直接使用宿主文件工具时应匹配旧文本，冲突后重读。若卡已写成但索引失败，如实说明，重读后修复缺失链接，或重试完全相同的保存。恢复残留锁前先确认没有活跃写方。CLI 也须遵循本轮写权限。

预览从一个明确选定的 Claude Code 私人项目目录导入：

```sh
node dist/cli.mjs import-claude --from "/absolute/source/memory" --workspace "/absolute/project"
```

核对来源、目标槽位、文件数、跳过项与冲突后，原命令加 `--apply` 才写入。普通 UTF-8 Markdown 保存在目标项目的 `claude-import/notes/`，项目索引只增加一个入口。内容相同可重跑，同路径内容不同会中止。请给出真正的项目工作区；编码后的目录名无法可靠反推仓库。团队资料需有意识地单独选取，共享前确认各宿主都可以读取这些内容。

## 贡献与验证

先运行 `npm ci`，再运行 `npm test` 完成类型检查、构建和单测。验证开箱安装时，在安装开发依赖之前运行 `node --test test/install.test.mjs`。使用 AGY CLI 分别对源码和安装目录执行 `agy plugin validate --strict <目录>`。CI 覆盖 Windows、Linux、macOS，分别使用 Node 20 和当前 LTS。

[MIT 许可](LICENSE) · [lnyuyu](https://github.com/lnyuyu)

