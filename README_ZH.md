<div align="center">

# Jishu Hub（机枢）

### 基于 CLI 技术的多智能体协同平台

[![Version](https://img.shields.io/github/v/release/wang5766171/jishu-hub?color=blue&label=版本)](https://gitee.com/wangzwa/jishu-hub/releases)
[![Platform](https://img.shields.io/badge/platform-Windows-lightgrey.svg)](https://gitee.com/wangzwa/jishu-hub/releases)
[![Size](https://img.shields.io/badge/size-~60MB-blue.svg)](https://github.com/wang5766171/jishu-hub/releases/latest)
[![Built with Tauri](https://img.shields.io/badge/built%20with-Tauri%202-orange.svg)](https://tauri.app/)

[English](README.md) | [中文](#)

镜像：[Gitee](https://gitee.com/wangzwa/jishu-hub) | [GitHub](https://github.com/wang5766171/jishu-hub)

</div>

## 为什么选择 Jishu Hub？

AI 编程智能体正在快速演进 —— Claude Code、OpenAI Codex、Open Code 等强大的 CLI 工具不断涌现，但管理它们却很零散：终端窗口到处都是、会话日志深埋文件中、配置需要手动编辑 JSON。

**Jishu Hub（机枢）** 是一个多智能体协同平台，三根支柱撑起同一个工作台：

> - **多智能体统一面** — Claude Code、OpenAI Codex、Open Code 与自研机枢智能体，在同一个桌面界面会话、切换、并行；跨项目多任务互不干扰
> - **本地优先** — 数据全在你手里：会话历史按项目保存在各智能体自己的本地目录（`~/.claude/`、`~/.codex/`、`~/.jishu-agent/`），元数据在本地 `~/.jishu-hub/`，任何数据都不上传；原生 CLI 对接零代理零包装，Tauri v2 + Rust 安装包小、冷启动快
> - **插件可创作** — 三源插件市场（精选 / Pi 扩展生态 / 技能市场）+ 场景套装一键安装 + 装后引导；界面本身也可被插件重塑（挂载位、块渲染器、主题），甚至让 AI 智能体替你写一个适配插件

## 快速开始

前往 [Gitee Releases](https://gitee.com/wangzwa/jishu-hub/releases) 下载最新版本安装包。

也可以从 [GitHub Releases](https://github.com/wang5766171/jishu-hub/releases/latest) 下载。

**系统要求**：Windows 10 及以上

**首次启动**：应用会自动检测智能体引擎与运行环境（Node.js、Git 等），缺失项按引导一键补齐。

<p align="center">
  <img src="./screenshots/安装引导.png" alt="首次启动的环境检测引导" width="100%" />
</p>

## 界面预览

### 主对话界面
<p align="center">
  <img src="./screenshots/会话-暗.png" alt="主对话界面" width="100%" />
</p>
体验原生桌面上干净、专注且沉浸式的对话界面。Jishu Hub 用精心设计的暗色模式工作区取代了凌乱的终端窗口。输入框下方是当前项目的 git 分支徽标（点开即可切换、新建、拉取，也可以给这个对话开一个独立的 Worktree）；标签栏末尾的「+」切到别的项目或打开新目录；长命令卡默认折成三行，展开才看全。

### 多模态交互
<p align="center">
  <img src="./screenshots/图片会话.png" alt="图片会话" width="49%" />
  <img src="./screenshots/图片发送支持标注.png" alt="附件自动编号" width="49%" />
</p>
支持丰富的多模态对话。轻松发送图片和文件；多个附件会自动编号（图片1、图片2…），在消息里直接点名，准确地向 AI 传达你的焦点。

### 多智能体与并行任务处理
<p align="center">
  <img src="./screenshots/智能体切换.png" alt="智能体切换" width="100%" />
</p>
通过插件架构，在不同的 CLI 智能体（Claude Code、OpenAI Codex、Open Code 等）之间丝滑切换。支持跨项目并行运行多个对话，上下文互不干扰；任意会话都能放进悬浮窗，实时查看输出。

### 任务指挥台
把一个目标交给任务指挥台：在「会话」页签里用一句话说清要做什么（这一页就是常规的新会话页，你选的智能体和模型就是分派者），或者在「看板」页签里填表单。分派者把目标拆成步骤，每一步指定在哪个项目做、交给哪个智能体；方案以卡片留在会话里，可以点「调整方案」说一句怎么改，也可以直接开始执行。步骤在各自的常规会话里跑，某一步开始后点「进入会话」就能去看、去插话。
<p align="center">
  <img src="./screenshots/任务指挥台-会话.png" alt="任务指挥台 · 会话页签" width="100%" />
</p>
「会话」页签是你和分派者的对话：出方案的过程、方案卡片、它的决定都在这里。
<p align="center">
  <img src="./screenshots/任务指挥台.png" alt="任务指挥台 · 看板页签" width="100%" />
</p>
「看板」页签是任务的全貌：每一步的状态、按批次列出的产物、这个任务的设置和动态。有事等你拿主意时，「需要你处理」在右侧展开，收起后变成右上角的胶囊。

### 记忆与指令
<p align="center">
  <img src="./screenshots/个性化指令.png" alt="个性化指令" width="49%" />
  <img src="./screenshots/记忆与进化.png" alt="记忆与进化" width="49%" />
</p>
记忆分全局层和项目层，都是 Markdown 文件。每个会话开头自动带上各层记忆的目录，智能体觉得相关再去读详情；也可以写个性化指令，让每个智能体每轮都遵守。设置页的「个性化指令」和「记忆与进化」两个页面负责查看、编辑、搜索、导入导出，以及设置什么时候把记忆带进对话。

### 插件市场与场景引导
<p align="center">
  <img src="./screenshots/插件市场-精选.png" alt="插件市场·精选" width="49%" />
  <img src="./screenshots/插件市场-扩展生态.png" alt="插件市场·扩展生态" width="49%" />
</p>
<p align="center">
  <img src="./screenshots/场景套装.png" alt="场景套装" width="49%" />
  <img src="./screenshots/装后引导卡.png" alt="装后引导卡" width="49%" />
</p>
三源插件市场：官方精选、Pi 扩展生态、技能市场。按场景一键装齐套装；装完即有引导卡说明「装了什么、要不要配置、首次怎么用」，还能一键为扩展生成界面插件。
<p align="center">
  <img src="./screenshots/场景推荐横条.png" alt="新对话的推荐插件" width="100%" />
</p>
新对话里，输入框上方按当前项目给出插件建议，点一下即可挂载（插件推荐默认关闭，可在「设置 → 插件推荐」打开）；件上标的是下载量。

### 插件中心：内置扩展也能开关
<p align="center">
  <img src="./screenshots/插件中心-核心引擎.png" alt="插件中心 · 核心引擎" width="100%" />
</p>
插件中心的「核心引擎」页签里，随包的内置扩展每一件都有开关：关掉的扩展不再装载，重启后仍然关着；只有智能体本体不能关。

### 项目与会话管理
<p align="center">
  <img src="./screenshots/项目管理.png" alt="项目管理" width="49%" />
  <img src="./screenshots/项目全局搜索.png" alt="会话搜索" width="49%" />
</p>
自动发现和整理你的项目。项目内的会话搜索，瞬间定位过去的重要对话，命中处高亮显示。

### 配置管理
<p align="center">
  <img src="./screenshots/配置管理.png" alt="配置管理" width="100%" />
</p>
告别手动修改 JSON 的烦恼。设置页归成五组（项目与插件 / 模型与渠道 / 指令与记忆 / 外观与排版 / 高级），每一项都是可视化表单：配色可以选系统三套，也可以用主题向导做一套自己的；界面密度三档，排版单独一页；模型渠道、访问权限和行为模板也在这里管理——内置智谱 AI、阿里云百炼、Kimi、DeepSeek 等主流供应商渠道，填入 API Key 即可使用，支持自定义渠道、配置备份与恢复。

## 功能特性

### 插件市场与场景引导（v0.9.8）
- 三源插件市场：官方精选 / Pi 扩展生态 / 技能市场（SkillHub）
- 场景套装一键安装：编程、视频制作两个起步套装，勾选微调一次装齐，更多场景陆续补充
- 装后引导卡：装完即知「装了什么 / 要不要配置 / 首次怎么用」；扩展可一键 GUI 适配生成界面插件
- 输入框建议条：按当前项目推荐插件，点击即挂载（插件推荐默认关闭，到「设置 → 插件推荐」打开）
- 插件启停跨进程同步：命令行改状态，界面确认卡一键同步

### 任务指挥台（v0.10.0）
- 与项目、会话并列的顶级区域，从会话侧栏进入；一个任务的多个步骤可以落在不同项目
- 发起：在「会话」页签里用一句话说清目标，分派者提炼验收标准、直接给出方案（看不出要做什么才问，只问一次）；也可以在「看板」页签里填表单。方案出来可以直接开始执行
- 方案卡片留在会话里：点「调整方案」说一句怎么改，最新的方案可以直接开始执行；卡片上的步骤能点进它的会话
- 执行者在常规会话里干活，和手聊的会话走同一条路（流式输出、停止、记忆注入都一样）；步骤会话和分派者的会话里都有「任务」面板，列出这个任务的全部步骤，点一步切换过去，点右上角的图标进这个任务的看板
- 三档审批方式，按任务选、随时可改：全托管（不询问，普通操作直接放行，高风险操作仍会转给你）、智能审核（执行者可以问，分派者裁决）、人工审核（分派者转给你决定）
- 看护：很久没有新进展的步骤标为「疑似卡住」并呈报；出状况的步骤先由分派者判断怎么处置（继续等、补一句话、打断并继续、调整方案，次数有上限），拿不定的才转给你。你也可以随时打断、推进、重试、跳过，或让分派者重新分派。进程报错自动重试；应用重启后，被打断的步骤自动接着跑
- 「需要你处理」：执行者的询问、受阻和卡住的步骤集中在这里，是右侧栏，可收起成胶囊
- 任务批次：做完一批再安排下一批，分派者和执行者都带着前面每一步的结果；取消过的任务也能接着安排
- 产物：任务写过的文件按批次列出，点开在右侧预览
- 指挥台的设置在任务条上（紧跟「看板 / 会话」切换的那一枚；插件中心「核心引擎」的「任务指挥台」卡里也能进）：多久算卡住、自动处置的次数、重启后自动重试、新建任务的默认值

### 工作台更新（v0.10.1）
- 全界面按一套设计规范重刷成「紧凑工作台」；标题栏和窗口融合，左上角重排为「标志 + Jishu Hub」，右边是收起侧栏 / 设置两枚按钮，目录名挪到会话列表顶上
- 外观自己定：主题向导（存成自己的主题）、界面密度三档、「排版」页管字号、遮罩颜色；设置页归成五组，快捷键一页可查
- 会话列表与任务清单：归档、批量选择，没结束的任务可以直接删除；会话列表按 置顶 / 今天 / 昨天 / 本周 / 更早 分组，最下面是「已归档」
- 会话里直接切换智能体：会话还是那一个，上一家的历史折叠成一组，切换说明卡点开能看交接的内容；任务里某一步可以「换执行者重做」
- 任务指挥台：出方案像普通对话一样一段说完；执行者可选「统一执行者」或「分步指定执行者」，每一步都能单独换智能体；会话发起页和看板表单能选的一样多（审批方式、「执行设置」、项目范围多选、思考等级）；会话头右上角显示正在回答的模型
- 会话页：git Worktree、超长消息折叠、外站链接在侧边网页面板里打开；在任务会话里点停止、插话，和普通会话一个样
- 关键信息常驻：输入框旁的回合花销、用量看板里的保温花费、重试倒计时、缩在托盘时的「需要你处理」提醒
- 插件推荐重做：默认关闭，打开后按项目画像推荐、显示下载量
- 内置智能体引擎升级到 pi 1.8.0；引擎进程改名 `jishu-engine.exe`，不再被「结束所有 node 进程」误杀

### 记忆与指令（v0.10.0）
- 两层 Markdown 记忆：全局层 `~/.jishu-hub/memory/`，项目层随项目走（`<项目>/.jishu-hub/memory/`）；每层一份概览当目录，详情一主题一文件
- 自动带入：每个会话的第一条消息带上各层记忆的目录，对所有智能体生效；内置智能体在上下文达到阈值、压缩之后还会再带一次，时机和阈值可以设置
- 设置页「记忆与进化」：全局 / 项目两层切换查看和编辑，带搜索、导入导出、注入记录
- 个性化指令：一页编辑器写全局指令，每轮都带，有总开关；每次保存留一个历史版本，可以回滚
- 对话记忆（钉住）：选中文字或整条消息，右键「钉入对话记忆」，内容随即带进这个会话，只在这个会话里有效（内置智能体在上下文压缩之后还会再带一次）；从能力中心打开悬浮窗查看本会话钉住的内容，点「管理钉住内容」可以编辑、手动添加、移除，或转为项目记忆
- 项目指令：项目详情的「项目指令」页签按智能体列出指令文件（`AGENTS.md`、`CLAUDE.md` 等），可以直接查看和编辑，不存在时保存即建
- `jishu-cli memo`：脚本和智能体在命令行读写分层记忆

### 会话页、开关与窗口（v0.10.0）
- 命令卡折叠：长命令卡默认三行，展开才看全，选择会记住
- git 分支徽标：识别到 git 项目才出现，切换 / 新建 / 拉取；浮层里可以给新对话开启 Worktree（独立工作树，主目录不动）；本项目有回合在跑时先不放开
- 标签栏「+」：切到已有项目，或打开新目录
- 思考等级按会话隔离：改一个会话不影响别的会话，新会话取模型配置的默认
- 扩展可以关掉：随包的内置扩展也能关，关掉的不再装载（只有智能体本体不能关）
- 关闭到托盘：首次关闭先问、可以记住，设置里可改；退出前列出还在跑的任务（退出保护）

### 产物中心与会话增强（v0.9.6+）
- 产物中心侧边栏：会话产出一览、类型分流预览、产物引用直达
- 编辑重发：改写历史消息重发，未送达消息可删
- 智能体预连接池：开聊即答，免除冷启动等待

### 多智能体平台
- 插件化智能体注册与一键切换
- 目前支持 **Claude Code**、**OpenAI Codex**、**Open Code**、**机枢自研（Jishu Self）**
- AgentPlugin trait 抽象层，可轻松接入新智能体
- 内置环境检测与智能体一键安装（npm / winget / choco）

### 命令行工具（v0.6.0）
- `jishu-cli` 命令行工具：智能体、对话、模型、插件、扩展、记忆、MCP、技能、诊断等子命令
- LLM 供应商抽象层（OpenAI / Anthropic），支持流式输出
- ACP（智能体通信协议）服务器，通过 stdio JSON-RPC 通信

### 应用内对话
- 无需打开终端，直接在 Hub 内与 AI 智能体对话
- 支持发送任意格式文件附件（图片、文档、代码等）
- 项目内文件自动识别，直接引用路径不重复复制
- 支持粘贴、拖拽、文件选择器三种方式添加附件
- 流式输出 + Markdown 实时渲染
- 悬浮窗（画中画）：会话输出实时悬浮显示，多任务并行时一眼掌握进度
- 上下文水位环：模型选择器旁实时显示上下文占用，点开查看详情或立即压缩

### 会话管理
- 按项目分组浏览所有会话
- 当前项目内的会话内容全文搜索，快速定位历史对话
- 自定义会话名称，方便管理
- 会话可一键在终端中继续

### 项目管理
- 自动发现所有智能体下的项目
- 显示会话数、最后活跃时间
- 通过文件夹选择器添加项目（含未初始化项目）
- 默认空间：不选项目也能开聊，每个会话使用独立子目录，临时任务不混入代码仓库；启动时上次打开的项目不在了，直接落在这里

### 配置管理
- 可视化表单管理智能体配置
- 模型选择、访问权限、插件开关
- 内置智谱 AI、阿里云百炼、Kimi、DeepSeek 等主流供应商渠道，填入 API Key 即可使用；支持自定义渠道
- 行为模板（日常开发 / 深度攻坚 / 快速问答）一键应用，也可把当前配置保存为自己的模板
- 自动备份 + 一键恢复历史版本

### 自定义命令
- 创建和管理自定义斜杠命令
- 直接在界面中执行

### 个性化
- 三种主题：浅色 / 彩色 / 暗色（默认暗色），并支持主题插件
- 主题向导：改强调色、染色和明暗，存成自己的主题；界面密度三档；弹窗遮罩的颜色可调
- 字号在「设置 → 排版」里调（系统界面和会话内容各自调）
- 中英文双语支持，自动识别系统语言

## Roadmap

版本方向与节奏见 [ROADMAP.md](./ROADMAP.md)（Now / Next / Later 摘录）。

## 参与体验

- 下载试用后欢迎到 [Gitee Issues](https://gitee.com/wangzwa/jishu-hub/issues) / [GitHub Issues](https://github.com/wang5766171/jishu-hub/issues) 反馈：功能建议、体验问题、兼容性报告都欢迎
- 仓库的 issue 里有「功能路线图」「体验反馈」两个帖子（标题带 📌），可直达当前讨论

## 贡献

欢迎贡献代码、报告问题或提出建议！

1. Fork 本仓库
2. 创建特性分支 (`git checkout -b feature/amazing-feature`)
3. 提交更改 (`git commit -m 'Add amazing feature'`)
4. 推送到分支 (`git push origin feature/amazing-feature`)
5. 发起 Pull Request

<details>
<summary><strong>本地开发</strong></summary>

### 环境要求

| 软件 | 最低版本 | 用途 |
|------|----------|------|
| [Node.js](https://nodejs.org/) | 24+ | 前端构建、测试与内置引擎打包 |
| [Rust](https://rustup.rs/) | 1.89+ | 后端编译（以 `Cargo.lock` 锁定的依赖要求的最低版本为准） |
| [Git](https://git-scm.com/) | 最新 | 连同子模块克隆仓库 |
| [VS Build Tools 2022](https://visualstudio.microsoft.com/visual-cpp-build-tools/) | 最新 | Windows C++ 工具链 |

### 构建运行

```bash
git clone --recursive https://github.com/wang5766171/jishu-hub.git   # --recursive：同时检出 third_party/pi 子模块
cd jishu-hub
npm install

# 仅首次需要——下面三步做完，Rust 构建脚本要用的两个产物才都在：
(cd third_party/pi && npm install && npm run build)   # 构建内置引擎（其构建产物不入库）
node scripts/pack-pi.mjs                              # 生成 third_party/pi-runtime.zip
mkdir -p src-tauri/target/release && touch "src-tauri/target/release/jishu-cli-$(rustc -vV | tr -d '\r' | sed -n 's/^host: //p').exe"   # 命令行 sidecar 的占位文件

npm run tauri dev
```

> 空的 `jishu-cli-<目标三元组>.exe` 只是让构建通过的占位文件（与 CI 的做法相同）。开发时要用到 `jishu` 命令行功能，请先编出真正的程序（`cargo build --release --bin jishu-cli --features cli --manifest-path src-tauri/Cargo.toml`），再把 `src-tauri/target/release/jishu-cli.exe` 复制覆盖它。要出安装包，运行 `npm run build`：它会打包内置引擎、编出命令行程序、构建前端，然后构建安装包。它**不会**构建引擎本身——上面第一步（在 `third_party/pi` 里 `npm run build`）需要事先单独做一次。

</details>

<details>
<summary><strong>技术架构</strong></summary>

| 层 | 技术 |
|----|------|
| 桌面框架 | [Tauri v2](https://v2.tauri.app/) |
| 前端 | [React 19](https://react.dev/) + [TypeScript](https://www.typescriptlang.org/) |
| UI | [shadcn/ui](https://ui.shadcn.com/) + [Tailwind CSS v4](https://tailwindcss.com/) |
| 后端 | [Rust](https://www.rust-lang.org/) |
| 国际化 | [i18next](https://www.i18next.com/) |

</details>

<details>
<summary><strong>数据存储</strong></summary>

| 路径 | 说明 |
|------|------|
| `~/.jishu-hub/` | Hub 元数据（智能体注册、会话名称、预设、状态） |
| `~/.jishu-hub/command-center.db` | 任务指挥台的任务档案（任务、步骤、时间线） |
| `~/.jishu-hub/memory/` | 全局层记忆与个性化指令（Markdown） |
| `<项目>/.jishu-hub/memory/` | 项目层记忆（Markdown，随项目走） |
| `~/.jishu-agent/agent/models.json` | 内置智能体的模型预设配置 |
| `~/.claude/` | Claude Code 智能体数据 |
| `~/.codex/` | Codex 智能体数据 |
| `~/.jishu-agent/` | 机枢自研智能体数据（会话、模型配置、扩展） |

</details>

## License

[MIT](LICENSE) © 2026 wang5766171
