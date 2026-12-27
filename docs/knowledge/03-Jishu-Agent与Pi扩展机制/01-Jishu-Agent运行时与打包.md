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

fork 在 `third_party/pi/packages/coding-agent/package.json` 里用 `piConfig: { configDir: ".jishu-agent", name: "jishu" }` 把配置目录从上游 `.pi` 改名；pi 侧按「应用名大写 + `_CODING_AGENT_DIR`」认环境变量 `JISHU_CODING_AGENT_DIR`（另有 `--agent-dir` 参数）把目录整个搬走——Hub 拉起引擎、装包、探针时**总是显式给**（`paths::agent_dir_envs`，根目录另给 `JISHU_AGENT_DIR` 供引擎的子进程用），Hub 自己取的和引擎用的才是同一份。单点来源在 `agent/jishu_self/paths.rs`：

| 目录（正式构建的位置） | 内容 |
|---|---|
| `~/.jishu-agent/` | agent 本体（`packages/coding-agent/dist/bundle/cli.js`、`bin/` 下的内嵌引擎、npm 装载） |
| `~/.jishu-agent/agent/` | Pi 原生 `getAgentDir()`：`settings.json`、`models.json`、`mcp.json`、`extensions/`、`skills/`、`sessions/`、`npm/node_modules/`、`backups/` |

**按构建类型分两份**（v0.10.2 需求17 批次02）：开发构建缺省用 `~/.jishu-agent-dev`（根目录和 `agent/` 两层同样结构），正式构建照旧 `~/.jishu-agent`；环境变量 `JISHU_AGENT_DIR` 可指到别处。判定 `resolve_agent_root` 和机枢数据目录的那一条同构——开发构建不认「带进来的安装版缺省目录」（值是 `~/.jishu-agent` 又没带确认变量 `JISHU_AGENT_DIR_CONFIRMED` 时忽略，改用 `-dev`）——执行者的环境里带着别的进程的变量时，从那里起开发实例不会落到安装版的目录上。`*_for_home` 那几个按给定 home 拼路径的函数只在用例里用。智能体目录不在缺省位置上的构建另有三条：用户全局的 `~/.config/mcp/mcp.json` 不写、写自己目录下的 `.config/mcp/mcp.json`；不管理全局 `jishu` 命令的 shim（那一枚是给安装版用的）；这份目录第一次用、里面还没有 `agent/models.json` 时从安装版那一份拷一份过来（只此一个文件，已有就不再拷）。测试构建不算开发构建：没换临时 home 的用例照旧落在真实的 `~/.jishu-agent` 上。

派生规则：会话按项目目录编码存放（`pi_session.rs` 的 `pi_encode_cwd`）；项目级配置是 `<项目>/.jishu-agent/settings.json`（fork configDir，深合并覆盖全局）。

## 身份呈现

- spawn 时以 `--append-system-prompt` 注入身份提示（`agent/jishu_self/mod.rs` 的 `JISHU_AGENT_IDENTITY_PROMPT`），对用户呈现为 jishu agent。
- 前端所有用户感知文案不暴露内部引擎代号（Pi、jishu-self），统一走 i18n 泛化名词，规则见 `DEVELOP_READ.MD` 的「§5.2 差异表达的唯一通道」。
- 会话走 Pi session 机制，Hub 维护 GUI session 与 native session 的映射（见 `DEVELOP_READ.MD` 的「§15 内置 Jishu Agent」）。
- **记忆注入与追踪**：发记忆的时机与追踪分两份账——按会话的追踪文件 `<hub_home>/memory-inject-trace/<会话号>.json`（一会话一文件，`{ session_id, entries }`）与设置页「注入记录」读的全局 20 条表（`memory-settings.json` 的 `inject_log`）；注入时刻记的是临时号，会话号解析成真实号的同一迁移点回改追踪文件（`memory_settings.rs` 的 `rename_session_trace`，条目内 session_id 一并回改）。主会话的记忆取任务的项目（记忆集合），见《[任务指挥台现状](../04-任务指挥台/01-任务指挥台现状.md)》。

## 安装链路

安装器只带一个 `third_party/pi-runtime.zip`；主程序**首次启动**时由启动钩子把它解压安装到这个构建的智能体目录（正式构建 `~/.jishu-agent`、开发构建 `~/.jishu-agent-dev`；备份 + 覆盖 + 回滚），并在智能体目录处于缺省位置上时幂等登记 `jishu` 命令 shim 到 npm 全局 bin。启动钩子、环境检测页手动安装、`--install-agent` CLI 三方共用同一安装内核（`commands/agent_install.rs` 的 `install_pi_bundle_from`）。升级与卸载都不直接增删 `~/.jishu-agent`：正在运行的引擎可执行文件改名挪开，等进程退出后再清扫（规则在 `agent/jishu_self/engine_bin.rs`）。

### 安装互斥：两把锁

