# Transport 运行时

> Transport 是一等公民：每种协议独立 runtime，由 adapter 的 `TransportSurface` 声明选择，**禁止 agent_id 硬编码分支**。分派入口：`src-tauri/src/agent_runtime.rs`（`transport_for_agent` 解析、`start_gui_turn` / `run_turn_blocking` 派发）。

## 五种 Transport 对比

| Transport | 协议 | 格式 | Runtime 代码 | 服务的 agent |
|---|---|---|---|---|
| ACP | Agent Client Protocol | JSON-RPC 2.0 | `src-tauri/src/acp_runtime/`（连接循环 + protocol / normalize / interaction / elicitation 子模块） | opencode、claude-code（经桥） |
| PiRpc | Pi 原生 `--mode rpc` | JSON-line（非 JSON-RPC 2.0） | `src-tauri/src/pi_rpc_runtime.rs` + `src-tauri/src/pi_rpc_runtime/`（normalize / protocol / approval / prompts / hub_invoke / watchdog） | jishu-self（及未来 Pi 系 agent） |
| CodexAppServer | codex app-server | JSON-RPC 2.0 的 thread/turn 方言 | `src-tauri/src/codex_app_server_runtime.rs` | codex |
| CLI | 原生命令行 | stdout/stderr 文本流 | `src-tauri/src/cli_runtime.rs` | claude-code / codex 的降级路径、其他原生 CLI |
| Embedded | 内嵌 LLM | 进程内调用 | `src-tauri/src/llm/`（anthropic / openai / sse / http） | 内嵌模型通道 |

正确模型（三者同构）：

```text
Agent Adapter → AcpCommandSpec → AgentRuntime → <对应> Transport Runtime → 目标进程
```

`AcpCommandSpec` 只描述启动哪个 server（program/args/envs），不含 GUI 业务和任务编排语义（`DEVELOP_READ.MD`「§5.3 Transport 运行时」）。

## ACP Transport（`acp_runtime/`）

通用 ACP JSON-RPC 2.0 client，负责：
- 协议交互：`initialize`、`session/new`、`session/resume`、`session/load`、`session/prompt`、`session/update`、完成/错误事件、usage、取消、session id 解析。
- **能力声明**：`initialize` 声明 `elicitation` form 能力，从而处理：
  - `session/request_permission`（工具审批回填）→ `PendingPermission` 表
  - unstable `elicitation/create`（claude_code 业务提问）→ `PendingElicitation` 表
- 业务应答与审批**分表**，按 JSON-RPC id 回写、互不串扰。
- 注意区分：`src-tauri/src/acp/` 目录是**对外 ACP server**（供 Zed 等编辑器经 `jishu-cli acp` 连入），与内部 ACP client runtime 是两回事。

约束：任何新增 ACP agent 不得复制其他 agent 的 ACP loop；页面/IPC 不得直接写 JSON-RPC 帧；事件必须归一化为 `NormalizedEvent`。

## Pi RPC Transport（`pi_rpc_runtime.rs`）

Pi 引擎不支持 ACP，使用原生 `--mode rpc` 协议（JSON-line）。runtime 负责：
- `get_state` / `prompt` / `abort` 命令；`AgentEvent` 流式事件经 `normalize_pi_agent_event` 归一化。
- 主文件保留连接循环与状态机；归一化、协议翻译、审批路由、发送簿记、看门狗按职责拆在 `pi_rpc_runtime/` 子模块，经根重导出、外部路径不变。

**扩展调 hub 命令的桥（hub_invoke）**：pi 扩展可以同步调用 Hub 后端函数，不经前端。
- 调用方式：扩展现 `ctx.ui.select` 发 `extension_ui_request(method="select")`，标题以 `\x00hub_invoke:` 前缀编码 `{command, params}`；连接循环认出前缀后交 `answer_hub_invoke`，由 `hub_invoke.rs` 的 `handle_hub_invoke` 直接执行后端函数，结果以 `extension_ui_response` 写回——扩展侧拿到的 select 返回值就是执行结果。
- 现有命令与使用者（均为 hub 随包部署的单文件扩展，位于 `src-tauri/resources/extensions/`）：
  | 命令 | 用途 | 使用者 |
  |---|---|---|
  | `composed_plugin_pipeline` | 组合插件的流水线阶段查询 | 组合插件流水线 |
  | `plugin_preview_html` | 校验文件/URL 后向前端广播预览事件（`session.html-preview` 停靠面板接收） | `html-preview.ts` |
  | `plugin_invoke` | 校验 agent-tool 清单后向 webview 广播插件工具调用 | `plugin-invoke.ts` |
  | `step_result` | 执行者上报任务步骤结果，转发给指挥台服务 | `jishu-step-result.ts` |
  | `lead_action` | 主智能体经 `jishu_action` 工具交动作；带完整方案时异步校验落地（`answer_lead_action_with_service`） | `jishu-lead-action.ts` |
- 其余 `extension_ui_request` → `convert_extension_ui_request`（`protocol.rs`）转 `NormalizedEvent::InteractionRequest` 推给前端渲染问答卡；应答经 `AcpCommand::RespondToInput` 写回 `extension_ui_response`。`setStatus` 等 fire-and-forget 方法不映射成事件。

