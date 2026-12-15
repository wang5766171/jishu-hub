# git Worktree（会话级工作树）

> 讲清「Worktree」在当前代码里的实际样子：git 分支浮层最下面那一栏、工作树建在哪怎么命名、新对话怎么认领、会话和工作树的归属记在哪、引擎怎么被放进工作树、徽标怎么判断、清理怎么判脏，以及备份与 `.git/info/exclude` 的来去。

打开开关后，这个对话里的命令在一个独立的 git 工作树里跑，主目录不动；「停用并清理」时工作树里有没提交的改动就不删。分工是硬边界：git 的事（建 / 列 / 删 / 藏）归 `src-tauri/src/git_worktree.rs`，会话记录的事（在不在、怎么离开）归各家智能体的 `WorktreeSessionAdapter`（`src-tauri/src/agent/traits.rs`），命令编排归 `src-tauri/src/commands/git_worktree.rs`，pi 一头的落点在 `src-tauri/src/agent/jishu_self/pi_worktree.rs`。只有声明了 `AgentCapabilities::WORKTREE_SESSION` 能力位（`src-tauri/src/agent/capability.rs`）的智能体才有这一栏，共享层不按智能体身份分支。

## 不设登记表：三个问题各有出处

hub 不维护「会话 → 工作树」的登记表，两头现问现得：

| 问题 | 答案出处 |
| --- | --- |
| 有哪些工作树 | 项目目录下 `.jishu-hub/worktrees/` 里、且确实是本仓库工作树的子目录（`list_managed`） |
| 某个会话用哪个工作树 | 它自己的会话记录（记录里记着的工作目录） |
| 哪个工作树还没人用 | 没有任何会话记录指向它的（`standbys`，问 `sessions_in_worktrees`） |

hub 自己只记一样进程内的东西：新对话第一句发出、到会话记录落盘之间那几秒的领用记录（见下）。程序一重启它就没了，也该没了——那时问会话记录就知道。

## 工作树建在哪、怎么建

- **位置与命名**：`<项目>/.jishu-hub/worktrees/` 下（`managed_root`），目录名 `wt-` 加时间戳和随机后缀（`fresh_name`），同名新分支从当前 HEAD 拉（`add`），主目录一个文件不动。
- **撞名重试**：分支或目录已经在，按文件系统和 rev-parse 的退出码判（`branch_exists`）、不认 git 的原话（git 的输出语言随用户环境变，原话只进错误说明），换名重试有次数上限（`ADD_ATTEMPTS`）；全撞满回一句人话。别的原因（空仓库之类）原样报。
- **列出**：`list_managed` 只列那个目录下、公共目录和主仓库相同的子目录，按目录创建先后排；放在那里但不是本仓库工作树的东西不列——列出来的才可能被 hub 删，别人的东西不碰。绝大多数项目从没建过：放工作树的目录都不存在时一个 git 进程都不起，直接回空。
- **从主目录的 git 状态里藏起来**：`ensure_excluded` 把 `/.jishu-hub/worktrees/` 这一行写进 `.git/info/exclude`（不改用户的 `.gitignore`；有前导斜杠 = 只管仓库根下这一层），幂等——已有这一行就什么都不写。读 exclude 失败不当空文件：只有文件不存在才当「空的」，别的读错误（最常见的是非 UTF-8）原样报错、一个字节不动，用户的忽略规则不能被整份覆盖。开关打开时先写这一行再建工作树。

## 谁认领：没人用的工作树与领用记录

- **「下一个新对话」的落脚点**：没人用的工作树里最新的那一个（`standby`）。开关打开时（`git_worktree_add`）先看有没有现成没人用的，有就用它，没有才新建。
- **领用记录**（进程内一份，`claim_standby`）：挑哪个、记下来在同一次持锁里完成——git 的活儿在锁外做、持锁不做 IO，两个新对话并发来领时，后拿锁的看得见先拿锁的记录，不会再挤进同一个。领用有时限（`claim_ttl`）：过了还没有会话记录指向它，说明那句话没发成，别一直占着。
- **跟着会话身份走**：领的时候记的是新对话的临时号（还没有会话号时领到了，才提前定一个），真实会话号解析出来之后换成真实号（`follow_claim_identity`，`chat::send_turn` 的会话解析回调里，和进程表、工具集那些搬家是同一批）。
- **归还与作废**：话没发出去放回去（`release_claim`，下一个新对话还能用）；工作树被收拾掉时记录一并作废（`forget_claim`）。

