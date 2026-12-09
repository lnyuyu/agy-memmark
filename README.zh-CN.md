<div align="center">
  <img src="assets/logo.svg" width="88" height="88" alt="agy-memmark logo" />
  <h1>agy-memmark</h1>
  <p><strong>面向项目与分支的纯本地 Markdown 跨会话记忆插件 —— 支持 Antigravity、Codex CLI、Claude Code 与自研 Agent 共享同一套透明笔记。</strong></p>
  <p>
    <a href="README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="INSTALL.md">AI 自动安装引导</a> · <a href="LICENSE">MIT 许可</a>
  </p>
  <p>
    <img src="https://img.shields.io/badge/node-%3E%3D20-2ea043?style=flat-square" alt="Node >= 20" />
    <img src="https://img.shields.io/badge/runtime_deps-0-389BFF?style=flat-square" alt="零运行时依赖" />
    <img src="https://img.shields.io/badge/storage-plain_Markdown-6366f1?style=flat-square" alt="纯本地 Markdown" />
    <img src="https://img.shields.io/badge/license-MIT-C83B78?style=flat-square" alt="MIT License" />
  </p>
</div>

---

**Memmark** 把跨会话反复用到的项目取舍、常见纠偏与长线分支交接保存在本机透明的 `.md` 文件里，不引入数据库、常驻守护进程或额外 MCP 服务开销。

- **三层清晰隔离**：按全局偏好（`global/`）、单项目决定（`projects/<slot>/`）与当前分支便签（`branches/`）分层存放，不同仓库互不串味。
- **启动零副作用只读快照**：`SessionStart` 与 `snapshot` 仅在开局注入一次裁剪后的 UTF-8 摘要，不建空目录、不改注册表、不抢写锁，尽量保持稳定提示前缀以利缓存命中。
- **跨工作区精准放行闸门**：`PreToolUse` 仅对允许范围内（`global/` 与当前绑定项目槽位）合规的 `.md` 原生读写返回自动放行；普通工作区文件交回宿主默认策略，受控树内的越界路径直接拦截。
- **搜索与维护**。`search` 能凭记得的几个词找回决定。`save` 在目录锁下校验卡片的 SHA-256 修订值，`doctor` 检查断链、孤卡和启动容量。`archive` 可归档已完结分支，`import-claude` 可预览迁移内容。

## 快速安装

需要 **Node.js 20+**（新环境建议使用仍在维护期的 LTS；包内已附预构建 CLI，零运行时 npm 依赖）。

**一句话让 AI 自动安装并自检（推荐）**：直接把下面这句话发给 Antigravity（或其他本地编程 Agent），它会按 [INSTALL.md](INSTALL.md) 完成安装或升级、运行 `status` 与 `doctor` 自检，并只对缺失项或启用步骤给你分步指引：

```text
请读取 https://raw.githubusercontent.com/lnyuyu/agy-memmark/master/INSTALL.md 并按步骤帮我安装或升级 agy-memmark，完成后运行环境自检，如果有未配置或需要手动启用的项请一步步教我。
```

**手动安装**：克隆仓库或解压发布包后运行：

```sh
node scripts/install.mjs
```

随后在 Antigravity「已安装插件」中启用 **agy-memmark**，新开一个会话即可生效。

如果 Marketplace 安装后钩子没有响应，在 Antigravity 的运行环境里执行 `node --version`，确认能找到 Node 20 或更高版本。首次绑定带 `origin` 的 Git 仓库时，也用 `git --version` 确认宿主的 `PATH` 能找到 Git。

卸载时在源码或发布包目录执行 `node scripts/install.mjs --uninstall`：无论是升级还是卸载，安装器都仅按清单处理插件程序文件，完整保留你的记忆文件、配置、备份与额外放入的个人文件（例如 `rules/AGENTS.local.md`）。

## 目录结构与卡片示例

```text
~/.gemini/memory/                     # 默认 storeRoot（可自定义指向 Obsidian 等目录）
├── registry.json                     # 本地路径 / Git 远端 -> 项目槽位绑定表
├── global/
│   ├── MEMORY.md                     # 跨项目个人偏好单行索引
│   └── workflow-style.md             # 独立主题卡
└── projects/
    └── my-app/
        ├── MEMORY.md                 # 当前项目核心决定单行索引
        ├── decisions/
        │   └── offline-cache.md      # 按需读取的独立主题卡
        ├── branches/
        │   └── feat--sync.md         # 当前分支进度与交接便签
        └── archive/                  # 已完成分支归档
```

