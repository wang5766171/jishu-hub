pub(crate) mod agent_install;
pub(crate) mod agents;
pub(crate) mod channel_probe;
// 会话运行时的两条只读查询（正在回答的模型 / 挂着的提问），按「新增命令进 commands/」放在这里。
pub(crate) mod chat_queries;
// v0.10.0 需求2：任务指挥台（命令层；command_center_launcher 是它专用的运行时适配器）。
pub(crate) mod command_center;
pub(crate) mod command_center_launcher;
pub(crate) mod config;
pub(crate) mod custom_commands;
pub(crate) mod env_check;
// v0.10.1 需求5：插件推荐——项目画像与货架的命令面（数据与规则在 agent::project_profile / equipment_db）。
pub(crate) mod equip;
// v0.10.0 需求5：输入框「+」旁的 git 分支徽标（系统 git 的结果，不引 git 库）。
pub(crate) mod git_branch;
// v0.10.1 需求2：git 分支浮层的「Worktree」一栏（逻辑在 crate::git_worktree 与智能体的 adapter）。
pub(crate) mod git_worktree;
pub(crate) mod market;
pub(crate) mod memory;
// v0.10.0 需求1：记忆与指令体系（分层记忆文件 / 机制设置 / 指令 / 导入导出 / 会话钉住）。
pub(crate) mod memory_files;
pub(crate) mod models;
pub(crate) mod native_mcp;
pub(crate) mod packages;
pub(crate) mod plugin_panel;
pub(crate) mod plugins;
pub(crate) mod presets;
// v0.10.2 需求9 批次02：界面这一头收命令行的「项目可能变了」信号（通道在 crate::project_signals）。
pub(crate) mod project_signals;
pub(crate) mod projects;
pub(crate) mod runtime_update;
pub(crate) mod sessions;
// v0.10.3 需求13 批次03：子代理子会话的只读发现与读取（待办面板的过程视图数据面；数据在 jishu_self::pi_session 的解析）。
pub(crate) mod subagent_children;
// v0.10.3 需求22：编辑表单 → SKILL.md 的落盘规则（没改不写、写就写全、文件变过先提示）。
pub(crate) mod skill_save;
// v0.10.1 需求6：跨智能体会话共享（聚合会话、切换智能体、某一步换执行者重做；逻辑在 crate::session_handoff）。
pub(crate) mod session_handoff;
pub(crate) mod session_records;
pub(crate) mod session_tools;
pub(crate) mod settings;
pub(crate) mod skill_import;
pub(crate) mod terminal;
// v0.10.3 需求29：右侧网页面板的子 webview 承载（创建 / 换址 / 对齐 / 销毁；安全边界在模块文档）。
pub(crate) mod web_panel;
pub(crate) mod update;
// v0.10.0 需求7：关闭窗口 / 托盘 / 退出的命令（逻辑在 crate::window_lifecycle）。
pub(crate) mod window_lifecycle;

pub mod dev_log;
