<div align="center">

# 🔍 BugRCA

**面向禅道（ZenTao）缺陷的自动化根因分析（RCA）助手**

自动拉取缺陷详情、附件与钉钉网盘日志 · 独立 Git Worktree 隔离 · 通用 ACP 编码 Agent 只读分析 · 飞书 Card 2.0 实时推送与交互审批

<p>
  <img src="https://img.shields.io/badge/Node.js-24%2B-339933?logo=node.js&logoColor=white" alt="Node.js 24+" />
  <img src="https://img.shields.io/badge/TypeScript-5.9-3178C6?logo=typescript&logoColor=white" alt="TypeScript 5.9" />
  <img src="https://img.shields.io/badge/Protocol-ACP-6E56CF" alt="ACP Protocol" />
  <img src="https://img.shields.io/badge/Feishu-Card%20JSON%202.0-00D6B9" alt="Feishu Card 2.0" />
  <img src="https://img.shields.io/badge/Storage-node%3Asqlite-003B57?logo=sqlite&logoColor=white" alt="SQLite" />
</p>

<p>
  <a href="#-核心特性">核心特性</a> •
  <a href="#-整体架构">整体架构</a> •
  <a href="#-快速开始">快速开始</a> •
  <a href="#-客户端配置bugrcaconfigts">客户端配置</a> •
  <a href="#-提示词与报告模板">提示词模板</a> •
  <a href="#-飞书代理网关">飞书网关</a> •
  <a href="#-飞书群交互命令">群聊命令</a> •
  <a href="#-开发构建与测试">开发与构建</a>
</p>

</div>

---

## ✨ 核心特性

<table>
  <tr>
    <td width="50%">
      <strong>🔌 通用 ACP 协议接入</strong><br/>
      基于标准 <b>ACP (Agent Client Protocol)</b> over stdio，内置 <code>opencode</code>、<code>agy</code>、<code>claude</code>、<code>codex</code> 预设，并支持任意自定义 ACP 服务端，不绑定特定厂商。
    </td>
    <td width="50%">
      <strong>🌿 Git Worktree 与 BugLog 隔离</strong><br/>
      每个 Bug 分配独立分支、独立 Worktree 与时间戳 <code>BugLog</code> 目录，自动维护 VS Code <code>.code-workspace</code>，关闭后自动归档并在重开时恢复历史上下文。
    </td>
  </tr>
  <tr>
    <td width="50%">
      <strong>📦 附件 + 钉钉网盘日志自动拉取</strong><br/>
      自动下载禅道内联图片、附件及正文/评论中的钉钉网盘分享链接（自动提取密码、单飞队列防重复扫码、二维码自动推送至飞书），支持多层嵌套压缩包递归解压、<code>logcat</code> 合并与媒体归类。
    </td>
    <td width="50%">
      <strong>🛡️ 只读纵深防御 + 飞书人工审批</strong><br/>
      默认只读护栏（Fail-Closed）+ 精准放行单文件 <code>report.md</code> 写入；源码仓库保持 100% 只读，非白名单操作自动挂起并发送飞书交互卡片审批。
    </td>
  </tr>
  <tr>
    <td width="50%">
      <strong>🌐 统一飞书代理网关</strong><br/>
      单一飞书应用可服务多台/多项目 BugRCA 实例；支持租户隔离、自动退出外部群、邮箱解析管理员、群认领（<code>claim</code>）以及 <code>owner</code> / <code>collaborator</code> 群成员分级授权。
    </td>
    <td width="50%">
      <strong>🧩 Card 2.0 报告与断点续传</strong><br/>
      以 <code>report.md</code> 为唯一真相源，按分隔符自动渲染「顶部摘要 + 原生可折叠详情」；支持引用卡片多轮追问、超时/中断后点击按钮续传，以及启动自动恢复异常会话。
    </td>
  </tr>
</table>

---

## 🏗️ 整体架构

```text
ZenTao REST API / 钉钉网盘
         │
         ▼
  BugRCA Client (本机 / 分析机) ◄── stdio (ACP) ──► Coding Agent (claude / codex / opencode / agy / custom)
    │         ▲
    │ WS RPC  │ 飞书消息 / 卡片交互回调
    ▼         │
  BugRCA Feishu Gateway (统一飞书机器人代理网关，可同时接入多个 BugRCA 实例)
    │         ▲
    ▼         │
  飞书开放平台 (长连接 WebSocket + Card JSON 2.0)
```

### 📦 Monorepo 包结构（npm workspaces）

