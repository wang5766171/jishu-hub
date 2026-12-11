# Skill 与 MCP 插件机制（声明 · 分发 · 使用）

> hub 的能力插件分 skill 与 MCP 两类，权威源在 `~/.jishu-hub/`。
> 对应实现：`src-tauri/src/agent/skill_deploy.rs`、`mcp_inject.rs`、`mcp_server.rs`、
> `skillhub.rs`、`plugin.rs`、`manifest/`、`commands/native_mcp.rs`、`cli/commands/mcp.rs`。

## 〇、一句话总览

hub 的能力插件有"中央仓库 + 分发渠道"两层：

- **skill 走"复制"**——仓库在 `~/.jishu-hub/`，hub 把 SKILL.md **复制到各家 agent 自己的技能目录**，各家原生发现；
- **MCP 走"总机"**——各家 agent 的 MCP 配置里**只注入一条 `jishu-hub` 聚合服务条目**，所有 MCP 插件工具经这门总机懒连接 + 转接。

```
                    ┌─ skill：复制文件 ──→ ~/.claude/skills、~/.codex/skills、
~/.jishu-hub/（仓库）│                     ~/.config/opencode/skills、~/.jishu-agent/agent/skills
                    │
                    └─ MCP ：一条总机 ──→ 四家 MCP 配置各写一条 jishu-hub
                                          （jishu-cli mcp serve 聚合转发）
```

---

## 一、Skill 插件机制

### 1.1 存放（权威源，两种形态）

```
~/.jishu-hub/
├── agents/<id>.toml              ← 内联形式：SKILL 内容写在 toml 的 [skill] 段
│                                    （description + body 两个字段；[[skill]] 数组
│                                     支持一插件多 skill）
└── plugins/<id>/                 ← 目录形式（文件即权威）
    ├── plugin.toml               ← 只登记插件身份（id/名称），不含技能内容
    └── skills/<技能名>/
        ├── SKILL.md              ← 原文照抄，自带 frontmatter
        └── references/ 等附件     ← 整目录同步分发
```

- **内联形式**：适合一段说明 + 正文就够的简单技能；SKILL.md 由 hub 渲染生成（`render_skill_md`：frontmatter name=插件 id + description + body）
- **目录形式**：适合带附件的技能；SKILL.md 与附属文件本身就是权威，**改文件 = 改技能**，不动 manifest（新增/更新技能 = 增改 `skills/<name>/` 下文件，rebuild 自动同步）

### 1.2 创建与导入（三条入口，殊途同归为 hub 插件）

| 入口 | 落点 |
|------|------|
| 插件中心「新建插件」（技能模板表单） | 内联 [skill] 或目录形式（`plugin_create_skill_folder`） |
| 命令行 `jishu-cli plugins add <toml>` | 与 GUI 同一落盘通道（`install_manifest_file`） |
| **技能市场（SkillHub）导入** | 下载 zip → 校验（拒路径穿越 + 必含 SKILL.md）→ 注册为**目录形式插件** `plugins/<slug>/`，SKILL.md 原文保留（市场导入不直写 agent 目录） |

### 1.3 分发（hub → 四家门店）

触发时机：hub 启动、插件安装/启停/卸载、技能文件变更 → `sync_skill_deployments` 把**启用的**插件技能复制到：

```
~/.claude/skills/<技能名>/SKILL.md              (claude-code)
~/.codex/skills/<技能名>/SKILL.md               (codex)
~/.config/opencode/skills/<技能名>/SKILL.md     (opencode)
~/.jishu-agent/agent/skills/<技能名>/SKILL.md   (jishu agent / pi)
```

规则与细节：

- 分发目录名：技能名 == 插件 id 时直用 id；否则 `<插件id>__<技能名>`（`skill_dir_name`）
- 台账 `~/.jishu-hub/skill-deploy.json` 记归属（`<agent>:<技能目录名>` 粒度），回收按台账走
- **禁用/卸载 → 从四家回收**（删分发副本）
- **双向同步，新者胜（目录形式源）**：直接在 agent 目录改目录形式插件的 SKILL.md，下次同步会把较新的改动带回权威源并传播，目标独有的文件被收编；内联形式（toml 渲染）以 hub 为权威单向覆盖
- 自建智能体（kind = "agent"）可声明 `[skills] dir = ...` 自带 skill 根目录，同样纳入分发（`manifest_skill_targets`）
- **skill-resolver 系统插件 = skill 分发总开关**：禁用即回收全部分发副本
- 内置技能（随 hub 内置的技能声明）走同一分发通道，并支持与 SKILL.md 同目录的伴生文件

