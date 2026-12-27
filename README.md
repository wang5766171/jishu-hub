<div align="center">

# Jishu Hub（机枢）

### A Multi-Agent Collaboration Platform for CLI-based AI Agents

[![Version](https://img.shields.io/github/v/release/wang5766171/jishu-hub?color=blue&label=version)](https://github.com/wang5766171/jishu-hub/releases)
[![Platform](https://img.shields.io/badge/platform-Windows-lightgrey.svg)](https://github.com/wang5766171/jishu-hub/releases)
[![Size](https://img.shields.io/badge/size-~60MB-blue.svg)](https://github.com/wang5766171/jishu-hub/releases/latest)
[![Built with Tauri](https://img.shields.io/badge/built%20with-Tauri%202-orange.svg)](https://tauri.app/)

[English](#) | [中文](README_ZH.md)

Mirror: [Gitee](https://gitee.com/wangzwa/jishu-hub)

</div>

## Why Jishu Hub?

AI coding agents are evolving rapidly — Claude Code, OpenAI Codex, Open Code, and more are emerging as powerful CLI tools. But managing them is fragmented: scattered terminals, buried session logs, hand-edited configs.

**Jishu Hub (机枢)** is a multi-agent collaboration platform built on three pillars:

> - **One unified surface for many agents** — Claude Code, OpenAI Codex, Open Code, and the built-in Jishu Self agent chat, switch, and run in parallel in one desktop interface; multi-task across projects without context interference
> - **Local-first** — your data stays yours: session history is kept per project in each agent's own local directory (`~/.claude/`, `~/.codex/`, `~/.jishu-agent/`), Hub metadata in local `~/.jishu-hub/`, nothing is ever uploaded; native CLI passthrough with zero proxies, and a Tauri v2 + Rust build that stays small and starts instantly
> - **Craftable plugins** — a three-source plugin market (curated / Pi extension ecosystem / skill market) with one-click scene bundles and post-install guidance; the interface itself is reshaped by plugins (mounts, block renderers, themes) — you can even have an AI agent write an adapter plugin for you

## Quick Start

Download the latest release from [GitHub Releases](https://github.com/wang5766171/jishu-hub/releases/latest).

For users in China, downloads are also available from [Gitee Releases](https://gitee.com/wangzwa/jishu-hub/releases).

**System Requirements**: Windows 10 or later

**First launch**: the app checks the agent engine and your runtime (Node.js, Git, …) automatically, and walks you through installing anything that's missing.

<p align="center">
  <img src="./screenshots/安装引导.png" alt="First-launch environment check" width="100%" />
</p>

## Screenshots

### Main Chat Interface
<p align="center">
  <img src="./screenshots/会话-暗.png" alt="Chat (Dark)" width="100%" />
</p>
A clean, focused, and immersive chat interface natively on your desktop. Jishu Hub replaces scattered terminal windows with a beautifully designed dark-mode workspace. Below the input box sits the current project's git branch badge (open it to switch, create, or pull, or give this conversation its own Worktree); the “+” at the end of the tab bar switches to another project or opens a new folder; long command cards fold to three lines until you expand them.

### Multimodal Capabilities
<p align="center">
  <img src="./screenshots/图片会话.png" alt="Image Chat" width="49%" />
  <img src="./screenshots/图片发送支持标注.png" alt="Auto-numbered attachments" width="49%" />
</p>
Engage in rich multimodal conversations. Send images and files effortlessly; multiple attachments are numbered automatically (image 1, image 2, …) so you can point to them by name in your message.

### Multi-Agent Collaboration & Parallel Tasks
<p align="center">
  <img src="./screenshots/智能体切换.png" alt="Agent Switching" width="100%" />
</p>
Switch smoothly between CLI agents (Claude Code, OpenAI Codex, Open Code, and more) via the plugin architecture. Run multiple sessions in parallel across projects without context interference — and pop any session into a floating window to watch its output live.

### Task Command Center
Hand a goal to the task command center: describe it in one sentence in the “Chat” tab (that page is the regular new-conversation page — the agent and model you pick there act as the dispatcher) or fill in the form in the “Board” tab. The dispatcher breaks the goal into steps, each with its own project and executor. The plan stays in the conversation as a card: click “Adjust plan” to say what to change, or start executing right away. Steps run in ordinary sessions; once a step has started, click “Open session” to watch or chip in.
<p align="center">
  <img src="./screenshots/任务指挥台-会话.png" alt="Task Command Center · Chat tab" width="100%" />
</p>
The “Chat” tab is your conversation with the dispatcher — the planning process, the plan card, and its decisions all live here.
<p align="center">
  <img src="./screenshots/任务指挥台.png" alt="Task Command Center · Board tab" width="100%" />
</p>
The “Board” tab is the whole task at a glance: every step's status, artifacts grouped by batch, and the task's settings and activity. When something needs your decision, a red “Needs your attention” bell with a count lights up on the board — click it and you land in that task's dispatcher conversation, where the question waits for you as a card.

### Memory & Instructions
<p align="center">
  <img src="./screenshots/个性化指令.png" alt="Personal instructions" width="49%" />
  <img src="./screenshots/记忆与进化.png" alt="Memory & Evolution" width="49%" />
</p>
Memory comes in a global layer and a per-project layer, both plain Markdown files. Every conversation starts with the table of contents of each layer, and agents read the details on demand. You can also write personal instructions that every agent follows on every turn. The settings page's “Personal Instructions” and “Memory & Evolution” pages are where you browse, edit, search, import, export, and decide when memory is brought into a conversation.

### Plugin Market & Scene Guidance
<p align="center">
  <img src="./screenshots/插件市场-精选.png" alt="Plugin Market · Curated" width="49%" />
  <img src="./screenshots/插件市场-扩展生态.png" alt="Plugin Market · Pi Extension Ecosystem" width="49%" />
</p>
<p align="center">
  <img src="./screenshots/场景套装.png" alt="Scene bundle" width="49%" />
  <img src="./screenshots/装后引导卡.png" alt="Post-install guide card" width="49%" />
</p>
A three-source plugin market: curated picks, the Pi extension ecosystem, and the skill market. Install a whole scene bundle in one click; a guide card then tells you what you installed, whether it needs configuration, and how to use it first — or generates a UI plugin for an extension in one click.
<p align="center">
  <img src="./screenshots/场景推荐横条.png" alt="Suggested plugins in a new conversation" width="100%" />
</p>
In a new conversation, plugin suggestions for the current project appear right above the input box — click to mount one (recommendations are off by default; turn them on in Settings → Plugin picks). Each card shows its download count.

### Plugin Center: Bundled Extensions Can Be Switched Off
<p align="center">
  <img src="./screenshots/插件中心-核心引擎.png" alt="Plugin Center · Core" width="100%" />
</p>
In the plugin center's “Core” tab, every bundled extension has its own switch: a switched-off extension is no longer loaded and stays off after a restart; only the agent core itself cannot be switched off.

### Project & Session Management
<p align="center">
  <img src="./screenshots/项目管理.png" alt="Project Management" width="49%" />
  <img src="./screenshots/项目全局搜索.png" alt="Session Search" width="49%" />
</p>
Projects are automatically discovered and organized. Instantly locate past conversations with the project-wide session search, with every match highlighted in place.

### Configuration
<p align="center">
  <img src="./screenshots/配置管理.png" alt="Configuration" width="100%" />
</p>
Ditch manual JSON edits. The settings page comes in five groups (Projects & Plugins / Models & Channels / Instructions & Memory / Appearance & Typography / Advanced), all visual forms: pick one of three system color schemes or build your own with the theme wizard; three density levels and a dedicated typography page; model channels, access permissions, and behavior templates live here too — with built-in channels for popular providers (Zhipu AI, Alibaba Bailian, Kimi, DeepSeek, …), custom channels, and automatic backup & restore. Setting up a provider takes three steps — pick the provider, paste the key, click Apply; the model you pick in the input box is used for this conversation and becomes the default for new ones.

## Features

### Plugin Market & Scene Guidance (v0.9.8)
- Three-source plugin market: curated picks / Pi extension ecosystem / skill market (SkillHub)
- One-click scene bundles: starter bundles for coding and video production — fine-tune the checklist and install in one go, with more scenes on the way
- Post-install guide card: what you installed, whether config is needed, how to use it first — plus one-click GUI adaptation to generate a UI plugin for an extension
- Input-box suggestions: plugins recommended for the current project, mounted with one click (off by default; enable in Settings → Plugin picks)
- Cross-process plugin state sync: change state via CLI, sync in the GUI with one click

### Task Command Center (v0.10.0)
- A top-level area alongside projects and sessions, entered from the session sidebar; the steps of one task can land in different projects
- Start a task with one sentence in the “Chat” tab — the dispatcher derives the acceptance criteria and proposes a plan right away (it only asks when it cannot tell what the goal is, and asks once) — or fill in the form in the “Board” tab; execution can start as soon as the plan is ready
- The plan stays in the conversation (since v0.10.2 as a floating capsule with one card per step — see “Refinements & Task Mode Rework” below); the steps on it open their sessions
- Executors work in ordinary sessions, the same path as a hand-typed conversation (streaming, stop, memory injection); a “Task” panel in each step session and in the dispatcher's conversation lists the task's steps, jumps to any of them, and opens the task's board from the icon in its top-right corner
- Three approval tiers, chosen per task and changeable at any time: fully delegated (no questions — ordinary actions are allowed straight away, high-risk ones still come to you), auto review (executors may ask; the dispatcher decides), manual review (the dispatcher brings it to you)
- Watching over steps: a step with no progress for a while is marked “Possibly stuck” and reported. A troubled step is first judged by the dispatcher — wait, add a word, interrupt and continue, or adjust the plan (up to a set number of times) — and only comes to you when it cannot decide. You can also interrupt, advance, retry, or skip a step at any time, or have the dispatcher re-dispatch. Crashed steps are retried automatically; after an app restart, steps that were executing are marked “Interrupted” and wait for you to advance or retry them
- “Needs your attention”: executors' questions and blocked or stuck steps come to you as a bell badge on the board — click it to land in that task's dispatcher conversation, where the question waits as a card (since v0.10.3; the earlier right-hand sidebar is gone)
- Task batches: once a batch has run, plan the next batch on top of what already happened — dispatcher and executors both carry the earlier results; a cancelled task can be continued this way too
- Artifacts: the files a task wrote, grouped by batch, previewed on the right
- Command-center settings live on the task bar (right after the Board / Chat switch; the “Command Center” card in the plugin center's “Core” tab works too): how long without progress counts as stuck, automatic handling, and defaults for new tasks

### Workspace Update (v0.10.1)
- The whole UI redrawn on one design system as a compact workbench; the title bar merged into the window frame, and the top-left corner rearranged — “Jishu Hub” plus two buttons (collapse sidebar / Settings), with the project folder name moved to the top of the session list
- Make it yours: theme wizard (saved as your own theme), three density levels, a Typography page for font size, scrim color; settings grouped into five sections, with a one-page shortcut list
- Session and task lists: archive, bulk selection, and unfinished tasks can be deleted directly; sessions group into Pinned / Today / Yesterday / This week / Earlier, with “Archived” at the bottom
- Switch agents inside a conversation: it stays the same session, the earlier agent's history folds into a group, and the switch card shows what was handed over; a task step can be redone by a different executor
- Task command center: the plan streams out in a single pass, like an ordinary chat; executors can be unified or picked per step, and every step can be switched to another agent; the chat-tab launch page offers everything the board form does (approval tier, “Execution settings”, multi-select project scope, thinking level); the session header shows the model currently answering
- Session page: git Worktree, long-message folding, external links opened in the side web panel; stopping and steering inside a task session behave exactly as in an ordinary session
- Decision info always visible: the per-turn cost widget by the input box, cache-warming cost in the usage board, retry countdowns, and the “Needs your attention” reminder while minimized to the tray
- Plugin recommendations rebuilt: off by default; when on, matched to a project profile and shown with download counts
- Built-in agent engine upgraded to pi 1.8.0; the engine process renamed `jishu-engine.exe`, so “kill all node” no longer takes it down

### Refinements & Task Mode Rework (v0.10.2)
- Task command center reworked around the dispatcher as the controller: the plan folds into a floating capsule that expands above it; every step is a card showing its executor and model, and small changes (add / edit / reorder / delete a step, swap a step's agent or model) are made right on the card — no re-clicking “execute” afterwards; plan revisions are kept as versions with continuous step numbering; tell the dispatcher to continue, hold, skip or redo a step; when a task finishes, the dispatcher session receives a briefing; plans are no longer capped at six steps, independent steps run in parallel, and task sessions no longer offer the read-only access tier
- On startup the command center no longer runs anything on its own: steps that were executing at shutdown are marked “Interrupted” with a red dot and wait for you to advance or retry them; the “retry after restart” setting is gone
- Model selection simplified: the model picked in the input box is used for this conversation and becomes the default for new ones — the “default model” setting is gone; provider setup is pick a provider → paste the key → Apply; thinking levels follow each model's own capabilities
- Worktree rebuilt as a mode: turning it on no longer creates and locks one tree — the agent creates, switches and removes working trees itself, and in tasks the dispatcher assigns a tree to each step
- Plugin installs visible and self-healing: an “Installing” line with elapsed time and the current stage; installs of the same package are serialized; the bundled extensions are checked at every startup, and a corrupted one is reinstalled
- Session page: a copy button on code blocks; file-change rows carry Review / Open plus a dropdown (open, reveal in Explorer, copy absolute / relative path); export the raw session files or reveal them in Explorer; a tab-bar right-click menu; long user messages open their full text from anywhere on the bubble
- Lists and memory: the session list updates in place; project memory can be added straight from “Memory & Evolution” with a searchable project picker; input drafts survive project switches

### Dispatcher as the Unified Control Hub (v0.10.3)
- The dispatcher assigns executors itself: each step's executor follows “the one you named → what you said before (‘always use X for reviews’) → recommendations from past records → default”; it tags agents as it follows your instructions (view / add / rename / delete them on the agent management page) and records every dispatch for next time. The “unified / per-step” setting is gone — every step simply says “Executor: X”, any step that hasn't started can be switched, and the model stays
- Every exchange between the dispatcher and executors is visible: dispatch, result reports, reviews, rework, blocked, your answers, plan adjustments and next-batch planning each become a card in the dispatcher conversation (collapsed to one grey line, expand to read) and on the board's activity feed; every step card shows its latest exchange, and the board's activity feed grows with its content. The old “the dispatcher's decision / attached a decision” rows are gone
- Things that need your decision come as a question card in the dispatcher conversation; the right-hand “Needs your attention” panel is gone — a badge lights up and clicking it lands in that task's dispatcher conversation
- Later steps can reuse an earlier step's session (same batch or across batches) — still its own step, just no new session; the step card shows “reuses step N's session” and the step “…” menu gains “Clone a step from this one”
- Task list right-click: “Floating window” opens the task's dispatcher conversation in a floating window (“Restore” returns to the command center); “Add to group” (up to 5 groups, shown at the top of the list in creation order, one group per task, rename / delete without touching tasks); “Rename” in place, and a name you set is no longer overwritten by the plan title
- Adjusting a plan mid-run is safer: only changed steps are touched (a running step is never torn down), new steps connect to their dependencies, held steps have a release path, a rejected adjustment goes back to the dispatcher for up to two rounds, and the impact is confirmed before landing; the watchdog tells “still running” from “stuck”, and an interrupted step is “stopped”, not “failed”
- Every completion gets a briefing — also after adding a new batch; the three surfaces (plan card above the conversation, task card top-right, board) share one look: completed batches fold by default, running steps carry a soft breathing dot; a global cap on simultaneous dispatcher requests (4) prevents rate-limit storms, and briefings delivered by Jishu Hub appear live with a “Jishu” badge
- Sessions: switching a project tab shows the list first (one read per switch); a folder you add counts as a project right away, so its tab no longer vanishes after the first conversation; long-conversation navigation measures real heights before jumping and “scroll to bottom” keeps following; compaction keeps its divider; loading draws skeletons shaped like the real layout and startup is one continuous loading page; input drafts now include attachments; a new session inherits the last thinking level you picked
- Plugins: a switched-off extension is really off (old engine processes are recycled on the next send; switched-off packages can't be re-installed from the market, only re-enabled in the plugin center); the to-do panel opens by itself and splits into in-progress / done, with sub-agent to-dos and a right sidebar to watch a sub-agent's output; the plugin market reads Jishu Hub's own registry (Gitee → GitHub → local cache → bundled snapshot) sorted by weekly downloads, with a “Refresh list” button; skill deployment no longer reverts your skill updates or deletes copies you placed yourself
- External links open in the side web panel as an independent browser window with address bar / back / forward / refresh / “open in default browser” — no more “content blocked”; bundled extensions are pinned to versions verified compatible with the engine (checked after install, with a health banner in the plugin center); “Check for updates” stays within the allowed range, and “Uninstall update” restores the bundled version
- Memory, settings & UI: a “Memory trace” block in the conversation-memory panel lists every injection (when, why, which entries), and the injection log names the session and jumps to it; the session header's top-right keeps only three buttons (open project folder — new / open terminal / rename) and moves the rest into a “…” menu; saved themes can be edited and duplicated (rename changes only the display name; name clashes prompt first); the settings sidebar fits 16 items at 1440×900 and its content area is full width; every context-menu item has an icon; section headers keep their action next to the title; the floating window follows the theme and shows the latest line while thinking, plus error / stopped / awaiting-you states
- Deletion safety baseline: recursive deletes go through one gate — only inside declared roots, links are never followed, over a threshold (5,000 files / 512 MiB / depth 64) it asks first, and by default goes to the Recycle Bin (a 14-day hub recycle folder as fallback)

### Memory & Instructions (v0.10.0)
- Two layers of Markdown memory: a global layer (`~/.jishu-hub/memory/`) and a project layer that travels with the project (`<project>/.jishu-hub/memory/`); each layer has an overview as its table of contents, one file per topic for details
- Brought in automatically: the first message of every session carries the table of contents, for every agent; the built-in agent also gets it again once the context crosses a threshold and after compaction — timing and threshold are configurable
- “Memory & Evolution” in the settings page: switch between the global and project layers to browse and edit, with search, import/export, and an injection log
- Personal instructions: a single-page editor for global instructions carried on every turn, with a master switch; every save keeps a history version you can roll back to
- Conversation memory (pinning): select text or right-click a message and choose “Pin to chat memory” — the pin is brought into that session right away, in that session only (the built-in agent gets it again after the context is compacted); open the floating panel from the Capability Hub to see this session's pins, and click “Manage pinned” to edit, add, remove, or convert a pin into project memory
- Project instructions: the “Project instructions” tab of the project page lists each agent's instruction files (`AGENTS.md`, `CLAUDE.md`, …) for viewing and editing; saving creates the file if it does not exist
- `jishu-cli memo`: read and write layered memory from the command line, for scripts and agents

### Session Page, Switches & Window (v0.10.0)
- Command-card folding: long command cards show three lines by default; expand for the full command, and the choice is remembered
- Git branch badge: appears only in git projects — switch, create, or pull; the popover also has the Worktree mode switch for a new conversation (the agent decides which working trees to work in; the main directory untouched); held back while a turn is running in that project
- Tab-bar “+”: switch to an existing project or open a new folder
- Thinking level is per session: changing one session leaves the others alone; each model offers the thinking levels it supports, and a new session starts from that model's own default
- Extensions can be switched off — bundled ones included; a switched-off extension is no longer loaded (only the agent core cannot be switched off)
- Close to tray: the first close asks and can remember the answer (change it later in settings); before quitting, whatever is still running is listed (quit protection)

### Artifacts Center & Session Enhancements (v0.9.6+)
- Artifacts sidebar: session outputs at a glance, type-routed preview, direct artifact references
- Edit & resend: rewrite a past message and resend; unsent messages dismissible
- Agent pre-connect pool: answers from the first keystroke, no cold-start wait

### Multi-Agent Platform
- Plugin-based agent registration and one-click switching
- Currently supports **Claude Code**, **OpenAI Codex**, **Open Code**, **Jishu Self**
- AgentPlugin trait abstraction — ready to onboard the next agent
- Built-in environment detection and one-click agent installation (npm / winget / choco)

### Command Line (v0.6.0)
- `jishu-cli` command-line tool with subcommands for agents, chat, models, plugins, extensions, memory, MCP, skills, and diagnostics
- LLM provider abstraction (OpenAI / Anthropic) with streaming support
- ACP (Agent Communication Protocol) server over stdio JSON-RPC

### In-App Chat
- Talk to AI agents directly inside Hub, no terminal required
- Send any file type as attachments (images, documents, code, etc.)
- Project-local files detected automatically — referenced by path, not copied
- Three ways to add files: paste, drag-and-drop, or file picker
- Streaming output with real-time Markdown rendering
- Floating window (picture-in-picture): watch a session's output live while working on another — ideal for parallel tasks
- Context usage ring: see context consumption next to the model selector; click for details or to compact right away

### Session Management
- Browse all sessions grouped by project
- Full-text content search across sessions in the current project — instantly locate any conversation
- Custom session naming for easy identification
- Resume sessions in terminal with one click

### Project Management
- Auto-discovers all projects across agents
- Shows session count and last active time
- Add projects via folder picker (including uninitialized projects)
- Default workspace: start chatting without picking a project — each session gets its own subdirectory, so throwaway tasks never land in your code repos; if the last project is gone at startup, you land here

### Configuration
- Visual forms for agent settings
- Model selection, access permissions, plugin toggles
- Built-in channels for popular providers (Zhipu AI, Alibaba Bailian, Kimi, DeepSeek, …) — paste an API key and go; custom channels supported
- Behavior templates (daily development / deep work / quick Q&A) applied in one click, or save your current config as your own template
- Auto-backup with one-click restore

### Custom Commands
- Create and manage custom slash commands
- Execute commands directly from the UI

### Personalization
- Three themes: Light / Colorful / Dark (dark by default), plus theme plugins
- Theme wizard: accent, tint, and light/dark — saved as your own theme; three density levels; scrim color
- Font size lives in Settings → Typography (UI and chat content separately)
- Bilingual support (Chinese & English), auto-detects system language

## Roadmap

See [ROADMAP.md](./ROADMAP.md) for direction and cadence (Now / Next / Later).

## Join the Beta

- After trying it out, share feedback via [Gitee Issues](https://gitee.com/wangzwa/jishu-hub/issues) / [GitHub Issues](https://github.com/wang5766171/jishu-hub/issues) — feature ideas, UX problems, and compatibility reports are all welcome
- Look for the "Feature Roadmap" and "Feedback" issues (titles prefixed with 📌) for ongoing discussions

## Contributing

Contributions are welcome! Whether it's code, bug reports, or feature suggestions.

1. Fork the repository
2. Create your feature branch (`git checkout -b feature/amazing-feature`)
3. Commit your changes (`git commit -m 'Add amazing feature'`)
4. Push to the branch (`git push origin feature/amazing-feature`)
5. Open a Pull Request

<details>
<summary><strong>Local Development</strong></summary>

### Prerequisites

| Tool | Min Version | Purpose |
|------|-------------|---------|
| [Node.js](https://nodejs.org/) | 24+ | Frontend build, tests & bundled engine packaging |
| [Rust](https://rustup.rs/) | 1.89+ | Backend compile (the minimum required by the dependencies locked in `Cargo.lock`) |
| [Git](https://git-scm.com/) | Latest | Cloning the repository with its submodules |
| [VS Build Tools 2022](https://visualstudio.microsoft.com/visual-cpp-build-tools/) | Latest | Windows C++ toolchain |

### Build & Run

```bash
git clone --recursive https://github.com/wang5766171/jishu-hub.git   # --recursive: also checks out third_party/pi
cd jishu-hub
npm install

# First run only — the Rust build script refuses to build until these exist:
(cd third_party/pi && npm install && npm run build)   # build the bundled engine (its build output is not committed)
node scripts/pack-pi.mjs                              # produces third_party/pi-runtime.zip
mkdir -p src-tauri/target/release && touch "src-tauri/target/release/jishu-cli-$(rustc -vV | tr -d '\r' | sed -n 's/^host: //p').exe"   # placeholder for the command-line sidecar

npm run tauri dev
```

> The empty `jishu-cli-<target triple>.exe` is a placeholder that lets the build pass (the same trick CI uses). To use the `jishu` command-line features in dev, build the real binary (`cargo build --release --bin jishu-cli --features cli --manifest-path src-tauri/Cargo.toml`) and copy `src-tauri/target/release/jishu-cli.exe` over it. To produce the installer, run `npm run build`: it packages the bundled engine, builds the command-line program and the frontend, and then builds the installer. It does **not** build the engine itself — the first step above (`npm run build` inside `third_party/pi`) has to be done once beforehand.

</details>

<details>
<summary><strong>Tech Stack</strong></summary>

| Layer | Technology |
|-------|-----------|
| Desktop Framework | [Tauri v2](https://v2.tauri.app/) |
| Frontend | [React 19](https://react.dev/) + [TypeScript](https://www.typescriptlang.org/) |
| UI | [shadcn/ui](https://ui.shadcn.com/) + [Tailwind CSS v4](https://tailwindcss.com/) |
| Backend | [Rust](https://www.rust-lang.org/) |
| i18n | [i18next](https://www.i18next.com/) |

</details>

<details>
<summary><strong>Data Locations</strong></summary>

| Path | Description |
|------|-------------|
| `~/.jishu-hub/` | Hub metadata (agents, session names, presets, state) |
| `~/.jishu-hub/command-center.db` | Task command center archive (tasks, steps, timeline) |
| `~/.jishu-hub/memory/` | Global-layer memory and personalized instructions (Markdown) |
| `<project>/.jishu-hub/memory/` | Project-layer memory (Markdown, travels with the project) |
| `~/.jishu-agent/agent/models.json` | Model presets for the built-in agent |
| `~/.claude/` | Claude Code agent data |
| `~/.codex/` | Codex agent data |
| `~/.jishu-agent/` | Jishu Self agent data (sessions, model config, extensions) |

</details>

## License

[MIT](LICENSE) © 2026 wang5766171
