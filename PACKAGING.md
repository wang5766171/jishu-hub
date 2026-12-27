# Jishu Hub 打包与发布指南

本文档说明如何构建和发布 Jishu Hub 安装包，包括 **Windows 本地打包** 与 **macOS 云端自动化打包**。

## 1. 版本说明

Jishu Hub 只发布一个发行版：内嵌 `pi` 引擎（jishu agent）的**全量版**。

- 打包时上游 `build-coding-agent-bundle.mjs`（pi v0.85.0 起）以 esbuild 将 `coding-agent` 各模块及依赖打包为混淆的 `dist/bundle/cli.js`（多入口 + 代码分割：cli / rpc-entry / coordinator / index / client + chunks），fork 的 `build-bundle.mjs` 输出 `dist/runtime-deps.json` 依赖清单；打包后清理 TS 源码（`src`）、无用配置（`.git`）等，满足闭源与混淆诉求。
- 安装器只带一个 `pi-runtime.zip`；应用**首次启动**时由主程序把 agent 运行时解压安装到 `~/.jishu-agent`（v0.9.7 起），实现**开箱即用**与**离线运行**，用户无需手动 `npm install`。
- 卸载时不清理 agent 本体（升级与卸载都不改动 `~/.jishu-agent`，运行时的安装与更新由主程序启动时处理）；用户数据按「删除用户数据」勾选决定。
- **引擎进程的名字**（v0.10.1 需求3）：随包的 `pi-runtime.zip` 不动，里面仍叫 `bin/node.exe`；主程序解包安装时把它写成 `~/.jishu-agent/bin/jishu-engine.exe`（非 Windows 平台是 `jishu-engine`），引擎一律用它启动——进程表里 Hub 的引擎不叫 `node.exe`，「结束所有 node 进程」的命令按名字找不到它。改名前装的老安装首次启动自愈：`bin` 下只有 `node.exe` 时复制一份成新名字（旧文件留到下次升级清）。升级时正在运行的引擎不被打断：旧的改名挪开，等用它的进程退出后清扫。安装器的进程清理同时认 `node` 和 `jishu-engine` 两个名字。没有内置运行时、用 PATH 上 node 的机器照旧是 `node`，不在防误杀的范围内。

> v0.7.2 起移除了精简版（Lite），agent 完全随 hub 安装包分发。

---

## 2. Windows 平台打包（本地构建）

打包前确保已安装 **Node.js**（22.19+ / 24+，与 README 的本地开发要求一致）与 **Rust**（1.89+，以 `Cargo.lock` 锁定的依赖为准）。

全新克隆不需要再手工预构建引擎：`pack-pi.mjs` 全量重建路径会自己把 fork 装好（缺 node_modules 时 `npm ci --ignore-scripts`）、先 `npm run clean` 清掉 dist 残根再 `build:offline` 干净重建（v0.10.3 需求33：fork 的 dist 从未被清理过，pi-agent-core 曾带 441 个残根发货，构建链断言拒绝残根回流）。

唯一的手工前置是 fork 的**模型数据**（`third_party/pi/packages/ai/src/providers/data/*.json`，含 `.manifest.json`）——它是 gitignore 的本地生成物，全新克隆没有。两条路任选：

```bash
# 路 A：联网生成（拉各家公开模型目录）
cd third_party/pi && npm run hydrate:model-data && cd ../..
# 路 B：从既有构建机的同路径拷贝整目录
```

缺它时 `pack-pi.mjs` 会在 build:offline 前大声报错并给同样两条路；旧文档里的 `cd third_party/pi && npm install && npm run build` 手工步已被上面的自动流程取代。

1. 在项目根目录执行：
   ```bash
   npm run build
   ```
2. 构建脚本（`scripts/build.mjs`）自动完成：内置 pi 引擎打包（`pack-pi.mjs`）→ 前端编译 → 打包守卫（见 2.1）→ Rust 后端编译 → `jishu-cli` sidecar → Tauri 安装包生成。
3. 安装包输出在：
   `src-tauri/target/release/bundle/nsis/Jishu Hub_<版本号>_x64-setup.exe`