| Package | 路径 | 职责与边界 |
| :--- | :--- | :--- |
| **`@bugrca/shared`** | `packages/shared` | 零飞书 SDK 依赖的公共层：日志、边界解析校验、格式化、`node:sqlite` 存储与 `PRAGMA user_version` 迁移引擎、飞书事件/卡片模型、`CardBuilder`、Card V2 适配、WS 协议与 `GatewayClient`。 |
| **`@bugrca/gateway`** | `packages/gateway` | 独立网关服务，独占 `@larksuiteoapi/node-sdk`：承载飞书凭据、租户校验、私聊管理与自助控制面、群认领路由表、WS 会话管理与卡片 RPC 代理。 |
| **`@bugrca/client`** | `packages/client` | 单仓库 RCA 客户端，独占 `@agentclientprotocol/sdk` 与 `playwright`：负责禅道同步（含产品范围隔离与钉钉网盘下载）、Git Worktree 隔离、日志解压、`SessionManager` 编排与飞书群交互路由。 |

> 📐 **架构约束**：ESLint 强制禁止 `session/` 反向依赖 `bot/`，并禁止底层模块（`agent/`、`git/`、`archive/`、`workspace/`、`zentao/`）反向依赖 `session/` 或 `bot/`。

---

## 🚀 快速开始

### 环境要求

- **Node.js**：推荐 **Node 24+**（使用内置 `node:sqlite`）
- **Git**：支持 `git worktree`
- **ACP Agent**：至少安装一个 ACP 兼容的编码 Agent（如 `opencode`、`agy`、`claude-agent-acp`、`codex-acp` 或自定义二进制）

### 1. 安装依赖与准备配置

```bash
# 1. 安装依赖
npm install

# 2. 复制配置模板（本地配置文件已在 .gitignore 中忽略）
cp bugrca.gateway.config.example.ts bugrca.gateway.config.ts
cp bugrca.config.example.ts bugrca.config.ts

# 3. 按需复制并自定义提示词模板（也可先直接指向 prompts/*.example.md）
cp prompts/initial.example.md prompts/initial.md
cp prompts/report-template.example.md prompts/report-template.md
```

### 2. 启动服务

```bash
# 开发模式（直接通过 tsx 运行源码，无需提前编译）
npm run gateway   # 启动飞书代理网关
npm start         # 启动 BugRCA 客户端
npm run dev       # 客户端监听热重启模式

# 生产构建模式（tsc -b 编译产出至 packages/*/dist，原生 node 运行）
npm run build
npm run gateway:dist
npm run start:dist
```

> 💡 **环境变量覆盖配置路径**：
> - `BUGRCA_CONFIG`：指定客户端配置文件路径（默认 `./bugrca.config.ts`，也可通过 `--config <path>` 指定）。
> - `BUGRCA_GATEWAY_CONFIG`：指定网关配置文件路径（默认 `./bugrca.gateway.config.ts`）。

---

## ⚙️ 客户端配置（`bugrca.config.ts`）

完整模板见 [`bugrca.config.example.ts`](./bugrca.config.example.ts)，使用 `defineConfig({ ... })` 获得完整 TypeScript 类型提示与启动校验。

<details open>
<summary><strong>1. <code>zentao</code>（禅道连接与产品范围隔离）</strong></summary>

| 字段 | 必填 | 类型 | 说明 |
| :--- | :---: | :--- | :--- |
| `baseUrl` | ✅ | `string` | 禅道站点地址（如 `https://zd.example.com`） |
| `account` / `password` | ✅ | `string` | 禅道登录凭据 |
| `productIds` | ✅ | `number[]` | **非空正整数数组**，限定本实例管理的禅道产品 ID（自动去重）。后台轮询与手工 `analysis`/`force` 均受此范围隔离保护，越界 Bug 会被直接拦截。 |
| `productConcurrency` | — | `number` | 并发拉取各产品 Bug 列表的并发数（正整数）。 |

</details>

<details>
<summary><strong>2. <code>feishu</code>（飞书代理网关连接与交互审批）</strong></summary>

