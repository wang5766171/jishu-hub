# MCP 扩展层

> 内置 Jishu Agent 的 MCP（Model Context Protocol）能力由 pi 原生 MCP 客户端提供（`third_party/pi/packages/mcp` + `third_party/pi/packages/coding-agent/src/extensions/mcp/`）。Hub 只负责把 Hub 自己的 MCP 条目写进引擎用户级配置并做安装/健康检查入口，不参与协议层。

## 路径

| 项 | 路径 |
|---|---|
| pi 用户级 MCP 配置 | `~/.jishu-agent/agent/mcp.json` |
| 项目级 MCP 配置（pi trust 语义，hub 不介入） | `<项目>/.jishu-agent/mcp.json` |

历史上 pi 原生 MCP client 落地前，这一层由独立的 `pi-mcp-adapter` 扩展承担（装在 agent 目录的 `npm/node_modules/` 下）；adapter 已退役，`agent/jishu_self/mod.rs` 的 `ensure_native_mcp_entry` 会在安装期/启动后台清理它的残留（settings.json packages 条目 + npm 目录）。

## mcp.json schema

```json
{
  "mcpServers": {
    "jishu-hub": { "command": "jishu-cli", "args": ["mcp", "serve"] },
    "<name>": {
      "url": "https://example.com/mcp",
      "headers": { "Authorization": "Bearer ${MCP_TOKEN}" }
    }
  }
}
```

- stdio 传输写 `command`/`args`/`env`；远程传输写 `url`/`headers`（Streamable HTTP；旧式 SSE 传输不受支持）。
- 字段名是 `headers`（不是 `http_headers`）。
- 值支持 `${ENV_VAR}` 环境变量引用。
- `exposure`/`toolExposure` 控制工具以什么方式暴露给模型（direct / codemode / deferred / hidden）。

## 配置镜像流向

```text
用户在 Hub 保存 jishu agent 配置（settings.json 的 mcpServers）
  → 保存链路内部同步写 ~/.jishu-agent/agent/mcp.json（paths.rs 的 mcp_json_path）
  → pi 原生 MCP client 启动后只读 mcp.json（不直接读 Hub 的 settings.json）
```

安装期/启动后台另有自愈（`agent/jishu_self/mod.rs` 的 `ensure_native_mcp_entry`，幂等）：①确保 mcp.json 里有 `jishu-hub` 条目（`command=jishu-cli, args=["mcp","serve"]`，与其他 agent 的注入条目同构）；②清理退役 adapter 残留。纯文件操作，离线可用。

## 安装与健康检查（角色 trait）

Hub 与 MCP 子系统的交互走 adapter 的**可选角色 trait**（`agent/config_roles.rs`），`ConfigAdapter` 只提供 `as_xxx()` 访问器（默认 None），能力即接口、不支持是结构化的：

| 角色 trait | 方法 | 用途 |
|---|---|---|
| `McpIntegration` | `check_mcp()` / `install_mcp()` / `update_mcp()` / `migrate_mcp_if_needed()`（默认无操作） | 状态检查、安装、更新、老配置迁移 |
| `TransportBridgeDependency` | `check_transport_bridge()` / `install_transport_bridge()` | claude_code 的 `claude-agent-acp` 桥检测/安装 |

`AgentStatus` 暴露 `mcp_installed` / `mcp_version` / `transport_bridge`；`agent/mod.rs` 的 `list_agent_statuses()` 自动对实现了对应角色的 adapter 调检查方法（jishu-self 的检查入口是 `install_mcp_standalone` → `ensure_native_mcp_entry`），GUI 从单一数据源渲染状态徽章。

## 锚点

| 主题 | 文件 | 符号 | 说明 |
|---|---|---|---|
| mcp.json 路径与同步 | `src-tauri/src/agent/jishu_self/paths.rs` | `mcp_json_path` | 用户级 mcp.json 单点来源 |
| settings.json → mcp.json | `src-tauri/src/agent/jishu_self/config.rs` | `sync_mcp_json` | 配置保存链路的镜像写出 |
| 原生接入自愈 | `src-tauri/src/agent/jishu_self/mod.rs` | `ensure_native_mcp_entry`、`install_mcp_standalone`、`mcp_adapter_dir` | jishu-hub 条目确保 + adapter 残留清理 |
| MCP 角色契约 | `src-tauri/src/agent/config_roles.rs` | `McpIntegration`、`TransportBridgeDependency` | check/install/update/migrate 方法族 |
| adapter 访问器 | `src-tauri/src/agent/traits.rs` | `ConfigAdapter`、`as_mcp`、`as_transport_bridge` | 能力即接口的可选转型 |
| 状态聚合 | `src-tauri/src/agent/mod.rs` | `list_agent_statuses`、`AgentStatus` | mcp_installed/mcp_version 单一数据源 |
| hub 侧 schema | `src-tauri/src/config.rs` | `McpServerConfig` | command/args/env/url/headers/toolExposure |
| pi 原生 MCP 配置 schema | `third_party/pi/packages/coding-agent/src/core/mcp-config-schema.ts` | `mcpExposure`、`toolExposureField` | stdio/HTTP 字段、暴露级别与 `${NAME}` 值语法 |
| pi 侧装载与暴露 | `third_party/pi/packages/coding-agent/src/core/mcp-servers.ts` | `getMcpToolExposure` | 工具暴露级别判定 |