> 安装器本身不改动 `~/.jishu-agent`（升级与卸载都一样）：agent 运行时随包一个 `pi-runtime.zip`，由主程序在首次启动时解压安装；`jishu` 命令行入口也由主程序在初始化时登记。安装、更新、卸载 hub 都不直接增删用户目录里的运行时文件。

---

## 2.1 打包守卫

仓库带有界面自动化测试（`scripts/e2e/`：用 Playwright 连上真实应用做界面验证，用法与它会对运行环境做什么见该目录的 README）。它只在开发期使用，**不进安装包**。

`npm run build` 在前端产物（`dist/`）与随包资源（`third_party/pi-runtime.zip`）生成之后、主程序编译之前，运行 `node scripts/e2e/check-not-bundled.mjs`，检查五处打包来源：

1. `dist/`：文件名和内容不得出现测试基建；
2. `src-tauri/tauri.conf.json` 的打包清单（resources / externalBin）：不得指向 `scripts/`；
3. `third_party/pi-runtime.zip`：包内文件名不得出现测试脚本；
4. 编译期嵌入主程序的 `src-tauri/resources/**`：文件名和内容不得出现测试基建；
5. 安装脚本 `src-tauri/nsis/*.nsh`：不得引用测试基建。

任何一处命中即中止构建；该有的产物不存在同样按失败处理，不按跳过。守卫每次被调用先自测一遍，也可以单独确认它工作正常：

```bash
node scripts/e2e/check-not-bundled.mjs --selftest
```

---

## 2.2 打完包的核对

`npm run build` 成功只说明流水线走完了；交付之前再跑一遍核对，任何一项不过就退出码 1：

```bash
node scripts/check-installer.mjs --build-log <构建日志> --must-contain "<这一版新增的前端文字>" --exe-must-contain "<新命令名 / 新引擎版本号>" --exe-must-not-contain "<不该再出现的旧版本号>"
```

它只读文件、不启动应用，一共七项：安装包在（路径 / 大小 / 时间）；安装包和主程序里写的版本号；没有产品源码比产物新（前端源码对 `dist/assets/*.js`，Rust 源码和运行时包对主程序）；`--must-contain` 的文字在前端包里找得到，`--exe-must-contain` / `--exe-must-not-contain` 在主程序里找得到 / 找不到；构建日志里有「打包守卫自测通过」和运行时包冒烟通过、`exit=0`，并列出 Rust 的 warning 行；安装包的 SHA-256；仓库里的运行时包和进包的那份逐字节一致，解压冒烟再跑一遍。不给 `--build-log` 时构建日志那一项如实跳过；`--json <路径>` 把结果写成文件。

两点经验：构建之后只提交了测试基建（`scripts/`）的包不用重打，记录里写明包的源码时点即可；命令名在主程序里不一定以完整字面出现（v0.10.1 这次 `set_ambient_light` 找得到、`get_ambient_light` 找不到），`--exe-must-contain` 挑一定找得到的那种——新引擎的版本号、界面文案、日志里的文字。引擎可执行文件的新名字 `jishu-engine.exe` 也是主程序里一定找得到的字面（v0.10.1 需求3），可以拿它确认这一版改名已经进了包。

---

## 2.3 包上冒烟

打好的包不装也能验：带调试口直接启动刚构建出来的主程序，用你平时用的那份**真实数据目录**跑一遍。这一步不可逆，前后各有一件事不能省。

**冒烟前——备份。** 升级会把任务档案库升到新版、不回退（装着旧包时打不开指挥台，装新包才恢复）；迁移会清掉旧的默认模型、改掉几份配置。所以先把会被动的几份拷一份留底：`~/.jishu-hub/` 下的 `command-center.db`（有 wal 一起）、`state.json`、`migrations/applied.json`、`settings.json`；智能体目录 `~/.jishu-agent/agent/` 下的 `settings.json`、`models.json`、`mcp.json`；还有 `~/.config/mcp/mcp.json`。这里面有口令——留底只比哈希、不打印内容，用完删掉。