| 字段 | 必填 | 类型 | 说明 |
| :--- | :---: | :--- | :--- |
| `gatewayUrl` | ✅ | `string` | BugRCA 飞书网关 WebSocket 地址（`ws://...` 或 `wss://...`） |
| `email` / `password` | ✅ | `string` | 网关账号凭据（由网关管理员通过 `/user add` 创建） |
| `defaultChatId` | ✅ | `string` | 主动推送通知（轮询结果、审批卡片、钉钉登录二维码卡片等）的默认飞书群 `chat_id`（`oc_xxx`） |
| `allowedChatIds` | — | `string[]` | 允许本客户端响应的群 `chat_id` 列表（默认仅 `[defaultChatId]`） |
| `maxCardMarkdownLength` | — | `number` | 飞书卡片 Markdown 长度预算 |
| `permissionApproval.enabled` | — | `boolean` | 是否启用飞书交互卡片审批非白名单工具请求（默认 `true`） |
| `permissionApproval.timeoutMs` | 条件必填 | `number` | 审批卡片超时时间（ms）。只要 `enabled !== false` 就**必须显式配置**，且必须**严格小于 `session.promptTimeoutMs`** |
| `allowedUserIds` / `allowedOpenIds` | — | `string[]` | 可选的客户端侧额外用户白名单 |
| `reconnectDelayMs` / `maxReconnectDelayMs` / `heartbeatIntervalMs` / `heartbeatTimeoutMs` | — | `number` | WebSocket 重连与心跳参数 |

</details>

<details>
<summary><strong>3. <code>session</code>（Git Worktree、BugLog 与工作区）</strong></summary>

| 字段 | 必填 | 类型 | 说明 |
| :--- | :---: | :--- | :--- |
| `repoPath` | ✅ | `string` | 主 Git 仓库路径（支持相对配置文件目录解析） |
| `worktreeRootDir` | ✅ | `string` | 存放各 Bug 独立 Worktree 的根目录（每个 Bug 生成 `bug-<id>`） |
| `workspaceFilePath` | ✅ | `string` | VS Code `.code-workspace` 文件路径，自动同步增删对应 Bug 目录项 |
| `startPoint` | — | `string` | 创建 Bug 分支的起点引用（如 `origin/main`）；若是远程跟踪分支会在建 worktree 前自动 `git fetch` |
| `promptTimeoutMs` | ✅ | `number` | 单轮 Agent Prompt 超时时间（ms，**必须显式配置**为正数） |
| `mcpServers` | — | `McpServer[]` | 透传给 ACP `session/new` 与 `session/load` 的 MCP Server 列表 |

> 📁 **关于 `BugLog` 目录**：每个 Bug worktree 内的 `BugLog/` 软链指向 `<repoPath>/BugLog/`；每次分析创建时间戳目录 `BugLog/<bugId>/<YYYYMMDD-HHmmss>/`，包含 `bug.json`、`bug.md`、`media/`、`log/`（含递归解压目录与合并后的 `logcat`）以及 `report.md`。会话关闭后归档至 `<repoPath>/BugLog/archive/<bugId>/`，重开时自动恢复历史目录。

</details>

<details>
<summary><strong>4. <code>agent</code>（通用 ACP 适配器配置与多厂商示例）</strong></summary>

| `provider` | 默认 `command` | 默认 `args` | 说明 |
| :--- | :--- | :--- | :--- |
| `'opencode'` | `opencode` | `['acp']` | OpenCode 原生 ACP |
| `'agy'` | `agy` | `['acp']` | Antigravity CLI ACP |
| `'claude'` | `claude-agent-acp` | `[]` | `@agentclientprotocol/claude-agent-acp` |
| `'codex'` | `codex-acp` | `[]` | `@agentclientprotocol/codex-acp` |
| 任意自定义名称 | **必填** | `[]`（可覆盖） | 自定义 ACP 适配器，必须显式提供 `agent.command` |

| 字段 | 必填 | 类型 | 说明 |
| :--- | :---: | :--- | :--- |
| `provider` | ✅ | `string` | 内置预设名或任意非空自定义名称 |
| `command` | 自定义必填 | `string` | 启动命令；内置预设可省略，填写后覆盖默认值 |
| `args` | — | `string[]` | 启动参数数组；填写后覆盖默认值 |
| `timeoutMs` | ✅ | `number` | ACP 协议请求超时时间（ms，**必须显式配置**为正数） |
| `env` | — | `Record<string, string \| undefined>` | 子进程环境变量覆盖（设为 `undefined` 可移除继承变量）；BugRCA **不会隐式注入**任何特定厂商环境变量 |
| `prompts` | 推荐 | `AgentPromptsConfig` | 用户自定义提示词与报告模板配置 |
| `onPermissionRequest` | 推荐 | `PermissionRequestHandler` | 权限策略处理器（推荐使用 `createReadOnlyExecutePermissionHandler()`） |

