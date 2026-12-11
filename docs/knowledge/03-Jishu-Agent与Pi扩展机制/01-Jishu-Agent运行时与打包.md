# Jishu Agent 运行时与打包

> 内置 Jishu Agent 的两个命令行程序、引擎运行时的解析顺序、数据目录结构与安装发布链路。

## 两个命令行程序：`jishu-cli` vs `jishu`

| 命令名 | 语言 | 安装方式 | 版本号来源 | 职责 |
|--------|------|---------|-----------|------|
| `jishu-cli` | Rust | 随 Jishu Hub 安装包捆绑，NSIS 安装脚本把安装目录写进用户 PATH | `CARGO_PKG_VERSION`（与 Hub 一致） | **Hub 的命令行面**：智能体列表、doctor 诊断、MCP 聚合服务（`mcp serve`）、插件/技能/装备管理、ACP 会话入口等子命令 |
| `jishu` | Node.js | 随安装包分发，由主程序首次启动时安装到 `~/.jishu-agent` 并登记 shim | pi fork `package.json` 的 `version` | **Pi Agent 运行时**：实际执行 AI 对话、工具调用、MCP 与扩展加载；同时是用户进 TUI 的入口 |

两个命令的 `bin` 都曾占用 `jishu` 这一个名字，曾导致安装状态误判与运行时调错程序，故 Rust CLI 定名 `jishu-cli`，`jishu` 保留给 Node.js 引擎（fork `package.json` 的 `bin` 字段指向 `dist/bundle/cli.js`）。

## 运行时解析优先级

`agent/jishu_self/pi_runtime.rs` 的 `resolve_pi_runtime()` 按序查找 Node.js 引擎的 CLI 入口：

```text
1. JISHU_PI_BIN 环境变量                                   → 指向可执行文件的开发/调试覆盖
2. ~/.jishu-agent/packages/coding-agent/dist/bundle/cli.js → 用户目录里安装的版本
                                                             （旧布局 dist/cli.js 回退兼容）
3. 安装目录/third_party/pi-bundle/packages/coding-agent/dist/bundle/cli.js
                                                           → 随包内置的版本（旧布局回退）
```

负责真正跑 Node 程序的可执行文件由 `pick_engine_program` 另行解析：内嵌引擎（`~/.jishu-agent/bin/` 或 pi-bundle 的 `bin/` 下，新名字 `jishu-engine` 优先、改名前的 `node` 兜底）→ PATH 上的 `node` → 裸 `node`（交给系统按 PATH 找，找不到即本机无 Node）。探活、预热池与引擎共用这一条解析。

## 数据目录（两层结构）

fork 在 `third_party/pi/packages/coding-agent/package.json` 里用 `piConfig.configDir = ".jishu-agent"` 把配置目录从上游 `.pi` 改名；pi 侧另支持 `PI_CODING_AGENT_DIR` 环境变量 / `--agent-dir` 参数把目录整个搬走（Hub spawn 时不用它们，靠 fork 的 `package.json` 固定）。单点来源在 `agent/jishu_self/paths.rs`：

| 目录 | 内容 |
|---|---|
| `~/.jishu-agent/` | agent 本体（`packages/coding-agent/dist/bundle/cli.js`、`bin/` 下的内嵌引擎、npm 装载） |
| `~/.jishu-agent/agent/` | Pi 原生 `getAgentDir()`：`settings.json`、`models.json`、`mcp.json`、`extensions/`、`skills/`、`sessions/`、`npm/node_modules/`、`backups/` |

派生规则：会话按项目目录编码存放（`pi_session.rs` 的 `pi_encode_cwd`）；项目级配置是 `<项目>/.jishu-agent/settings.json`（fork configDir，深合并覆盖全局）。

## 身份呈现

- spawn 时以 `--append-system-prompt` 注入身份提示（`agent/jishu_self/mod.rs` 的 `JISHU_AGENT_IDENTITY_PROMPT`），对用户呈现为 jishu agent。
- 前端所有用户感知文案不暴露内部引擎代号（Pi、jishu-self），统一走 i18n 泛化名词，规则见 `DEVELOP_READ.MD` 的「§5.2 差异表达的唯一通道」。
- 会话走 Pi session 机制，Hub 维护 GUI session 与 native session 的映射（见 `DEVELOP_READ.MD` 的「§15 内置 Jishu Agent」）。