**冒烟中——不关用户的安装版。** 安装版在跑时，单实例会把直启转走，冒烟做不了：跳过并说明，不替用户关它。启动要带隔离的浏览器配置，否则网页进程会并进安装版那一个、调试口起不来：

```bash
WEBVIEW2_USER_DATA_FOLDER=<一个空目录> node scripts/e2e/start.mjs --exe src-tauri/target/release/jishu-hub.exe
```

跑什么：金丝雀一条真实对话（`run.mjs --suite conversation --only C1`，证明引擎起得来）→ `--suite smoke`（不要模型的界面层）→ 和这一次改动相关的几条（要模型的用 flash 模型）。升级清了默认模型时，输入框里要先选模型才发得出去。测完 `node scripts/e2e/start.mjs --stop`（只关本脚本启动的那个实例）。场景包的用法见 `scripts/e2e/README.md`。

**冒烟后——对账还原。** 把留底的几份按字节写回去、逐份核对哈希（机枢的 `state.json`、迁移登记簿、各份配置）；档案库的升级不还原，向用户说明「装新包才恢复」。测试建的任务、会话留着不清理。

**留档。** 每次打包留一份记录：源码提交号、包的路径 / 大小 / 时间 / SHA-256、`check-installer` 的结果、冒烟跑了哪些和结果、还原结果。放哪按版本管理技能 `release.md` 的约定（版本目录下的打包记录，本地留存、不进 git）。

---

## 3. 打包流水线：单一依赖真相

`third_party/pi/packages/coding-agent/build-bundle.mjs` 输出 `dist/runtime-deps.json`，记录所有需运行时提供（未打进 bundle）的非 `@earendil-works` 依赖（v0.85.0 起 esbuild 打包本体由上游 `scripts/build-coding-agent-bundle.mjs` 承担——上游仓库的路径，本仓库已不存在，本文件只保留清单生成这一 fork 独有步骤）。

- 键为依赖名、值为版本；同一依赖在多个子包出现时取最高 semver。

`scripts/pack-pi.mjs` 把依赖**烘焙**进 `pi-bundle/node_modules`（`npm install` 后 `npm prune --omit=dev`），并在打包末尾**断言**每个依赖都物理存在——缺失即构建失败、大声报错（这正是过去被 workspace 全量安装掩盖的失败点，现在本地就能提前暴露）。

共享工具库 `scripts/lib/pi-common.mjs`：`fixShebang(distDir)` 规范化入口 shebang，`readRuntimeDeps(distDir)` 读取并校验清单。

> v0.9.3：运行期 MCP 适配器安装/更新命令钉 `pi-mcp-adapter@2.32.1`（最新 2.33.0 依赖走 pkg.pr.new 预览 CDN，受限网络不可达；上游回归 registry 后解除，见 `agent/jishu_self/mod.rs`）。


## 4. macOS 平台打包（GitHub Actions 自动构建）

跨平台编译 macOS 原生应用（`.app` / `.dmg`）较困难，已配置 GitHub Actions 流水线。

### 触发自动打包

1. 确保本地代码已全部提交。
2. 推送到 GitHub 默认分支（或当前工作分支）：
   ```bash
   git push
   ```
3. GitHub Actions 自动触发 `MacOS Build` 工作流。

### 获取打包结果

1. 打开仓库 **Actions** 标签。
2. 找到最新的 `MacOS Build` 任务并进入。
3. 底部 **Artifacts** 区域下载 `JishuHub-macOS`（解压得 `Jishu Hub.dmg`）。