### 1.4 使用（两条路）

1. **agent 原生发现**：SKILL.md 摆在各家自己的 skills 目录，agent 开新会话时自行扫描；frontmatter 里的 `description` 是 agent 判断"何时用"的唯一依据
2. **hub 会话勾选注入**：会话里勾选 skill 类插件 → hub 在提示里注入技能说明块引导使用；不勾选不注入（但文件还在，原生 agent 依然能自己发现）

---

## 二、MCP 服务机制

### 2.1 先分清三样东西

| 东西 | 是什么 | 存放 |
|------|--------|------|
| **插件的 [mcp] 声明** | 声明一个外部 MCP server 怎么连 | `~/.jishu-hub/agents/<id>.toml` 或 `plugins/<id>/plugin.toml` 的 `[mcp]` 段 |
| **聚合服务 jishu-hub** | hub 自己起的 MCP server，把所有插件工具汇成一门面 | 四家 agent 的 MCP 配置里各注入一条同名条目 |
| **原生 MCP 条目** | 用户经 `jishu mcp add` 或手写加的服务（不属于插件体系） | `~/.jishu-agent/agent/mcp.json` |

`[mcp]` 段声明内容：传输类型（`type`：stdio 缺省 / http = Streamable HTTP / sse）+ 启动命令（command/args/env）或远程地址（url/headers）；可选 `vision_tools` 提示性声明（识图路由短名补全字典，不影响装载/转发）。

### 2.2 创建与原生条目管理

- **创建**：插件中心「新建插件」MCP 表单 / `jishu-cli plugins add`——与 skill 同构
- **导入/管理原生条目**：管理页「MCP 服务」管理面（`native_mcp_upsert/list/toggle/remove`）只管 pi 自己 mcp.json 里的**非 jishu-hub 用户条目**（键级增删改/启停）；状态探活经 `jishu mcp list` 子进程解析（spawn + 超时上限，前端按需开启）；`jishu-hub` 为保留名不可占用；项目级 `.jishu-agent/mcp.json` 属 pi trust 语义不介入

### 2.3 分发（四家只装一部总机）

hub **不**把每个 MCP 插件挨个写进四家配置，而是只配一条 `jishu-hub` 条目（指向 `jishu-cli mcp serve`）：

| agent | 注入位置 |
|-------|---------|
| claude-code | `~/.claude.json` 顶层 mcpServers（user-scope 权威文件；备份 + 原子写，并清理误写进 settings.json 的历史死条目） |
| codex | codex 配置 mcpServers（ConfigAdapter Value 面） |
| opencode | opencode 配置（注入走 adapter merge；**回收必须走原始层删除**——merge 只增不删） |
| jishu agent | settings.json mcpServers（camelCase 键）+ 保存链路同步 `~/.jishu-agent/agent/mcp.json` |

- 触发时机：插件安装/启停、`mcp-resolver` 系统插件启停 → `sync_hub_mcp_entries` 注入或回收
- **mcp-resolver 系统插件 = MCP 总开关**：禁用即回收四家条目，所有 MCP 插件一刀切下线
- 旧版按插件逐条注入的同名"直连条目"自动回收（按插件 id 清单匹配），防一个服务两条配法打架

### 2.4 使用（聚合服务内部）

`jishu-cli mcp serve` 起独立 stdio 进程（换行分隔 JSON-RPC 2.0），协议面为 initialize / notifications/initialized / tools/list / tools/call / ping（未知方法回 -32601），暴露两类工具：

1. **hub 内置数据面工具**：`hub_projects_list`、`hub_models_list`、`hub_usage_get`、`hub_memory_get/set/list` 直读（无 Tauri 依赖）
2. **启用的 [mcp] 插件工具**：懒连接外部 MCP server + 转发；工具名 `<插件id>__<工具名>` 命名空间隔离（`namespaced_tool_name`，按首个 `__` 分割还原）

加两个元工具实现热插拔（pi 册子上的工具集是 spawn 时静态抄录的，运行中启停的插件进不了册子）：

- **`hub_mcp_list`**：实时列出当前启用插件的全部工具与参数——每次 tools/list 重读清单，条目常驻不用重配四家
- **`hub_mcp_call`**：代理调用册子上未直接注册的工具

工程保护：

- 外部 server spawn + 握手**并行化**、单后端 4 秒截止（一个 npx 冷下载拖不死全家，tools/list 稳定 <5s）
- 连接失败的后端 **60 秒冷却**不重试，冷却后自愈
- http/sse 单请求 30 秒超时

