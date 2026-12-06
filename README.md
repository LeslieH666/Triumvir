# Triumvir · macOS 多 Agent 协同平台

在一个桌面 App 里统一管理 **Claude / Codex / Antigravity**，让它们通过共享上下文分工协作，并用画布编排工作流。

## 运行

```bash
npm install        # 会自动下载 Electron 二进制
npm run dev        # 开发模式（热更新）
npm run build && npm start   # 生产构建后运行
npm run typecheck
npm run dist       # 打包、临时签名并安装到 /Applications/Triumvir.app
```

`npm run dist`（scripts/install-mac.sh）会先类型检查和构建，再原子替换 /Applications 里的 Triumvir：正在运行的 Triumvir 不会被打断，退出后重新打开即为新版本，因此也可以在 Triumvir 里让 Agent 自己运行它。安装完会删除 `dist/` 并注销它，启动台里不会出现两个 Triumvir。只想打包不安装用 `npm run package`。

前置条件：本机已登录各家 Agent——`~/.claude`（Claude）、`~/.codex/auth.json`（Codex）、Antigravity.app 已安装并运行。

## 发布到 GitHub

Triumvir 默认从 `LeslieH666/Triumvir` 的 GitHub 发布页获取更新。你也可以在设置里填入局域网共享地址，或选择本机的更新文件夹。

在 Mac 上安装 GitHub CLI（`gh`），运行 `gh auth login`，并确认账号有目标仓库的发布权限。要一起打包 Windows 版，请先在 `~/.ssh/config` 中配置 `win` 主机。[GitHub CLI](https://cli.github.com/)

```bash
# 构建并发布 macOS 和 Windows 测试版
npm run release -- --channel beta --platform all --github

# 发布正式版并填写更新说明
npm run release -- --channel stable --platform all --github --notes "修复若干问题并优化体验"

# 预演 macOS 发布，生成文件并列出待上传的附件
npm run release -- --channel beta --platform mac --github --dry-run
```

- `--dry-run` 会读取 GitHub 上的发布记录，生成文件到 `~/TriumvirReleases/github-staging/<tag>/`，并跳过上传。
- macOS 发布会复用历史版本里已有的文件，把新文件合并成更新包。应用按需下载并逐个校验。
- Windows 正式版会同时上传两份通道清单，让测试版用户也能升到更新的正式版。
- 本机或局域网发布时省略 `--github`，文件会写入 `~/TriumvirReleases/{stable,beta}/`。可用 `TRIUMVIR_RELEASE_DIR` 更改存放位置。
- 可用 `TRIUMVIR_GITHUB_REPO` 指定发布仓库，用 `GITHUB_TOKEN` 提高 GitHub 接口的请求额度。

## 架构

```
src/
├─ shared/types.ts          主进程/界面共享类型（AgentEvent、Workflow、RunEvent…）
├─ main/                    Electron 主进程 = 编排引擎
│  ├─ index.ts              窗口、IPC、启动 MCP 服务
│  ├─ agents/               适配器层（统一接口 AgentAdapter）
│  │  ├─ claude.ts          @anthropic-ai/claude-agent-sdk 的 query()
│  │  ├─ codex.ts           @openai/codex-sdk 的 Thread.runStreamed()
│  │  └─ antigravity.ts     ~/.gemini/antigravity/bin/agentapi
│  ├─ context/store.ts      共享上下文“黑板”（JSON 持久化）
│  ├─ mcp/server.ts         本地 MCP 服务 http://127.0.0.1:47821/mcp/<token>（开发版 47831）
│  │                        全局与按 (runId, lead|task|team) HMAC 派生的能力凭证路由
│  │                        工具：context_list / context_read / context_write 与 team 工具
│  └─ workflow/engine.ts    DAG 执行器：并行、人工确认、失败跳过下游、取消
├─ preload/                 window.hub 安全桥接
└─ renderer/                React + React Flow 界面
   └─ components/           AgentPanel / ContextPanel / FlowNode / Inspector / RunLog
```

**协作方式**
- 每个 Agent 运行时都会接入 `hub` MCP 服务（Claude 用 `mcpServers` 选项，Codex 用 `mcp_servers` 配置覆盖），可以读写共享上下文。
- 节点提示词支持 `{{context.<key>}}` 和 `{{nodes.<节点ID>}}`；上游节点产出会自动附在下游提示词末尾。
- 每个节点的最终产出写入共享上下文 `node:<节点标题>`。

**权限默认值**（在适配器里改）：Claude `permissionMode: 'acceptEdits'`；Codex `sandboxMode: 'workspace-write'`、`approvalPolicy: 'never'`。所有 Agent 都在工作流设定的工作目录（默认 `~/AgentHub/workspace`）里工作。

## 当前状态

已验证：类型检查、构建、App 启动、界面渲染、Agent 状态检测、MCP 服务（initialize / tools/list / context_write 往返）。

**尚未验证：**
- 真实跑一次工作流（会消耗各家额度）。
- Antigravity 适配器：`agentapi` 的输出格式还不清楚。目前是从输出里提取会话 UUID，再轮询 `get-conversation-metadata` 判断是否完成。第一次跑完后需要按实际输出修改 `looksFinished()`。
- Antigravity 接入共享上下文：每次由平台分派给 Antigravity 的成员任务，提示词中会自动注入该任务专属的已认证 HTTP MCP 地址（`http://127.0.0.1:47821/mcp/<taskToken>/<runId>/<taskId>`，开发版端口 `47831`）与调用说明。如需在 Antigravity 中手动配置全局共享上下文，请从应用数据目录的 `mcp-token` 文件读取主 token，并配置为 `http://127.0.0.1:47821/mcp/<token>`（不含 token 的旧路径会返回 404/401）。
- 开发版与已安装的 App 相互隔离：`npm run dev` / `npm start` 使用端口 47831 和数据目录 `~/Library/Application Support/agent-hub-dev`，窗口名为 Triumvir Dev；已安装的 Triumvir 使用 47821 和 `agent-hub`。两者可以同时运行。

## 下一步

1. 用一个小需求真实跑一遍示例流程，调好 Antigravity 适配器
2. 每个 Agent 一个 git worktree，避免并行写冲突，并增加“合并”节点
3. 工作流列表/新建/删除；运行历史持久化
4. 节点级配置：模型、权限模式、超时、重试
5. 用量与成本统计（Claude 结果里的 `total_cost_usd`、Codex 的 `usage`）

## 许可证

本项目以 [MIT 许可证](LICENSE) 开源。依赖的第三方库（如 `@anthropic-ai/claude-agent-sdk`、`@openai/codex-sdk`）遵循各自的许可证条款。