> macOS/Linux 无 NSIS POSTINSTALL 机制，agent 自动安装目前仅 Windows 覆盖；macOS/Linux 用户仍可在应用内「环境检测」页手动点「安装」（`install_internal_jishu_agent` 的 GUI 路径不变）。

---

## 5. 发版脚本（仓库自带）

发版流程里的机械检查与 Gitee 操作已落成仓库脚本：Node ESM、零依赖，node ≥ 18，在仓库根目录执行；用法、参数与退出码以各脚本文件头注释为准。

| 脚本 | 用途 |
|---|---|
| `scripts/check-version.mjs` | 版本号 6 处核验（package.json、package-lock.json 两处、Cargo.toml、Cargo.lock、tauri.conf.json）；`--fix X.Y.Z` 自动补齐 package-lock 的两处 |
| `scripts/release-preflight.mjs` | 发版预检：工作区、分支形态、tag 冲突、提交数、tsc -b、产物新鲜度三方比对 |
| `scripts/create-gitee-release.mjs` | 创建 Gitee release（中文正文防乱码，`--dry-run` 本地自检） |
| `scripts/upload-gitee-asset.mjs` | 上传 Gitee release 附件（size 字节级比对） |

Gitee 令牌只显示 `token_len`，不回显。给脚本传路径一律用正斜杠（Git Bash 下反斜杠路径传参会被吃）。

---

## 6. 发版常见坑

每条按「现象 → 原因 → 做法」；指到的脚本都在 `scripts/` 下。

| 现象 | 原因 | 做法 |
|---|---|---|
| 版本号六处里还有旧的——最常漏 `package-lock.json` 结构上头两处 `"version"` 行（根字段与 `packages[""]` 块） | `npm install` 不主动同步这两处，几乎每版漏改 | 发版前必跑 `node scripts/check-version.mjs`；漏了用 `--fix X.Y.Z` 补齐并单独提交 |
| `src-tauri/Cargo.toml` / `Cargo.lock` 还是旧版本号 | 同样每版漏过 | 同一脚本核验；Cargo.toml 人工改后可用 `cargo update -p jishu-hub` 重生成 Cargo.lock |
| `tsc --noEmit` 全绿，问题上线后才现形 | 根 `tsconfig.json` 是 solution 引用式（`files: []`），裸 `--noEmit` 不检查任何项目 | 必须 `npx tsc -b`（`scripts/release-preflight.mjs` 内置） |
| 安装包不含最新代码就发了出去 | 构建早于最后提交，或构建后又有源码改动 | `scripts/release-preflight.mjs` 做「产物时间 / 最后提交 / 有内容变化的源码」三方比对，报「需重建」就重建 |
| push 推错远端或推不出去 | gitee 远程曾被误改 | 每次推送前 `git remote -v` 核对：`gitee` 指 gitee.com/wangzwa/jishu-hub，`origin` 指 github.com/wang5766171/jishu-hub |
| Gitee release 中文正文乱码 | `curl -d` 直接发 UTF-8 表单会乱码 | 用 `scripts/create-gitee-release.mjs`（内部经 URLSearchParams 编码），创建后按响应回读校验正文与标题 |
| `git auto-gc` 时报 broken link | 仓库存在损坏对象 | `git fsck` 定位损坏对象所属分支 → 删分支 → `git reflog expire --expire=now --all && git gc --prune=now`（不可逆——先以 `git rev-list --objects <refs>` 与损坏集求交，确认发布路径可用再动手） |
| dev 环境验证通过的 CSP 类缺陷，装成生产包才现形 | 生产包的 CSP（`script-src 'self'`）禁内联脚本，dev 环境不受同样的限制 | 需要注入界面的脚本走同源静态资源文件，不写内联；CSP 相关改动以安装包上的验证为准 |

---

## 附录：关于 jishu CLI

通过 Tauri Sidecar 机制注入由 Rust 编写的 `jishu` 全局命令行程序，安装时自动加入用户 PATH。用户安装后终端可直接调用 `jishu` 命令行。