## 会话和工作树的归属（pi 一头）

pi 的会话记录首行（会话头）记着这个会话的工作目录 `cwd`，每次拉起都照它跑；进程的工作目录只是「记录里没有」时的默认值。`WorktreeSessionAdapter` 在 `pi_worktree.rs` 的实现据此作答：

- **在不在**：`session_worktree_in_root` 只读这一个会话的文件首行（`read_session_header`），`cwd` 是 hub 建的那种路径形状（`is_managed_path`：`<…>/.jishu-hub/worktrees/<名字>`）才算；用户自己在别处建的工作树里跑出来的会话不算——那在 hub 眼里是另一个项目。发送入口每次发消息都问这一下，所以只读这一个文件、不扫全项目。
- **有哪些在用**：`sessions_in_worktrees_in_dir` 扫项目的会话目录（`sessions_in_worktrees` 按项目给全量）；从它分叉出来的会话记的是同一个目录，一样算「用着这个工作树」（`sessions_using`）。
- **离开**：`retarget_session_cwd` 把会话头里的 `cwd` 改回项目目录——只有首行变、且只变这一个字段，后面每一行原样照抄；改之前留一份整份备份 `<会话文件>.worktree-bak`（`backup_path`），改写成功即删（备份是改写这一下的保险，成功了使命就完了——留着它，用户删掉的对话在磁盘上永远还有一份），删会话时备份也跟着删（`pi_session.rs` 的 `delete_pi_session_in_dir`）。
- **会话文件照旧放在项目的会话目录下**：进程在工作树里跑时，`worktree_command` 给启动命令追加 `--session-dir` 指回项目的会话目录（按 home 拼，`pi_session_dir_for_home`）——不指的话 pi 按工作目录另开一个目录，这条会话就从项目的列表里消失了。`pi_session.rs` 的 `project_path_of_dir` 反过来认这件事：会话目录算哪个项目时取会话头里最早的工作目录，是工作树路径就折回所属的项目（`project_of_managed`），不然项目列表里会多出一个「工作树目录」。

## 引擎怎么被放进工作树

- **新对话**：发送入口 `chat.rs` 的 `send_message` 在发话前调 `claim_for_new_session` 领一个没人用的工作树（只有界面发话这条路领；引擎拉起的回合走 `send_message_as`、不带工作树），领到后作为 `new_session_worktree` 传进回合本体 `send_turn`；话没发出去由 `send_message` 归还领用记录。
- **回合本体**：`agent_runtime.rs` 的 `prepare_gui_turn` 里，`AgentTurnRequest.worktree_path` 只对声明了 `WORKTREE_SESSION` 能力位的智能体、长连接通道生效：启动命令交给 `role.worktree_command` 调整，进程的工作目录换成工作树。项目归属、上下文环境变量（JISHU_PROJECT_PATH）照旧按项目目录——工作树是「在哪儿干活」，不是另一个项目。
- **已有的会话**：每次发送问它自己的记录（`chat.rs` 的 `session_worktree_dir`），在工作树里就接着在工作树里跑。记录指向的工作树已经不在了（有人在终端里删了）：`heal` 位为真、且这个会话的引擎此刻不在跑时，顺手让它回到主目录（改记录放阻塞线程池）；引擎还在的时候不动——等它被回收、重拉的时候再改。
- **漂移检测跟着算**：启动签名的比对要按这个会话此刻的工作目录算（`current_spawn_signature` 带上工作树那一段），否则工作树里的会话每一句都会被误判成「配置变了」而重拉进程。