```ts
// 示例 1：Claude Code（npx 免全局安装）
agent: {
    provider: 'claude',
    command: 'npx',
    args: ['-y', '@agentclientprotocol/claude-agent-acp'],
    timeoutMs: 600_000,
    prompts: {
        initial: './prompts/initial.md',
        reportTemplate: './prompts/report-template.md',
    },
    onPermissionRequest: createReadOnlyExecutePermissionHandler(),
}

// 示例 2：OpenCode（显式通过 env 配置模型与权限）
agent: {
    provider: 'opencode',
    timeoutMs: 300_000,
    env: {
        OPENCODE_CONFIG_CONTENT: JSON.stringify({ model: 'provider/model-name' }),
    },
    onPermissionRequest: createReadOnlyExecutePermissionHandler(),
}

// 示例 3：任意自定义 ACP 适配器
agent: {
    provider: 'my-acp-agent',
    command: '/usr/local/bin/my-acp-server',
    args: ['--stdio'],
    timeoutMs: 300_000,
    onPermissionRequest: createReadOnlyExecutePermissionHandler(),
}
```

</details>

<details>
<summary><strong>5. <code>storage</code> 与 <code>poller</code></strong></summary>

- `storage.dbPath`：SQLite 会话数据库路径（默认 `<configDir>/data/bugrca.sqlite`，支持 `':memory:'`；内置 `PRAGMA user_version` 版本化自动迁移）。
- `poller.enabled`：是否开启后台轮询禅道「指派给我（`assigntome`）」的 Bug（默认 `false`）。
- `poller.intervalMs`：轮询间隔毫秒数（默认 `60_000`）。
- `poller.concurrency`：每轮轮询最大并发分析 Bug 数（默认 `1`，正整数）。

</details>

---

## 📝 提示词与报告模板

BugRCA 不在代码中硬编码业务分析提示词或报告结构，所有模板通过 `agent.prompts` 外置配置，启动时自动校验文件存在且非空。

| 配置项 | 必填 | 示例模板 | 用途 |
| :--- | :---: | :--- | :--- |
| `initial` | 启用时必填 | [`prompts/initial.example.md`](./prompts/initial.example.md) | 首次打开或重开 Bug 时的初始分析提示词 |
| `reportTemplate` | 启用时必填 | [`prompts/report-template.example.md`](./prompts/report-template.example.md) | 注入到 `{{reportTemplate}}` 的报告结构模板 |
| `followup` | — | [`prompts/followup.example.md`](./prompts/followup.example.md) | Agent 不支持 ACP `loadSession` 时的多轮追问兜底模板 |
| `resumeAnalysis` | — | [`prompts/resume-analysis.example.md`](./prompts/resume-analysis.example.md) | 首轮分析超时/中断后点击「继续分析」的续传模板 |
| `resumeFollowup` | — | [`prompts/resume-followup.example.md`](./prompts/resume-followup.example.md) | 追问回答中断后点击「继续回答」的续传模板 |
| `detailSeparator` | — | 默认 `<!-- detail -->` | 飞书卡片「可见摘要」与「可折叠详情面板」的分隔符 |

<details>
<summary><strong>📋 点击展开：全部可用 <code>{{变量}}</code> 速查表（单遍安全替换）</strong></summary>

| 变量名 | `initial` | `followup` | `resume*` | 说明 |
| :--- | :---: | :---: | :---: | :--- |
| `{{bugId}}` / `{{bugTitle}}` | ✅ | ✅ | ✅ | 禅道 Bug ID / 标题 |
| `{{bugStatus}}` | ✅ | — | — | 禅道当前状态（如 `active`） |
| `{{worktreePath}}` | ✅ | — | — | 本次分析的 Git Worktree 绝对路径 |
| `{{bugLogDir}}` | ✅ | ✅ | ✅ | 本次分析的 `BugLog/<bugId>/<timestamp>` 目录绝对路径 |
| `{{bugMdPath}}` / `{{bugJsonPath}}` | ✅ | — | — | `bug.md` / `bug.json` 绝对路径 |
| `{{reportMdPath}}` | ✅ | ✅ | ✅ | `report.md` 报告输出绝对路径 |
| `{{attachmentsList}}` | ✅ | — | — | 已下载附件与钉钉网盘文件路径列表 |
| `{{logcatDirs}}` | ✅ | — | — | 解压合并后的 `logcat` 目录及时间跨度列表 |
| `{{priorContext}}` | ✅ | — | — | 重开 Bug 时的历史目录、上轮 `report.md` 与新增禅道 Action 增量 |
| `{{reportTemplate}}` | ✅ | — | ✅ | `agent.prompts.reportTemplate` 文件完整内容 |
| `{{detailSeparator}}` | ✅ | ✅ | ✅ | 配置的 `detailSeparator`（默认 `<!-- detail -->`） |
| `{{previousSummary}}` / `{{userPrompt}}` | — | ✅ | — | SQLite 保存的上次报告 / 本次飞书追问内容 |

