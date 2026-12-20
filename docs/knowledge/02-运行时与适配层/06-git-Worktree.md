# git Worktree（会话与任务两层的工作树）

> 讲清「Worktree」在当前代码里的实际样子：git 的事（建 / 列 / 删 / 藏、名字与归属）归哪一层，会话的 Worktree 模式怎么开、智能体经工具怎么建树换树，任务的 Worktree 模式怎么给每一步定树、备树、收场清树。

git 工作树在 hub 里有两种用法，共用同一套 git 本体（`src-tauri/src/git_worktree.rs`）：

- **会话的 Worktree 模式**：git 分支浮层最下面那一栏。新对话上拨开开关只是记下模式，**起手不建树**——对话从项目主目录里跑；建几棵、什么时候换，由智能体经随包扩展注册的工作树工具（`jishu_worktree`）定。
- **任务的 Worktree 模式**：建任务时勾选。方案落地时给每一步定树，第一次派发前备树，任务收场 / 安排下一批时清已合并且干净的树。机制细节见《04-任务指挥台》的《01-任务指挥台现状》，git 本体两层共用。

分工是硬边界：git 的事归 `src-tauri/src/git_worktree.rs`，会话记录的事（在不在、怎么离开、怎么进树）归各家智能体的 `WorktreeSessionAdapter`（`src-tauri/src/agent/traits.rs`），命令编排归 `src-tauri/src/commands/git_worktree.rs`，任务侧的档案工作归 `src-tauri/src/command_center/step_worktree.rs`，pi 一头的落点在 `src-tauri/src/agent/jishu_self/pi_worktree.rs`。只有声明了 `AgentCapabilities::WORKTREE_SESSION` 能力位（`src-tauri/src/agent/capability.rs`）的智能体才有会话那一栏，共享层不按智能体身份分支。

## git 本体：建在哪、怎么建、怎么认

- **位置**：`<项目>/.jishu-hub/worktrees/` 下（`managed_root`）。主目录一个文件不动。
- **指名建树**（`add_named`）：目录和分支都用给定的名字、从给定的基点拉——任务步骤备树和会话工具建树都走它。路径已经在且确实是本仓库的工作树 → 原样返回（重派、恢复、重试复用同一棵）；同名分支在而目录不在（上一轮备的树被收掉过）→ 检出既有分支重建，树上留着上一轮的提交；并发的同名备树谁先建成都算数，输的那个复用赢的那个的树。目录在但不是本仓库的工作树 → 报错。
- **撞名判定**：按文件系统和 rev-parse 的退出码判（`branch_exists`），不认 git 的原话——git 的输出语言随用户环境变，原话只进错误说明。
- **列出**：`list_managed` 只列那个目录下、公共目录和主仓库相同的子目录，按目录创建先后排；放在那里但不是本仓库工作树的东西不列——列出来的才可能被 hub 删，别人的东西不碰。放工作树的目录不存在时一个 git 进程都不起，直接回空。`describe` 读一棵树的分支（游离 HEAD 是 `None`）。
- **从主目录的 git 状态里藏起来**：`ensure_excluded` 把 `/.jishu-hub/worktrees/` 写进 `.git/info/exclude`（不改用户的 `.gitignore`；有前导斜杠 = 只管仓库根下这一层），幂等。读 exclude 失败不当空文件：只有文件不存在才当「空的」，别的读错误（最常见的是非 UTF-8）原样报错、一个字节不动。
- **判脏与删除**：`is_dirty` 与 git 自己删工作树前的检查同一条命令；`remove` 不加强制——只删检出目录，分支和它上面的提交都留着。里面有没提交 / 没跟踪的东西时回 `[worktree_dirty]` 前缀的结构化错误、原样留着；目录不在了、或已经不是能用的工作树（`.git` 链接被删、被 prune）算删掉，判据一律按退出码 / 文件系统。
- **集成分支的读法**：`current_branch`（游离 HEAD → `None`）、`head_commit`（此刻检出的提交）、`branch_merged`（一条分支有没有并进另一条，任务清树的「已合并」判据）。
- **路径判定**：`is_managed_path`（形如 `<…>/.jishu-hub/worktrees/<名字>`）、`is_managed_under`（是不是**这个项目**里建的）、`project_of_managed`（工作树折回所属项目）；路径比较一律走 `path_key` / `same_path`（斜杠、结尾斜杠不算差别，Windows 下大小写也不算）。