## 徽标与前端那一栏

前端在 `src/features/git-branch/`。徽标 `GitBranchBadge` 先问「这个会话在不在工作树里」（`useGitWorktree`）：

- **数据层**（`use-git-worktree.ts`）：结果按「项目 + 智能体 + 会话」在模块级共享，同一会话的几个标签看到同一份；首次挂载、换会话或智能体、浮层打开、开关操作之后重问；同一个键同时只跑一个请求；读失败按「还没有答案」处理——徽标等有了答案再画，不然工作树里的会话会先闪一下主目录的分支。
- **会话头还没落盘时**：后端按领用记录答（`git_worktree.rs` 的 `session_worktree` 在记录缺席时的兜底 `claimed_worktree_for`——hub 知道自己刚把进程放进了哪个工作树，别急着下「不在」的结论；有时限，且路径不是本项目里建的那种、或目录已不在都照主目录算）。
- **在的话**：分支的四个调用（读 / 切 / 建 / 拉）都带 `worktreePath` 去 git 里问，切换 / 新建 / 拉取也在工作树里做（`api.ts`）；新对话已打开开关时备好的那一个（`pending`）也算——开关一打开，这个对话的命令就在工作树里跑了，徽标和切换 / 新建 / 拉取都该对着工作树。

那一栏本体 `GitWorktreeRow` 三种样子：没在用（新对话）是一个开关「本次使用 Worktree」；在用或已备好，显示工作树路径（相对项目根显示，`displayWorktreePath`）和分支（游离 HEAD 写「游离」），按钮「停用并清理」；已有的会话本来就不在工作树里，开关灰着——它的记录里记着项目目录，开始了的对话不能改用（后端回 `[worktree_started]` 前缀）。回合进行中、本项目里有回合在跑、正在操作时开关和清理都置灰（与切分支同一处 `locked`）。后端命令 `git_worktree_info` / `git_worktree_add` / `git_worktree_remove`：不是 git 项目、或这家智能体不支持时 `info` 回 `None`，界面不画这一栏；绝大多数项目从没建过工作树时，放工作树的目录不存在，这一问也走快路径直接回空答案。

## 停用并清理

编排本体 `remove_worktree_targets`（命令壳 `git_worktree_remove`），顺序是固定的：

1. **先查脏再动引擎**：要收拾的每个工作树里有没提交 / 没跟踪的东西（`is_dirty`，与 git 自己删工作树前的检查同一条命令）就回 `[worktree_dirty]`，引擎的退出一次都不调——先停引擎再查脏的话，查完是脏引擎已经白停了，这个会话下一句话要冷启动。
2. **叫引擎退出**：用着这些工作树的会话（`chat::stop_session_engine`），限时内没退干净就整体不动、让人稍后再试——Windows 上进程占着目录 git 删不掉，引擎还在写记录的时候也不能改它的记录。
3. **改记录回主目录**：`release_sessions` 逐个调 `release_worktree_session`，有一条改不了就停在那里报错，已经改好的那几条留在主目录，不妨碍再试一次。
4. **删工作树**：`remove` 不加强制——只删检出目录，分支和它上面的提交都留着；目录已不在、或已经不是能用的工作树（`.git` 链接被删、被 prune）算删掉，判据一律按退出码 / 文件系统，不认 git 的原话。查状态和删之间有人改了文件 git 也会拒——再查一遍，真有改动按「有改动没删」报。删到一半被别的程序占着之类删不掉的，会话照旧回到主目录，工作树留在结果的 `kept` 里说明原因（`GitWorktreeKept`）。

收拾范围：新对话的停用收拾全部没人用的工作树；已有的会话只收拾它脚下的那一个（连同分叉出来、记录也指向同一个的）；会话记录指向别的项目的工作树不在这里碰。两条硬规矩与切分支同一处：项目里有回合在跑不动（`refuse_while_running`）；结构化错误都带稳定前缀（`[worktree_dirty]` / `[worktree_started]` / `[worktree_unsupported]`），前端按前缀换成界面语言的说明。