## Codex App Server Transport（`codex_app_server_runtime.rs`）

- `initialize`（声明 `experimentalApi`）、`thread/start`、`thread/resume`、`turn/start`、流式 notification、`turn/completed`、`turn/steer`、`turn/interrupt`、session/turn id 解析。
- **工具审批**三通道：`item/commandExecution/requestApproval`、`item/fileChange/requestApproval`、`item/permissions/requestApproval`，回写 `{decision:"accept"|"decline"}`。
- **业务提问**：EXPERIMENTAL `item/tool/requestUserInput`（最佳努力、不承诺跨版本稳定）；同一通道还承载 MCP/connector 副作用审批，runtime 按 payload 分流（origin `codex_tool_request_user_input` vs `codex_mcp_approval`），回写 `{answers:{[qid]:{answers:[value]}}}`。

## CLI Transport（`cli_runtime.rs`）

两类使用场景：
1. agent 有效 transport 降级到 CLI（如 claude-code 缺桥），或 agent 只有 CLI 交互面。
2. 用户主动打开终端，用该 agent 的正式命令交互/恢复会话。

原则：
- 用户可见命令必须是**正式命令**（`claude --resume`、`codex ...`、`jishu-cli chat start --agent jishu-self --project .`）。
- GUI「跳转控制台」只能调 adapter 的 terminal surface，不允许页面拼接命令。
- 流式读取器（`spawn_stream_reader`）读 stdout/stderr，交 adapter 的 normalizer 归一化。

## Embedded Transport（`llm/`）

进程内 LLM 客户端（anthropic / openai / sse / http），对应 `TransportSurface::Embedded`，用于不依赖外部 agent 进程的内嵌模型通道。

## 铁律

1. 新增 transport 前必须回答：与现有 transport 的关系、是否需要新 `TransportSurface`、事件如何归一化、会话如何恢复、权限如何拦截、GUI 是否零 agent id 分支（`DEVELOP_READ.MD`「§5.3 Transport 运行时」第 6 条）。
2. 所有 transport 的事件统一归一化为 `NormalizedEvent`（见 02/03）。
3. GUI 流式与阻塞路径可以走不同 transport 形态（如 codex：GUI 流式走 app-server，阻塞路径在 `run_turn_blocking` 里走 CLI 分支）。

## 代码锚点

| 主题 | 文件 | 符号 | 说明 |
|---|---|---|---|
| 分派入口 | `src-tauri/src/agent_runtime.rs` | `transport_for_agent`、`start_gui_turn`、`run_turn_blocking`、`build_tokio_command_from_spec` | 按有效 transport 派发回合 |
| ACP client | `src-tauri/src/acp_runtime/` | — | 通用 ACP JSON-RPC 2.0 client |
| ACP 协议面 | `src-tauri/src/acp_runtime/mod.rs` | `EventGate`、`AcpCommand`、`PendingPermission`、`PendingElicitation` | 审批与业务提问分表 |
| Pi RPC 主循环 | `src-tauri/src/pi_rpc_runtime.rs` | `send_pi_command` | JSON-line 协议与连接循环 |
| Pi 事件归一化 | `src-tauri/src/pi_rpc_runtime/normalize.rs` | `normalize_pi_agent_event` | AgentEvent → NormalizedEvent |
| 扩展问答卡协议 | `src-tauri/src/pi_rpc_runtime/protocol.rs` | `convert_extension_ui_request` | extension_ui_request → InteractionRequest |
| hub_invoke 桥 | `src-tauri/src/pi_rpc_runtime/hub_invoke.rs` | `handle_hub_invoke`、`answer_hub_invoke`、`answer_lead_action_with_service`、`HUB_APP_HANDLE` | 扩展同步调用 hub 后端命令 |
| HTML 预览扩展 | `src-tauri/resources/extensions/html-preview.ts` | `htmlPreviewExtension` | `plugin_preview_html` 的使用者 |
| 插件工具调用扩展 | `src-tauri/resources/extensions/plugin-invoke.ts` | `pluginInvokeExtension` | `plugin_invoke` 的使用者 |
| 主智能体交动作扩展 | `src-tauri/resources/extensions/jishu-lead-action.ts` | `LEAD_ACTION_TOOL`、`leadActionExtension` | `lead_action` 的使用者 |
| 执行者上报扩展 | `src-tauri/resources/extensions/jishu-step-result.ts` | `STEP_RESULT_TOOL`、`stepResultExtension` | `step_result` 的使用者 |
| Codex runtime | `src-tauri/src/codex_app_server_runtime.rs` | `spawn_codex_app_server_session`、`codex_connection_loop`、`initialize_codex`、`handle_command` | thread/turn 方言与审批/提问通道 |
| CLI runtime | `src-tauri/src/cli_runtime.rs` | `spawn_stream_reader`、`AgentStreamChunk` | stdout/stderr 流读取与归一化 |
| Embedded runtime | `src-tauri/src/llm/` | — | 进程内 LLM 客户端 |
