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
体验原生桌面上干净、专注且沉浸式的对话界面。Jishu Hub 用精心设计的暗色模式工作区取代了凌乱的终端窗口。输入框下方是当前项目的 git 分支徽标（点开即可切换、新建、拉取）；标签栏末尾的「+」切到别的项目或打开新目录；长命令卡默认折成三行，展开才看全。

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

### 任务指挥台与记忆指令
把一个目标交给任务指挥台：你选一个分派模型，它把目标拆成多个步骤，每一步各自指定在哪个项目做、交给谁；执行者在常规会话里干活，跨项目的步骤也能放进同一个任务。审批方式有三档——全托管、智能审核、人工审核，决定执行者的询问由谁来答；步骤疑似卡住时会呈报给你，由你决定打断还是推进。做完一批，可以在已经发生的事情之上安排下一批。
长期记忆以 Markdown 文件保存，分全局层与项目层，对话中自动带上各层概览，智能体据此按需读取详情；还可以写个性化指令，让每个智能体每轮都遵守。
<p align="center">
  <img src="./screenshots/任务指挥台.png" alt="任务指挥台" width="100%" />
</p>
<p align="center">
  <img src="./screenshots/个性化指令.png" alt="个性化指令" width="49%" />
  <img src="./screenshots/记忆与进化.png" alt="记忆与进化" width="49%" />
</p>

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
新对话里，输入框上方按场景给出推荐插件，点一下即可挂载。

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
告别手动修改 JSON 的烦恼。用可视化表单管理模型渠道、访问权限和行为模板；内置智谱 AI、阿里云百炼、Kimi、DeepSeek 等主流供应商渠道，填入 API Key 即可使用，支持自定义渠道、配置备份与恢复。

## 功能特性

### 插件市场与场景引导（v0.9.8）
- 三源插件市场：官方精选 / Pi 扩展生态 / 技能市场（SkillHub）
- 场景套装一键安装：编程、视频制作两个起步套装，勾选微调一次装齐，更多场景陆续补充
- 装后引导卡：装完即知「装了什么 / 要不要配置 / 首次怎么用」；扩展可一键 GUI 适配生成界面插件
- 空会话场景联动推荐：按场景建议挂载工具，点击即注入
- 插件启停跨进程同步：命令行改状态，界面确认卡一键同步

### 任务指挥台与记忆指令（v0.10.0）
- 任务指挥台：与项目、会话并列的独立顶级区域；一个任务的多个步骤可以落在不同项目
- 分派模型由你选：负责拆步、复核结果；执行者在常规会话里干活，步骤会话带侧边任务面板
- 三档审批：全托管 / 智能审核 / 人工审核，按任务选定，可随时改
- 看护呈报：疑似卡住的步骤标出来，由你打断、推进或重试
- 任务批次：做完一批再安排下一批，新步骤带着前情；取消的任务也能接着安排
- 长期记忆：全局层 + 项目层 Markdown 文件，各层概览注入对话；管理页可增删改查、检索与导入导出
- 个性化指令：全局指令每轮生效（带历史版本回滚）；项目指令文件可在界面里查看和编辑
- 会话钉住：把重要片段钉入对话记忆，防止在长对话里丢失
- `jishu-cli memo`：脚本与智能体在命令行读写分层记忆

### 会话页、开关与窗口（v0.10.0）
- 命令卡折叠：长命令卡默认三行，展开才看全，选择会记住
- git 分支徽标：识别到 git 项目才出现，切换 / 新建 / 拉取；本项目有回合在跑时先不放开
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
- 默认工作空间：不选项目也能开聊，每个会话使用独立子目录，临时任务不混入代码仓库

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
- 系统界面和会话内容字体独立调节（四档预设）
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
| [Node.js](https://nodejs.org/) | 22.19+ / 24+ | 前端构建、测试与内置引擎打包 |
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