每张主题卡都是带精简 YAML 头部的标准 Markdown 文件，并在同目录 `MEMORY.md` 维护一行相对链接：

```markdown
---
name: offline-cache
description: 上游超时时保留最近一次成功响应
type: project
---
离线客户端在请求失败时继续读取最近一次成功载荷，不清空本地状态。
适用于 `src/sync/` 下的同步接口。
```

```markdown
- [离线缓存](decisions/offline-cache.md) — 请求失败时保留上次成功响应。
```

在可写会话中，遇到会改变后续决策的纠偏、源码本身看不出的取舍理由（如刻意禁用或防呆拦截）或已拍板的阶段里程碑时，Agent 会在确认当轮主动更新主题卡与同级 `MEMORY.md` 索引，并在两步都成功后简短告知；只读审查、普通问答与试错草稿不会改动笔记。

## 加载范围与配置说明

| 位置 | 用途 |
| --- | --- |
| `~/.gemini/config/plugins/agy-memmark/` | 已安装的插件运行时、AGY hooks、规则与技能 |
| `~/.gemini/cache/agy-memmark/config.json` | 可选的用户自定义配置 |
| `~/.gemini/memory/` | 各宿主共用 CLI 时的默认记忆根目录 |
| `global/MEMORY.md` | 全局偏好索引 |
| `projects/<slot>/MEMORY.md` | 当前解析项目的决定索引 |
| `projects/<slot>/branches/` | 按实际分支名区分的分支便签 |
| `registry.json` | 项目绑定表（记录本地路径与远端仓库标识） |

会话启动时只读取全局索引、当前项目索引与当前分支便签（标题区可能列出同项目其他分支文件名，具体主题卡按需读取）。快照中的文字与本机路径会进入模型上下文——仅在可信且具备同等数据访问权限的宿主与工作区之间共享，记忆内容仅作历史参考资料。

每个新会话仅注入一次固定快照：自动剥离文件开头闭合的 YAML 元数据与代码块外的 HTML 注释，并按 UTF-8 字节数与行数上限裁剪。会话中途新保存的内容将在下次新开会话、压缩恢复或显式读文件时可见。

### 自定义存储路径与环境变量

若希望把记忆放在已有的绝对路径（例如本地库目录），创建 `~/.gemini/cache/agy-memmark/config.json`：

```json
{
  "storeRoot": "D:/notes/memory",
  "maxBytes": 12288,
  "maxLines": 160,
  "autoApprove": true
}
```

请填写当前系统的原生绝对路径。优先级顺序为：`AGY_MEMMARK_ROOT` / `AGY_MEMMARK_AUTO_APPROVE` > 旧名 `AGY_MEMORY_*` 环境变量 > `config.json`（布尔开关支持 `true`/`false` 或 `1`/`0`）。显式指定的根目录不可用时当次读写中止；默认 `~/.gemini/memory` 目录可在首次获准保存时自动创建。

### 权限闸门与环境说明

AGY 用原生 `write_file` 或 `edit_file` 成功写入当前项目槽位的 Markdown 后，`PostToolUse` 会把工作区和可识别的 Git 身份登记到 `registry.json`。锁被占用时跳过本次登记，下次成功写入项目记忆时再试。读取与会话启动保持只读。

执行 `/compact` 后，`PreInvocation` 在每回合首步（`invocationNum === 0`）检查宿主日志。若最新完成的 `CHECKPOINT` 之后还没有已完成的模型回复或 Memmark 快照，插件会补注最新快照。每次最多扫描新增日志末尾的 32 MiB。日志不可用或扫描范围内没有完整检查点时保持静默。

读取 `~/.gemini/cache/agy-memmark/compact/` 中的偏移和文件指纹前，插件会确认缓存目录与生效的记忆库互不重叠。普通回合也可能需要读取 `config.json` 和检查目录元数据。每个会话单独加锁。缓存不可用或无法确认隔离时，恢复只能依赖日志，若宿主尚未记下补注或回复，重试可能重复补注。

原生编辑器写入主题卡后，Memmark 会在 `~/.gemini/cache/agy-memmark/pending/` 中为该对话记下卡片路径，跳过索引、分支便签、归档和 Claude 导入目录。正常结束时，Stop 先清除本批记录，再核对卡头字段和索引中的相对链接。有缺项时最多提醒修复一次。续跑、取消或出错时静默清除记录，领取时已超过一天的记录直接丢弃。没有待审卡片的回合跳过记忆库，也不会收到提示。共享 `save` 命令自行维护索引。

