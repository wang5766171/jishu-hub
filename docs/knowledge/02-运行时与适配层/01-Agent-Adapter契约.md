# Agent Adapter 契约

> 代码位置：`src-tauri/src/agent/`。Adapter 是 Hub 的**硬边界**——所有智能体差异都必须经此表达（见 01/02）。

## 七个角色 trait（`agent/traits.rs`）

| Trait | 职责 |
|---|---|
| `AgentManifest` | 基础信息：id、名称、Logo 路径、安装提示、健康检查、available_version |
| `TransportAdapter` | `transport_surface()` 声明 + `build_acp_command()` 生成启动命令 + `resolve_transport()` 探针门控 |
| `ConfigAdapter` | 配置 surface（Structured / Raw / ModelStore / Unsupported）+ 一组 `as_xxx()` 角色访问器（默认 `None`） |
| `SessionAdapter` | 会话列表、会话恢复、消息解析、project path 编码转换、会话记录位置（`SessionRecordLocation`：单文件 JSONL 或 SQLite 库） |
| `TerminalAdapter` | 终端启动/恢复命令（跳转控制台唯一合法来源） |
| `ProjectAdapter` | 项目设置 surface |
| `EventNormalizer` | 流式事件 → `NormalizedEvent` 归一化 |

由 `AgentPlugin` 组合（标记 trait， blanket impl）。同一文件里还有几个独立的辅助 trait：`WorktreeSessionAdapter`（worktree 会话）、`SessionNoticeJudger` / `SessionNoticeSource`（花费/损失提示的判定与来源）。

辅助模块：`capability.rs`（`AgentCapabilities` 位标志）、`config_roles.rs`（配置角色 trait）、`discovery.rs`（二进制探针）、`interaction.rs`（`delivery_hint` 路由）、`command_config.rs`、`tool_view.rs`（工具渲染意图分类）。

## ConfigAdapter 的角色拆分（`agent/config_roles.rs`）

可选能力不再是胖接口上的布尔 + 报错方法，而是一个个角色 trait，`ConfigAdapter` 经访问器判支持：

| 角色 trait | 能力 | 方法 |
|---|---|---|
| `RawConfigStore` | raw 编辑器 | `load_raw_config` / `save_raw_config` / `config_format` |
| `ConfigBackupStore` | 配置备份 | `list_backups` / `restore_backup` / `export_config` / `import_config` |
| `ModelStore` | 模型库配置面 | `load_model_store` / `save_model_store` / `get_active_model` / `set_active_model` / `picker_options` |
| `McpIntegration` | MCP 适配 | `check_mcp` / `install_mcp` / `update_mcp` / `migrate_mcp_if_needed` |
| `TransportBridgeDependency` | transport 桥依赖 | `check_transport_bridge` / `install_transport_bridge` |
| `PermissionModeConfig` | 权限档位读写 | `get_permission_mode` / `set_permission_mode` |

实现方按能力声明 `Some(self)`，调用方先判 `None` 再走角色方法——不支持是结构化的，不再是运行时 Err。

## TransportSurface（`agent/mod.rs`）

```rust
enum TransportSurface {
    AcpPreferred,   // 目标 ACP；可经 resolve_transport() 探针降级
    PiRpc,          // Pi 原生 --mode rpc
    CodexAppServer, // codex app-server 方言
    Cli,            // 原生 CLI
    Embedded,       // 内嵌 LLM（src-tauri/src/llm/）
}
```

**关键规则**：所有 dispatch 必须读 `resolve_transport()`（有效 transport），而非声明性的 `transport_surface()`。默认实现回退到声明值；adapter 可覆写做探针门控（`DEVELOP_READ.MD`「§5.3 Transport 运行时」）。

## 四个内建 adapter 实例

| Adapter | 文件 | TransportSurface | 配置 surface | 特点 |
|---|---|---|---|---|
| `JishuSelfAgent` | `agent/jishu_self/`（多文件子模块） | `PiRpc` | `ModelStore`（`supports_picker`，另声明 `supports_mcp`） | 内置 jishu agent；`PI_CODING_AGENT_DIR=~/.jishu-agent` 隔离自有数据；Pi 原生 MCP client |
| `ClaudeCodeAgent` | `agent/claude_code.rs` | `AcpPreferred`（探针门控） | `Structured` | 探针发现 `claude-agent-acp` 桥才走 ACP，缺失降级 `Cli`（行为与没有桥时一致） |
| `OpencodeAdapter` | `agent/adapters/opencode.rs` | `AcpPreferred` | `Structured` | OpenCode ACP server 直连 |
| `CodexAdapter` | `agent/adapters/codex.rs` | `CodexAppServer` | `Structured` | GUI 流式走 app-server；阻塞路径走 CLI 形态（`run_turn_blocking` 里 CodexAppServer 分派到 CLI 分支） |