装包就是把文件写进 `~/.jishu-agent/agent/npm/node_modules/`，两个安装程序同时装同一个包会把包装坏——机枢的四条安装路（启动自愈 / 检查更新→更新 / 市场安装 / 手动安装）、预检装池、回滚卸载、完整性修复都过 `agent/jishu_self/install_gate.rs` 的闸：进程内一把 tokio 锁（管同一进程里的并发，不可重入），跨进程一把操作系统文件锁 `<智能体目录>/install.lock`（管安装器、命令行这些不同进程；开发构建用自己的智能体目录，锁也各在各的目录下，和安装版互不相干）。顺序只能「先内后外」（跨进程锁最后拿到，不会互等成环）；两把锁都有期限，等不到就报错返回、不死等，跨进程的等待放阻塞线程上。操作系统在进程退出（含崩溃、被杀）时自动释放文件锁——不做「锁文件陈旧」判定；文件里写的进程号、开始时间、哪条路只给人排障看，程序不读它做判断。拿到锁即置位「装包进行中」（并入 `pi_spawn_blocked`，装的时候不起新引擎）并清空预热池；守卫 drop 放锁放闸——装成、装败、出错、panic 都放。

### 内置扩展包的完整性核对与自愈

「齐不齐」以**引擎能不能装载**为准：真起一次引擎试装载，从 stderr 认坏包（复用 `pi_health` 的诊断行解析）。指纹（文件数 + 总大小，只读一遍目录）挡住「每次启动都真起引擎」：装完或核对通过时记下，之后每次启动先比——一样就过；不一样、没记录、或有「待修」才真查（`agent/jishu_self/integrity.rs`）。指纹只抓得住少了 / 多了文件；个别文件内容变了而数与大小不变抓不住——那种引擎起不来时由 pi_health 的立刻停用兜住。修复一次为限：拿安装锁 → 把坏包目录整个改名挪开 → 装回它自己的 package.json 写着的版本（读不出来才用清单钉定版，不降级手动升级过的包；走 npm 直装文件、不写注册）→ 再试装载；好了删挪走的那份、刷新指纹，没好留着并记下修时的指纹——指纹不变不再修。停用着的包修好还是停用着。记录落 hub 数据目录的 `pi-ext-fingerprints.json`（缺失 / 损坏按空处理）；「待修」由 pi_health 停用坏件时记，下次启动核对时修。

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
| 数据目录单点来源 | `src-tauri/src/agent/jishu_self/paths.rs` | `resolve_agent_root`、`agent_root`、`agent_dir`、`agent_dir_envs`、`standard_global_mcp_path`、`seed_models_for_relocated_root` | 智能体目录的唯一出口：按构建类型分 `-dev` / 正式两份，`JISHU_AGENT_DIR` 可覆盖；给引擎的环境变量、全局 MCP 配置的位置、模型配置的带一份都从这走 |
| 会话目录与编码 | `src-tauri/src/agent/jishu_self/pi_session.rs` | `pi_sessions_root`、`pi_encode_cwd`、`list_pi_sessions` | GUI/native 会话映射的文件侧 |
| 身份提示 | `src-tauri/src/agent/jishu_self/mod.rs` | `JISHU_AGENT_IDENTITY_PROMPT`、`build_acp_command` | `--append-system-prompt` 注入与 spawn 参数 |
| 运行时安装内核 | `src-tauri/src/commands/agent_install.rs` | `install_pi_bundle_from`、`install_pi_bundle_to` | zip 解压安装、备份回滚、shim 登记 |
| 安装互斥闸 | `src-tauri/src/agent/jishu_self/install_gate.rs` | `InstallGuard`、`package_install_running`、`acquire_cross_process_lock` | 进程内 + 跨进程两把锁、有期限、装时不起新引擎 |
| 内置扩展完整性 | `src-tauri/src/agent/jishu_self/integrity.rs` | `Fingerprint`、`mark_pending_repair` | 指纹核对（一样就过）与修一次为限的自愈 |
| 打包随包 zip | `scripts/pack-pi.mjs` | `packRuntimeZip`、`dereferenceLinks`、`collectLinkEntries` | pi-bundle 烘焙、内嵌 node、pi-runtime.zip |
| npm 别名发布 | `scripts/publish-pi.mjs` | `nameMapping`、`SCOPE_NEW` | `@earendil-works` → `@jishu-hub` 别名与 shrinkwrap 重写 |
| fork 身份与 configDir | `third_party/pi/packages/coding-agent/package.json` | — | `piConfig: { configDir: ".jishu-agent", name: "jishu" }`、`bin.jishu` |
| pi 侧目录解析 | `third_party/pi/packages/coding-agent/src/config.ts` | `getAgentDir`、`CONFIG_DIR_NAME`、`ENV_AGENT_DIR` | `~/{configDir}/agent` 的推导；环境变量名按应用名大写拼出来，jishu 身份下是 `JISHU_CODING_AGENT_DIR` |