## 安装链路

安装器只带一个 `third_party/pi-runtime.zip`；主程序**首次启动**时由启动钩子把它解压安装到 `~/.jishu-agent`（备份 + 覆盖 + 回滚），并幂等登记 `jishu` 命令 shim 到 npm 全局 bin。启动钩子、环境检测页手动安装、`--install-agent` CLI 三方共用同一安装内核（`commands/agent_install.rs` 的 `install_pi_bundle_from`）。升级与卸载都不直接增删 `~/.jishu-agent`：正在运行的引擎可执行文件改名挪开，等进程退出后再清扫（规则在 `agent/jishu_self/engine_bin.rs`）。

## 打包与发布链路

| 产物 | 机制 | 脚本 |
|---|---|---|
| 随包运行时 `third_party/pi-runtime.zip` | 把 pi 源码树（含预构建的 `dist/bundle/cli.js`）拷进 `third_party/pi-bundle/`，`npm install` 后 `npm prune --omit=dev` 烘焙依赖，嵌入当前构建用的 Node 二进制到 `bin/`，解引用全部 symlink，最后压成 store 级（纯容器）zip，并做解压冒烟验证 | `scripts/pack-pi.mjs` + `scripts/verify-pi-runtime-zip.mjs` |
| npm 别名包 `@jishu-hub/jishu-agent` | fork 仓库 `third_party/pi/packages/coding-agent` 的上游 npm 名是 `@earendil-works/pi-coding-agent`；发布时把内部包重写成 npm 别名（`@jishu-hub/jishu-agent` 及 ai/core/tui 等子包），并重写 shrinkwrap 的 tarball URL | `scripts/publish-pi.mjs` |

fork 管理规则与改动记录：`PI_CHANGE.MD`（改 pi 前必读）。打包细节见 `PACKAGING.md`。

## 锚点

| 主题 | 文件 | 符号 | 说明 |
|---|---|---|---|
| 引擎运行时解析 | `src-tauri/src/agent/jishu_self/pi_runtime.rs` | `resolve_pi_runtime`、`resolve_pi_runtime_with`、`pick_engine_program`、`coding_agent_entry` | CLI 入口三级查找与引擎可执行文件解析 |
| 内嵌引擎文件名与自愈 | `src-tauri/src/agent/jishu_self/engine_bin.rs` | `ENGINE_FILE_NAME`、`LEGACY_ENGINE_FILE_NAME`、`find_embedded`、`remap_runtime_entry` | `jishu-engine` 优先、旧名兜底，老安装首次启动改名自愈 |
| 数据目录单点来源 | `src-tauri/src/agent/jishu_self/paths.rs` | `agent_root_for_home`、`agent_dir_for_home`、`mcp_json_path` | `~/.jishu-agent` 两层结构的唯一出口 |
| 会话目录与编码 | `src-tauri/src/agent/jishu_self/pi_session.rs` | `pi_sessions_root`、`pi_encode_cwd`、`list_pi_sessions` | GUI/native 会话映射的文件侧 |
| 身份提示 | `src-tauri/src/agent/jishu_self/mod.rs` | `JISHU_AGENT_IDENTITY_PROMPT`、`build_acp_command` | `--append-system-prompt` 注入与 spawn 参数 |
| 运行时安装内核 | `src-tauri/src/commands/agent_install.rs` | `install_pi_bundle_from`、`install_pi_bundle_to` | zip 解压安装、备份回滚、shim 登记 |
| 打包随包 zip | `scripts/pack-pi.mjs` | `packRuntimeZip`、`dereferenceLinks`、`collectLinkEntries` | pi-bundle 烘焙、内嵌 node、pi-runtime.zip |
| npm 别名发布 | `scripts/publish-pi.mjs` | `nameMapping`、`SCOPE_NEW` | `@earendil-works` → `@jishu-hub` 别名与 shrinkwrap 重写 |
| fork 身份与 configDir | `third_party/pi/packages/coding-agent/package.json` | — | `piConfig.configDir = ".jishu-agent"`、`bin.jishu` |
| pi 侧目录解析 | `third_party/pi/packages/coding-agent/src/config.ts` | `getAgentDir`、`CONFIG_DIR_NAME`、`PI_CODING_AGENT_DIR` | `~/{configDir}/agent` 的推导 |