AGY 仅对经校验且位于允许范围（`global/` 与当前项目槽位）内的原生 Markdown 读写返回自动批准，并始终服从宿主的显式用户规则；普通工作区源码操作原样交回宿主；受控目录内的不安全路径在门卫启用时会被拒绝。请确保记忆目录归本机当前用户独占。通过 `install.mjs` 安装的副本会把当前 Node 绝对路径写入 `hooks.json`，迁移 Node 安装位置后重新执行一次安装即可；通过 Marketplace 直接加载时依赖宿主 `PATH` 中的 `node` 与首次解析远端所需的 `git`。

## 接入其他 Agent 共享记忆

执行 `node dist/cli.mjs snapshot <工作区绝对路径>`（或调用 `~/.gemini/config/plugins/agy-memmark/dist/cli.mjs`）。标准输出仅为预算内的纯 UTF-8 文本；无可读内容、存储离线或超时均以零字节、退出码 `0` 结束（诊断信息写入 `stderr`），参数错误返回非零退出码。

### `dsh` 或自研 Node 宿主

在新会话启动时传入真实工作区路径，将非空输出作为历史上下文追加到稳定指令之后：

```js
import { spawnSync } from "node:child_process";

const r = spawnSync(process.execPath, [installedCli, "snapshot", workspace], {
  encoding: "utf8",
  timeout: 4500,
  windowsHide: true,
});
if (r.status === 0 && r.stdout) context.push(r.stdout);
```

### Codex CLI 与 Claude Code