## 会话名下的树靠名字认，不设登记表

hub 不维护「会话 → 工作树」的登记表，三样事各有出处：

| 问题 | 答案出处 |
| --- | --- |
| 有哪些工作树 | 项目目录下 `.jishu-hub/worktrees/` 里、且确实是本仓库工作树的子目录（`list_managed`） |
| 某个会话用哪个工作树 | 先问 hub 侧记的换树目的地（`session_worktrees`），再问它自己的会话记录（记录里记着的工作目录） |
| 哪些树是「这个会话名下的」 | 靠名字：工具建树的默认名 `wt-<会话短号>-<序号>`（`session_short_id` / `session_tree_prefix` / `next_default_tree_name`），给名字也带上会话前缀（`sanitize_tree_name` 收进目录名该有的字符）——谁的树归谁（`trees_of_session`） |

## 会话的 Worktree 模式（hub 侧状态）

`src-tauri/src/session_worktrees.rs`，按会话号记在 hub 数据目录的 `session-worktrees.json`（语义与 session-models.json 同款：缺失 / 损坏 → 空表，写入原子，条目随会话删除不主动清理）：

- **模式开着**（`mode`）：开了模式的会话才有一切后续——每回合的告知、引擎进程的两个标记都从它来。关模式连换树目的地一起清。
- **换树目的地**（`tree`）：智能体经工具「进入」一棵树时记下的。本回合还在原目录里跑（引擎不动），下一次发送按它算工作目录。引擎在新树里重新落会话头之后，会话记录自己也指向那棵树，这一条成了冗余备份（树被清理时 `forget_tree` 一并清）。
- **「从哪条分支拉的」**（`base` / `bases`）：建树 / 进树时记下（告知话术要说；pi 的会话头只记 cwd，树本身又没有登记表）。
- **一次性意图**（进程内）：新对话页上的开关按（智能体，项目）记在 `ARMED_NEXT`；第一句话发出去的时候由发送入口取走、落到会话号下（还没会话号先记临时号，真实号解析出来 `rename_session` 跟着换名）；没发出去放回去。进程重启丢掉它。

模式的开与关：`git_worktree_mode` 命令——新对话拨开关只记 / 撤意图，不建树；已有的会话不能中途开（回 `[worktree_started]`），把模式关掉只是不再按模式对待（「停用并清理」才删树）。

## 每回合的告知

开了模式的会话**每一回合**都在用户消息后面追加一段告知（`chat.rs` 的 `worktree_notice_block` / `append_worktree_notice`，正文 `resources/prompts/worktree-turn-notice.md`，标记对 `<JISHU-WORKTREE-NOTICE>` 在 `internal_prompts.rs`、回放走同一条剥离链）——模式已开、此刻在哪（主目录还是哪棵树、哪条分支、从哪拉的）、怎么换、做完合回哪条分支。有工作树会话角色的智能体那段指 `jishu_worktree` 工具，但随包扩展「工作树工具」被关掉时按命令行的约定说（第三方本来就走命令行）。git 读不出分支时只说模式开着那一句，不编。

回合进行中插进来的话（steer）进的是还在旧目录里跑的那个引擎：告知按引擎此刻真实的目录（会话记录）说，换树的目的地只作为「下一回合起在工作树 X」多带一句（`{{#switching}}`），免得智能体这一句就照着目的地改目录。

## 智能体的工具：建 / 列 / 进 / 删

随包扩展 `src-tauri/resources/extensions/jishu-worktree.ts` 注册 `jishu_worktree`（工具名常量 `WORKTREE_TOOL`）。只在 hub 打了 `JISHU_WORKTREE_TOOL=1` 标记的进程里注册（`agent_runtime.rs` 的 `hub_context_envs` 只给开了模式的会话带）——别的进程里文件什么都不做，旧版 hub 的会话看不到调不通的工具。调用经 hub_invoke 桥的 `worktree_action` 命令（`pi_rpc_runtime/hub_invoke.rs` 的 `answer_worktree_action`）落到 `commands/git_worktree.rs` 的 `worktree_tool_action`：