</details>

### 📄 `report.md` 落盘与飞书卡片路由策略

1. **精准单文件放行**：当 `<bugLogDir>/report.md` 尚不存在（或处于 `resume_analysis` 续传）时，权限层仅自动放行写入该单一目标路径；其余任何文件写入均保持只读/人工审批护栏。
2. **每轮精确发送 1 张卡片**：
   - **`created`（首次落盘）**：同步写入 SQLite `summary`，按 `detailSeparator` 拆分为「顶部摘要 + 原生折叠详情面板」推送。
   - **`unchanged`（未写入报告）**：不生成假报告、不覆盖 `summary`，仅推送 Agent 本轮最终对话回复。
   - **`updated`（后续讨论中更新）**：后台静默更新 SQLite `summary`，飞书仅发送简短对话回复，避免长报告重复刷屏。

---

## 🌐 飞书代理网关

完整配置模板见 [`bugrca.gateway.config.example.ts`](./bugrca.gateway.config.example.ts)，使用 `defineGatewayConfig({ ... })`：

- **`server`**：`host`、`port`、`path`（默认 `/ws`）、`publicUrl`（写入员工引导私聊卡片的公网 WS 地址）、`authTimeoutMs`、`heartbeatTimeoutMs`、`cardActionTimeoutMs`、`claimTtlMs`。
- **`feishu`**：`appId`、`appSecret`、`domain`（`'feishu'` | `'lark'`）、`adminEmails`（启动自动通过通讯录解析为管理员）、`adminOpenIds` / `adminUserIds`、`allowedEmailDomains`、`allowedTenantKey`。
- **`storage.dbPath`**：网关 SQLite 路径（默认 `./data/gateway.sqlite`）。
- **`seedUsers`**：可选的初始引导账号列表（明文密码不会落盘，全部采用加盐 `scrypt` 哈希存储）。

> 🔒 **访问边界**：网关仅允许本租户内部成员与内部群接入；被拉入外部群时自动退群；私聊仅开放管理员命令（`/user`、`/gateway`）和已开通账号的自助改密（`/password`），不支持外部自助注册。

---

## 💬 飞书群交互命令

群聊内所有指令均采用**无斜杠 `@bot` 语法**，并按群角色（`owner` 项目管理员 / `collaborator` 协作者）做权限隔离：

| 指令 | 权限 | 说明 |
| :--- | :---: | :--- |
| `@bot help` | 全部 | 查看当前角色可用的命令帮助卡片 |
| `@bot status` / `@bot list [active\|failed\|closed\|all]` | 全部 | 合并查看禅道指派与本地会话列表（支持按状态筛选） |
| `@bot <bugId> status` | 全部 | 只读查询禅道实时状态与本地 Worktree / `report.md` 状态（不调用 Agent） |
| `@bot <bugId> <你的追问>` | 全部 | 在已有 Bug 会话上下文中继续追问 |
| **引用回复**某张 Bug 卡片 | 全部 / 管理员 | 直接发送追问内容；管理员还可直接回复 `analysis` / `force` / `close` |
| `@bot <bugId> analysis` | 管理员 | 检查产品归属与禅道状态后启动根因分析 |
| `@bot <bugId> force` | 管理员 | 强制分析或锁定会话（不随轮询自动关闭，仍受 `productIds` 保护） |
| `@bot <bugId> close` | 管理员 | 中断当前分析并关闭会话，归档 `BugLog` |
| `@bot claim <口令>` | 管理员 | 将当前飞书群绑定到本地 BugRCA 实例 |
| `@bot member <add @同事\|remove @同事\|list>` | 管理员 | 管理本群协作者授权 |
| `@bot id` | 全部 | 查看当前群聊 `chat_id` |

---

## 🛠️ 开发、构建与测试

```bash
# TypeScript 严格类型检查（全部 workspaces + tests）
npm run typecheck

# ESLint 代码规范与架构边界检查
npm run lint

# 编译全部 workspaces 至 packages/*/dist（含 ESM 相对路径修复）
npm run build

# 清理编译产物
npm run clean

# 运行全量单元测试（需 Node 24+）
npm test
```

---

<div align="center">
  <sub>Built with TypeScript, Node.js 24, ACP & Feishu Card JSON 2.0</sub>
</div>