注册点：内建工厂清单 `builtin_plugin_specs()` 经插件装配 `assemble()` 产出注册表（`agent/plugin.rs`）——`AgentRegistry::new()` 只调装配管线，不再硬编码 insert。manifest 声明式 adapter（零代码 TOML）与内建走同一条装配（`agent/manifest/`）。

## 探针门控（resolve_transport 的范式案例）

claude_code 的 transport 升级/降级是「声明目标 + 探针裁决」的范式：

```text
声明 transport_surface() = AcpPreferred（目标）
resolve_transport()：探针检测 claude-agent-acp 桥二进制
  ├─ 存在 → AcpPreferred（走 acp_runtime）
  └─ 缺失 → Cli（行为与没有桥时一致）
```

同一探针（`probe_claude_acp_bridge`）被 `check_transport_bridge()` 复用，向环境检测回报桥安装状态（`AgentStatus.transport_bridge`），支持一键安装 `npm i -g @agentclientprotocol/claude-agent-acp`。

## 能力状态的统一回填

`AgentRegistry::list_agent_statuses()`（`agent/mod.rs`）为声明了对应角色能力的 adapter 自动回填 `AgentStatus`（健康、MCP 适配器状态、transport 桥状态等），GUI 从单一数据源渲染徽章——页面不写按 agent 的分支。

## 代码锚点

| 主题 | 文件 | 符号 | 说明 |
|---|---|---|---|
| 角色 trait 与组合 | `src-tauri/src/agent/traits.rs` | `AgentManifest`、`TransportAdapter`、`ConfigAdapter`、`SessionAdapter`、`TerminalAdapter`、`ProjectAdapter`、`EventNormalizer`、`AgentPlugin`、`SessionRecordLocation` | 契约的全部角色与组合点 |
| 配置角色 trait | `src-tauri/src/agent/config_roles.rs` | `RawConfigStore`、`ConfigBackupStore`、`ModelStore`、`McpIntegration`、`TransportBridgeDependency`、`PermissionModeConfig` | 可选能力即接口 |
| surface 与注册表 | `src-tauri/src/agent/mod.rs` | `TransportSurface`、`ConfigSurface`、`AgentRegistry`、`AgentStatus`、`TransportBridgeStatus`、`JISHU_SELF_AGENT_ID` | 声明与状态模型 |
| 二进制探针 | `src-tauri/src/agent/discovery.rs` | `probe_binary_sync`、`version_of_sync`、`expand_env_vars` | 通用的探测原语，不认身份 |
| 默认候选安装位置 | `src-tauri/src/agent/claude_code.rs` | `default_candidates`、`acp_bridge_default_candidates` | 每个二进制的候选路径清单跟着适配器走（codex、opencode 各自在适配器的 `default_candidates` 里） |
| claude_code 探针门控 | `src-tauri/src/agent/claude_code.rs` | `ClaudeCodeAgent`、`probe_claude_acp_bridge`、`check_transport_bridge`、`install_transport_bridge_standalone` | 声明 AcpPreferred、探针降级 Cli |
| 内置 jishu agent | `src-tauri/src/agent/jishu_self/mod.rs` | `JishuSelfAgent` | PiRpc + ModelStore 配置面 |
| opencode | `src-tauri/src/agent/adapters/opencode.rs` | `OpencodeAdapter` | ACP 直连 |
| codex | `src-tauri/src/agent/adapters/codex.rs` | `CodexAdapter` | app-server + CLI 阻塞路径 |
| 装配与注册 | `src-tauri/src/agent/plugin.rs` | `builtin_plugin_specs`、`assemble` | 内建工厂清单进注册表的唯一入口 |
| 能力位 | `src-tauri/src/agent/capability.rs` | `AgentCapabilities` | 能力位全集以此为准 |
| 会话记录文件能力位 | `src-tauri/src/agent/capability.rs` | `SESSION_RECORD_FILE` | 由 `session_record_location` 口子推导（v0.10.2 需求13，评审修复 D26）：会话记录是可定位磁盘文件的通道才声明（内置 Jishu Agent）；记录存库的通道（Open Code，Database 形态）不声明。界面「导出会话文件」「打开会话原始目录」按它随会话元信息（`PluginSessionMeta.hasSessionRecordFile`）显隐，`commands/session_records.rs` 命令内的闸不变 |
| 投递路由 | `src-tauri/src/agent/interaction.rs` | `delivery_hint_for`、`delivery_for` | 按 transport × origin 定投递语义 |
| 临时会话号 | `src-tauri/src/agent/command_config.rs` | `is_transient_session_id` | GUI 临时 id 与 native id 的分界 |