- **create**：起名（默认 `wt-<短号>-<最小空号>`，给了名字也带会话前缀）、选基点（默认主目录当前 HEAD）。先把目录从 git 状态里藏起来再建；建完不进——「进入」是另一个动作。
- **list**：这个会话名下的一组树，一行一棵（路径、分支、谁在用、脏不脏）。
- **enter**：记下目的地。本回合还在原目录，**下一回合起**命令才在新树里跑——回话里写明，本轮就要在树里干活的命令前面带 `cd <树>`。
- **delete**：删一棵；脏则拒绝，有回合在里面跑则等它结束。

两道闸：扩展开关关了（`is_bundled_extension_enabled("hub-ext.worktree-tool")`）桥上直接拒；模式没开（`refuse_when_mode_off`）工具入口拒——模式关了以后还活着的旧引擎里工具还在，不能再经它建树 / 进树。

## 「进入」下一回合生效

引擎进程的工作目录在启动命令里定死，中途换不了，所以「进入」拆成两半：

1. 工具记下目的地（hub 侧小文件），本回合照旧。
2. 下一次发送，`chat.rs` 的 `session_worktree_dir` 先问目的地（`tree_override`）再问会话记录——启动签名随之漂移，发送入口现成的「漂移回收」把旧进程收掉、按新目录重拉；带 heal 的那一问趁引擎收场后没人写会话头，顺手把记录里的工作目录改成目的地（`enter_worktree_session`，改的是会话头首行），从此记录自己指着它。

记录说它在树里、目录已经不在了（有人在终端里删了）：heal 位为真、且引擎不在跑时让它回到主目录（改记录放阻塞线程池）；引擎还在的时候不动——等它被回收、重拉的时候再改。漂移签名按这个会话此刻的工作目录算（`current_spawn_signature` 带上工作树那一段），否则树里的会话每一句都会被误判成「配置变了」而重拉进程。

## 会话记录与引擎落点（pi 一头）

- **会话头记 cwd**：pi 的会话记录首行记着这个会话的工作目录，每次拉起都照它跑。`WorktreeSessionAdapter` 在 `pi_worktree.rs` 的实现据此作答：`session_worktree_in_root` 只读这一个会话的文件首行，`cwd` 是 hub 建的那种路径形状才算（用户自己在别处建的工作树里跑出来的会话不算——那在 hub 眼里是另一个项目）；`sessions_in_worktrees_in_dir` 扫项目的会话目录，从它分叉出来的会话记的是同一个目录，一样算「用着这个工作树」（`sessions_using`）。
- **离开 / 进树都只改首行**：`retarget_session_cwd` 把 `cwd` 改回项目目录、`enter_worktree_session` 改成树——只有首行变、且只变这一个字段，后面每一行原样照抄；改之前留一份整份备份 `<会话文件>.worktree-bak`（`backup_path`），改写成功即删，删会话时备份也跟着删。
- **会话文件照旧放在项目的会话目录下**：进程在树里跑时，`worktree_command` 给启动命令追加 `--session-dir` 指回项目的会话目录；`pi_session.rs` 的 `project_path_of_dir` 反过来把树路径折回所属的项目（`project_of_managed`），项目列表里不会多出一个「工作树目录」。
- **子代理的树放在 hub 数据目录下**：开了模式的会话派子代理时，`hub_context_envs` 另带 `PI_SUBAGENTS_WORKTREE_DIR` 指到 `<hub 数据目录>/worktrees/`，pi-subagents 把树建在那下面（`pi-worktree-<runId>-<序号>`，分支带 `pi-subagents/` 前缀，跑完默认留着）。第二层目录名不由 hub 定（在主目录派的那层是仓库目录名，在树里派的那层是树的目录名），所以按项目的 `git worktree list` 认（`subagent_trees`）：路径在那个根目录下、叶子以 `pi-worktree-` 开头的都算。列进浮层给人看；hub 不清理它们，删也不经 hub。

## 徽标与前端那一栏

前端在 `src/features/git-branch/`。徽标 `GitBranchBadge` 先问「这个会话在不在工作树里」（`useGitWorktree`，数据层按「项目 + 智能体 + 会话」共享缓存、读失败按「还没有答案」处理）；在的话分支的四个调用（读 / 切 / 建 / 拉）都带 `worktreePath` 去 git 里问（`api.ts`）。