## 锚点表

| 主题 | 文件 | 符号 | 说明 |
|---|---|---|---|
| 工作树 git 本体 | `src-tauri/src/git_worktree.rs` | `GitWorktree`、`managed_root`、`list_managed`、`add`、`remove`、`is_dirty`、`ensure_excluded`、`standbys`、`standby`、`claim_standby`、`follow_claim_identity`、`release_claim`、`forget_claim`、`claim_for_new_session`、`claim_ttl`、`SessionWorktree`、`session_worktree`、`sessions_using`、`release_sessions`、`same_path`、`is_managed_path`、`project_of_managed` | 建 / 列 / 删 / 藏、没人用的工作树、进程内领用记录、会话与工作树的关系判定 |
| 工作树命令 | `src-tauri/src/commands/git_worktree.rs` | `git_worktree_info`、`git_worktree_add`、`git_worktree_remove`、`remove_worktree_targets`、`GitWorktreeInfo`、`GitWorktreeRemoveResult`、`GitWorktreeKept`、`is_new_conversation` | 浮层那一栏的三个命令与停用编排（先查脏再停引擎） |
| 会话角色契约 | `src-tauri/src/agent/traits.rs` | `WorktreeSessionAdapter`、`WorktreeSession`、`as_worktree_sessions` | 会话在不在工作树、怎么离开，只有智能体自己知道；共享层只经角色访问器拿 |
| 能力位 | `src-tauri/src/agent/capability.rs` | `AgentCapabilities`、`WORKTREE_SESSION` | 声明了这个能力位的智能体才有这一栏、才会被带进工作树 |
| pi 侧落点 | `src-tauri/src/agent/jishu_self/pi_worktree.rs` | `session_worktree_in_root`、`sessions_in_worktrees_in_dir`、`retarget_session_cwd`、`backup_path`、`worktree_command` | 读会话头的 `cwd` 作答、改首行离开、`--session-dir` 指回项目会话目录 |
| 会话文件头 | `src-tauri/src/agent/jishu_self/pi_session.rs` | `read_session_header`、`find_pi_session_file_in_agent_dir`、`pi_session_dir_for_home`、`delete_pi_session_in_dir`、`project_path_of_dir` | 会话头只读首行、按会话号找文件、删会话连带备份、工作树路径折回所属项目 |
| 发送接线 | `src-tauri/src/chat.rs` | `send_message`、`send_turn`、`session_worktree_dir`、`current_spawn_signature` | 新对话领工作树、已有会话问记录、漂移签名按工作目录算 |
| 回合准备 | `src-tauri/src/agent_runtime.rs` | `prepare_gui_turn`、`AgentTurnRequest` | `worktree_path` 过能力位后换进程工作目录、调 `worktree_command` |
| 分支徽标 | `src/features/git-branch/git-branch-badge.tsx` | `GitBranchBadge` | 先问在不在工作树再画徽标；分支四调用带 `worktreePath`；结构化错误换界面语言 |
| 那一栏本体 | `src/features/git-branch/git-worktree-row.tsx` | `GitWorktreeRow`、`displayWorktreePath` | 开关 / 在用 + 停用并清理 / 已有会话灰着，三种样子 |
| 数据层 | `src/features/git-branch/use-git-worktree.ts` | `useGitWorktree`、`refreshGitWorktree` | 按键共享的结果缓存与重问时机；读失败当「还没有答案」 |
| 命令封装 | `src/features/git-branch/api.ts` | `fetchGitWorktreeInfo`、`addGitWorktree`、`removeGitWorktree`、`fetchGitBranchInfo`、`switchGitBranch`、`createGitBranch`、`pullGitBranch` | 工作树三命令与带 `worktreePath` 的分支命令封装 |
| 切分支的闸 | `src-tauri/src/commands/git_branch.rs` | `refuse_while_running`、`run_git`、`SWITCH_TIMEOUT` | 回合在跑不动、git 调用口径与超时，与切分支共用 |