> 注意：pi 侧可见的工具名是 `mcp__jishu_hub__<插件id>__<工具名>`（pi 原生 MCP client 的 `mcp__<服务名>__<工具名>` 命名，服务名里非字母数字下划线字符替换为 `_`）——hub 规范名 ≠ pi 可见名，点名工具时以此为准（`pi_visible_tool_name`）。

---

## 三、Skill vs MCP 对照表

| | Skill | MCP |
|---|---|---|
| 权威源 | `~/.jishu-hub/`（toml 内联 [skill] / plugins/ 目录形式） | 同左（[mcp] 段） |
| 分发方式 | **复制 SKILL.md（+附件）到四家技能目录** | **四家 MCP 配置只写一条 jishu-hub 总入口** |
| agent 怎么用 | 扫自己目录原生发现（description 决定何时用） | 连聚合服务，工具经总机懒连接转发 |
| 启停生效 | 下架（删分发副本，新会话失效） | 总机重读清单，**即时生效** |
| 双向同步 | 目录形式源是（agent 目录改动带回权威源，新者胜）；内联形式否 | 否（配置单向由 hub 管理） |
| 总开关 | 按插件启停 + **skill-resolver** 系统插件 | 按插件启停 + **mcp-resolver** 系统插件 |
| 附属能力 | hub 会话勾选注入提示块 | hub_mcp_list / hub_mcp_call 元工具 |

## 四、维护要点（改代码前先看）

- 改 skill 分发规则 → `skill_deploy.rs`（`skill_targets` / `load_skill_decls` / `sync_skill_deployments` / `dir_source_skills`），注意 deploy registry 与目录形式源的"新者胜"双向语义
- 改 MCP 注入目标 → `mcp_inject.rs`（`sync_hub_mcp_entries` 总入口；四家各一个 Value/adapter 面，opencode 删除必须走原始层）
- 改聚合协议/工具面 → `mcp_server.rs`（协议面 initialize/tools/list/tools/call/ping；未知方法 -32601）
- 改市场技能安装 → `skillhub.rs::skillhub_install`（目录形式插件链）+ 命令层 `rebuild_registry`
- 新增 useConfirmDialog 消费方 → **必须渲染自己的 `{dialogNode}`**（hook 实例独立 state，漏渲染 = confirm/alert 永久挂起）

## 锚点

| 主题 | 文件 | 符号 | 说明 |
|---|---|---|---|
| skill 分发目标与同步 | `src-tauri/src/agent/skill_deploy.rs` | `skill_targets`、`sync_skill_deployments`、`skill_dir_name`、`render_skill_md` | 四家目标、目录命名与双向同步 |
| skill 声明展开 | `src-tauri/src/agent/skill_deploy.rs` | `load_skill_decls`、`dir_source_skills`、`builtin_skill_decls`、`manifest_skill_targets_from` | toml 内联/目录源/内置/manifest 四种声明 |
| skill 市场安装 | `src-tauri/src/agent/skillhub.rs` | `skillhub_install`、`skillhub_uninstall` | zip 校验 → 目录形式插件 |
| manifest schema | `src-tauri/src/agent/manifest/schema.rs` | `McpSection`、`SkillSection`、`SkillEntry`、`SkillsDirSection` | [mcp]/[skill]/[[skill]]/[skills] 段 |
| resolver 开关 | `src-tauri/src/agent/plugin.rs` | `is_mcp_resolver_enabled`、`is_skill_resolver_enabled`、`install_manifest_file` | 两类分发总开关与统一安装通道 |
| MCP 注入 | `src-tauri/src/agent/mcp_inject.rs` | `sync_hub_mcp_entries`、`force_inject_all`、`remove_all_entries`、`upsert_entry_json` | 四家注入/回收与直连条目清理 |
| 聚合服务 | `src-tauri/src/agent/mcp_server.rs` | `namespaced_tool_name`、`split_namespaced`、`pi_visible_tool_name`、`builtin_tool_defs` | 命名空间、pi 可见名与内置工具 |
| CLI 入口 | `src-tauri/src/cli/commands/mcp.rs` | `serve` | `jishu-cli mcp serve` 子命令 |
| 原生条目管理 | `src-tauri/src/commands/native_mcp.rs` | `native_mcp_list`、`native_mcp_upsert`、`native_mcp_toggle`、`native_mcp_remove` | 非 jishu-hub 条目的 GUI 管理面 |
| 传输类型 | `src-tauri/src/agent/manifest/schema.rs` | `McpTransportKind` | stdio/http/sse 缺省 stdio |