那一栏本体 `GitWorktreeRow`：新对话是一个「Worktree 模式」开关（`isExistingSession` 分新对话 / 已有会话）；已有的会话在模式里时，列出它名下的一组树——一行一棵（相对项目根的路径 `displayWorktreePath`、分支、「谁在用」`used_by`：本会话 / 别的会话 / 没人用 / 子代理、脏不脏），每行「清理」，底下「停用并清理」整组收拾。后端命令 `git_worktree_info` / `git_worktree_mode` / `git_worktree_enter` / `git_worktree_remove_tree` / `git_worktree_remove`：不是 git 项目、或这家智能体不支持时 `info` 回 `None`，界面不画这一栏；放工作树的目录（hub 的和子代理的）都不存在时这一问走快路径直接回空答案。

## 停用并清理

编排本体 `remove_worktree_targets`，顺序是固定的：

1. **先查脏再动引擎**：要收拾的每棵树里有没提交 / 没跟踪的东西就进 `kept`（`[worktree_dirty]` 前缀）、引擎的退出一次都不调——先停引擎再查脏的话，查完是脏引擎已经白停了。
2. **叫引擎退出**：用着干净的那些树的会话（`chat::stop_session_engine`），限时内没退干净就整体不动、让人稍后再试。
3. **改记录回主目录**：`release_sessions` 逐个调 `release_worktree_session`，有一条改不了就停在那里报错。
4. **删树**：删到一半被占着之类删不掉的，会话照旧回主目录，树留在 `kept` 里说明原因（`GitWorktreeKept`）；每删一棵顺手 `forget_tree` 清掉指向它的目的地。

收拾范围：「清理一棵」只收拾那一棵；「停用并清理」按整组算——名字带会话短号的那些加上此刻正在用的这一棵，模式最后关掉。**闸门按树**（`refuse_while_running_in_tree`）：删一棵树只看「这棵树里有没有回合在跑」（按 `session_worktree_dir` 算，「进入」记下的目的地也算——别把人家下一回合就要搬进去的树拆了），别的树在跑、主目录里的回合都不拦；「停用并清理」里有回合正在跑的那棵不动也不删、其余照做。结构化错误带稳定前缀（`[worktree_dirty]` / `[worktree_started]` / `[worktree_unsupported]`），前端按前缀换成界面语言的说明。

## 锚点表