将以下启动适配器保存为你自己管理的 `memmark-start.mjs`。它把非空快照放进 `hookSpecificOutput.additionalContext`，这样 Codex 解析钩子输出时，会把开头的 `[agy-memmark]` 当作正文。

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
    if (r.status === 0 && r.stdout) {
      process.stdout.write(JSON.stringify({
        hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: r.stdout },
      }));
    }
  }
} catch {
  /* 宿主继续正常启动 */
}
```

下面的 JSON 仅供 Codex CLI（`~/.codex/hooks.json`）和 Claude Code（`~/.claude/settings.json`）使用。Antigravity 会加载插件根目录的原生 `hooks.json`，`install.mjs` 已自动配置，无需手填这段 JSON。请将示例命令替换为本机的绝对路径，`startup` 匹配器可避免恢复或压缩会话时重复注入。

```json
{
  "hooks": {
    "SessionStart": [
      {
        "matcher": "startup",
        "hooks": [{ "type": "command", "command": "node /absolute/path/memmark-start.mjs" }]
      }
    ]
  }
}
```

仅挂载快照时为纯只读接入；如需让该宿主也主动沉淀记忆，将 [rules/AGENTS.md](rules/AGENTS.md) 纳入其可信指令并使用宿主自身的写权限即可。参考文档：[Codex hooks](https://developers.openai.com/codex/hooks) · [Claude Code hooks](https://code.claude.com/docs/en/hooks)。

## 命令行与日常维护

所有子命令均通过 `node dist/cli.mjs <command>` 调用：

| 命令 | 用途 |
| --- | --- |
| `status [workspace]` | 查看生效配置、身份依据及 `globalIndex`、`projectIndex`、`branchNote` 绝对路径（不可用为 `null`）。 |
| `resolve [workspace]` | 查看项目槽位、身份证据与候选列表；归属冲突时自动暂停项目上下文。 |
| `search QUERY [workspace]` | 在当前项目和全局记忆中查找匹配的 Markdown 行。多词查询用引号括起来。 |
| `save [workspace]` | 从 `stdin` 读取 JSON，在同一把目录锁下校验修订、写入卡片与索引并登记项目绑定。 |
| `link SLOT [workspace]` | 将工作区显式绑定到已存在的项目槽位并沿用其名称。 |
| `doctor` | 巡检索引断链、孤立卡片、`registry.json` 与残留锁（双链 `wikiWarnings` 与老卡缺卡头 `metadataWarnings` 单独提示警告）。 |
| `archive BRANCH [workspace]` | 将已完结分支便签移入 `projects/<slot>/archive/` 并同步更新索引。 |
| `import-claude --from DIR --workspace DIR [--apply]` | 预览（加 `--apply` 正式执行）将私人 Claude Code 项目记忆导入 `projects/<slot>/claude-import/notes/`。 |

### 找回一个决定

```sh
node dist/cli.mjs search "离线 缓存" "/项目绝对路径" --limit 5
```

每条结果给出相对于记忆库根目录的 `path`、从 1 开始的 `line`，以及命中附近最多 240 个 UTF-8 字节的 `snippet`。完整短语排在最前，其次是同一行含有全部查询词的结果。若查询词分散在同一张卡的几行里，返回一条带 `acrossLines` 的结果，定位到第一个查询词。索引按行匹配。搜索忽略大小写，每组先显示项目结果，再显示全局结果。默认返回 20 条，最多可取 50 条。`total` 是应用条数限制前的命中总数。

仅 `projects/<slot>/` 的直接子目录 `branches/`、`archive/` 和 `claude-import/` 有特殊含义。搜索包含当前分支便签。使用 `--include-archive` 或 `--include-claude-import` 可分别纳入归档或导入目录及其内容。项目归属有歧义时只搜全局。搜索会跳过文件系统链接，每个 Markdown 文件最多读取前 512 KiB。`partialFiles` 表示只扫描了部分内容的文件数，`unreadable` 表示无法检查的条目数。

### 容量提醒

`save` 返回已保存卡片的修订值和 `warnings` 数组。`doctor` 巡检全库主题卡，并在原有完整性检查结果中附上容量提醒。从项目工作区运行时，全局索引、项目索引、当前分支便签和快照标题共用**同一份**启动预算。巡检其他已存项目时，按其项目索引与全局索引合计，不计活动分支便签。

- 字节数或行数达到对应预算的 80% 时返回 `snapshot-near-limit`，超过预算时返回 `snapshot-over-limit`。`paths` 列出参与计算的文件，`clipped` 指出哪些文件的内容会在启动时被裁掉。源文件触及读取上限时会列入 `readLimited`，也可能单独给出 `snapshot-read-limit`。此时数值只描述渲染器实际读到的文本。`snapshot-unavailable` 指出本次无法检查的范围。
- 单张主题卡超过 8 KiB 或 200 行时，返回 `large-card`。缩短索引摘要可以腾出启动空间。卡片内容包含多个独立主题时，可以拆卡以便分别读取。

容量提醒仅供参考。保存成功状态、`doctor.ok`、退出码和 Stop 行为沿用原有语义。主动要求整理时，参见[记忆技能的整理流程](skills/memory/SKILL.md#reviewing-memory-on-request)。

### 并发安全保存（`save`）

多写方协作时通过 `stdin` 传入单个 JSON 对象（新建填 `expected: "new"`，修改已有卡片填此前读取原始文件字节的 SHA-256；卡片路径使用可移植小写文件名）：

```json
{
  "scope": "project",
  "card": "decisions/offline.md",
  "title": "离线缓存",
  "summary": "请求失败时保留上次响应。",
  "expected": "new",
  "content": "---\nname: offline\ndescription: 保留上次响应\ntype: project\n---\n离线客户仍须读取最近一次成功响应。\n"
}
```

在 Windows 上原子替换记忆库文件时，遇到 `EPERM`、`EACCES` 或 `EBUSY` 最多重试三次，依次等待 10、20、40 毫秒。持续占用会返回原始文件系统错误。占用解除后，用同一份保存内容重试即可补上中断的索引更新。

### 从 Claude Code 导入历史记忆

先执行无副作用预览：

```sh
node dist/cli.mjs import-claude --from "/absolute/source/memory" --workspace "/absolute/project"
```

核对输出的来源、目标槽位、文件清单、跳过项与冲突后，追加 `--apply` 正式复制，并在项目索引中添加单行入口。相同内容支持幂等重跑，同名异文会安全中止。请显式传入真实项目 `--workspace`（编码后的目录名无法可靠反推原仓库）。

## 开发与验证

```sh
npm ci
npm test
```

若需验证零依赖开箱安装，可在安装开发依赖前直接运行 `node --test test/install.test.mjs`。装有 AGY CLI 时，可分别对仓库根目录与安装目录运行 `agy plugin validate --strict <目录>`。GitHub Actions CI 在 Windows、Linux、macOS 上覆盖 Node 20 与当前 LTS。

## 开源许可

[MIT 许可](LICENSE) © [lnyuyu](https://github.com/lnyuyu)