| 主题 | 文件 | 符号 | 说明 |
|---|---|---|---|
| 工作树 git 本体 | `src-tauri/src/git_worktree.rs` | `GitWorktree`、`managed_root`、`list_managed`、`describe`、`add_named`、`branch_exists`、`current_branch`、`head_commit`、`branch_merged`、`remove`、`is_dirty`、`ensure_excluded`、`path_key`、`same_path`、`is_managed_path`、`is_managed_under`、`project_of_managed`、`session_short_id`、`session_tree_prefix`、`trees_of_session`、`tree_name_of`、`next_default_tree_name`、`sanitize_tree_name`、`subagent_trees`、`SessionWorktree`、`session_worktree`、`sessions_using`、`release_sessions`、`role_of` | 建 / 列 / 删 / 藏、指名建树与复用、名字归属、子代理的树、会话与工作树关系的判定 |
| 模式状态 | `src-tauri/src/session_worktrees.rs` | `mode_on`、`set_mode`、`tree_override`、`tree_with_base`、`set_tree_with_base`、`set_tree_base`、`tree_base_of`、`forget_tree`、`rename_session`、`arm_next_session`、`disarm_next_session`、`next_session_armed`、`take_next_session_armed` | hub 数据目录 session-worktrees.json 的读写：模式、换树目的地、从哪拉的、一次性意图 |
| 工作树命令 | `src-tauri/src/commands/git_worktree.rs` | `git_worktree_info`、`git_worktree_mode`、`git_worktree_enter`、`git_worktree_remove_tree`、`git_worktree_remove`、`remove_worktree_targets`、`refuse_while_running_in_tree`、`GitWorktreeInfo`、`GitWorktreeTree`、`GitWorktreeKept`、`GitWorktreeRemoveResult`、`is_new_conversation` | 浮层那一栏的命令、停用编排（先查脏再停引擎）、按树的闸门 |
| 工具入口 | `src-tauri/src/commands/git_worktree.rs` | `worktree_tool_action`、`refuse_when_mode_off`、`validate_managed_tree` | 建 / 列 / 进 / 删四个动作与「模式没开就拒绝」 |
| 会话角色契约 | `src-tauri/src/agent/traits.rs` | `WorktreeSessionAdapter`、`WorktreeSession`、`as_worktree_sessions`、`enter_worktree_session`、`worktree_command` | 会话在不在工作树、怎么离开、怎么进树，只有智能体自己知道；共享层只经角色访问器拿 |
| 能力位 | `src-tauri/src/agent/capability.rs` | `AgentCapabilities`、`WORKTREE_SESSION` | 声明了这个能力位的智能体才有这一栏、才会被带进工作树 |
| pi 侧落点 | `src-tauri/src/agent/jishu_self/pi_worktree.rs` | `session_worktree_in_root`、`sessions_in_worktrees_in_dir`、`retarget_session_cwd`、`enter_worktree_session`、`backup_path`、`worktree_command` | 读会话头的 `cwd` 作答、改首行离开 / 进树、`--session-dir` 指回项目会话目录 |
| 会话文件头 | `src-tauri/src/agent/jishu_self/pi_session.rs` | `read_session_header`、`find_pi_session_file_in_agent_dir`、`pi_session_dir_for_home`、`delete_pi_session_in_dir`、`project_path_of_dir` | 会话头只读首行、按会话号找文件、删会话连带备份、工作树路径折回所属项目 |
| 发送接线 | `src-tauri/src/chat.rs` | `send_message`、`send_message_as`、`send_turn`、`session_worktree_dir`、`worktree_notice_block`、`append_worktree_notice`、`current_spawn_signature`、`running_turn_sessions` | 新对话取走模式意图、每回合的告知、目的地先答 + 漂移回收换树、按树闸门问「谁在跑」 |
| 回合准备 | `src-tauri/src/agent_runtime.rs` | `prepare_gui_turn`、`AgentTurnRequest`、`hub_context_envs` | `worktree_path` 过能力位后换进程工作目录、调 `worktree_command`；开了模式的进程带 `JISHU_WORKTREE_TOOL` 与 `PI_SUBAGENTS_WORKTREE_DIR` |
| hub_invoke 桥 | `src-tauri/src/pi_rpc_runtime/hub_invoke.rs` | `handle_hub_invoke`、`answer_worktree_action` | 扩展的 `worktree_action` 命令直执行（扩展开关的闸在这里） |
| 每回合告知话术 | `src-tauri/resources/prompts/worktree-turn-notice.md` | — | 模式已开、此刻在哪、怎么换；`internal_prompts.rs` 的 `WORKTREE_NOTICE_OPEN` / `WORKTREE_NOTICE_CLOSE` / `PROMPT_WORKTREE_TURN_NOTICE` 与工具回话 `PROMPT_WORKTREE_TOOL_CREATED` 等 |
| 工具扩展 | `src-tauri/resources/extensions/jishu-worktree.ts` | `WORKTREE_TOOL`、`WORKTREE_TOOL_ENV` | `jishu_worktree` 工具；只在带 `JISHU_WORKTREE_TOOL=1` 的进程里注册 |
| 分支徽标 | `src/features/git-branch/git-branch-badge.tsx` | `GitBranchBadge` | 先问在不在工作树再画徽标；分支四调用带 `worktreePath` |
| 那一栏本体 | `src/features/git-branch/git-worktree-row.tsx` | `GitWorktreeRow`、`displayWorktreePath`、`isExistingSession` | 开关 / 一组树一行一棵 / 停用并清理 |
| 数据层 | `src/features/git-branch/use-git-worktree.ts` | `useGitWorktree`、`refreshGitWorktree` | 按键共享的结果缓存与重问时机；读失败当「还没有答案」 |
| 命令封装 | `src/features/git-branch/api.ts` | `fetchGitWorktreeInfo`、`setGitWorktreeMode`、`enterGitWorktree`、`removeGitWorktreeTree`、`removeGitWorktree`、`fetchGitBranchInfo`、`switchGitBranch`、`createGitBranch`、`pullGitBranch` | 工作树命令与带 `worktreePath` 的分支命令封装 |
| 切分支的闸 | `src-tauri/src/commands/git_branch.rs` | `refuse_while_running`、`run_git`、`SWITCH_TIMEOUT` | git 调用口径与超时，与切分支共用 |
