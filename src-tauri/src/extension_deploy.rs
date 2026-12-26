//! hub 侧 pi 扩展的部署 / 注册 / 下线（lib.rs 启动钩子每次启动幂等执行）。
//!
//! v0.10.0：本模块自原 `task_plan.rs` 拆出——那里混着两件事：pi 扩展的
//! 部署与注册（与任务无关，全部会话在用），以及任务规划技能包的解析（随
//! 现有任务实现整体清除）。前者原样迁到此处，对外函数名不变；后者连同
//! 任务执行器扩展一并下线（见 [`retire_task_runner_extension`]）。
//!
//! 落点约定：`<agent_dir>` = Pi 原生 agent 目录（`~/.jishu-agent/agent`，
//! 经 [`crate::agent::jishu_self::paths`] 解析），`settings.json` 与
//! `extensions/` 均在其下。所有函数对缺目录 / 文件损坏一律静默跳过，不
//! 阻断启动。

use std::path::{Path, PathBuf};

// ── Pi 扩展自动注册（Hub setup hook 每次启动幂等确保）── // FORCE COMPILER TO RE-READ STATIC EMBEDDED FILE CHANGES V12
const JISHU_TOOL_APPROVAL_EXTENSION_TS: &str =
    include_str!("../resources/extensions/jishu-tool-approval.ts");
const JISHU_BATCH_GUARD_EXTENSION_TS: &str =
    include_str!("../resources/extensions/jishu-batch-guard.ts");
const SESSION_CONTEXT_EXTENSION_TS: &str =
    include_str!("../resources/extensions/session-context.ts");
/// v0.9.2 测试期：HTML 页面预览扩展（preview_html 工具——agent 可主动把
/// 本地 HTML 文件渲染到 Hub 右侧面板）。
const HTML_PREVIEW_EXTENSION_TS: &str = include_str!("../resources/extensions/html-preview.ts");
/// v0.9.5 需求1（原需求26）6b：通用 plugin-invoke 扩展（agent-tool 动态注册）。
const PLUGIN_INVOKE_EXTENSION_TS: &str = include_str!("../resources/extensions/plugin-invoke.ts");
/// v0.10.0 需求2 装包后（产物中心里多出 `…/dispatcher/nul`）：主智能体「交动作」的工具扩展
/// （jishu_action；只在主智能体工作目录的会话里注册）。
const LEAD_ACTION_EXTENSION_TS: &str = include_str!("../resources/extensions/jishu-lead-action.ts");
/// v0.10.1 需求4（2026-12-10 第四个测试包反馈第 5 条）：内置 jishu agent 执行任务步骤时「上报步骤
/// 结果」的工具扩展（jishu_step_result；只在项目目录里的会话注册——主智能体不执行步骤）。
const STEP_RESULT_EXTENSION_TS: &str = include_str!("../resources/extensions/jishu-step-result.ts");
/// v0.10.2 需求16 第二步：会话的 Worktree 模式里给智能体的工作树工具（jishu_worktree；只在开了
/// 模式的会话进程里注册，JISHU_WORKTREE_TOOL）。
const WORKTREE_EXTENSION_TS: &str = include_str!("../resources/extensions/jishu-worktree.ts");

pub(crate) fn jishu_agent_dir() -> Result<PathBuf, String> {
    crate::agent::jishu_self::paths::agent_dir().map_err(|e| e.to_string())
}

/// 部署内嵌扩展源到 `<agent_dir>/<rel_path>`，自动建父目录；内容相同则跳过写入。
pub(crate) fn deploy_extension_file(agent_dir: &Path, rel_path: &str, source: &str) {
    let target = agent_dir.join(rel_path);
    if let Some(parent) = target.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if std::fs::read_to_string(&target).ok().as_deref() != Some(source) {
        let _ = std::fs::write(&target, source);
    }
}

/// 在 `settings.json` 的 `extensions` 数组幂等追加 `rel_path`。
/// settings.json 不存在 → 兜底创建（修复旧版静默跳过的隐患）；
/// 存在但 JSON 损坏 / 顶层非 object → 保守 return，不动用户文件。
pub(crate) fn register_extension_in_settings(agent_dir: &Path, rel_path: &str) {
    let settings_path = agent_dir.join("settings.json");
    let content = std::fs::read_to_string(&settings_path).unwrap_or_else(|_| "{}".to_string());
    let mut settings = match serde_json::from_str::<serde_json::Value>(&content) {
        Ok(v) if v.is_object() => v,
        _ => return,
    };
    let exists = settings
        .get("extensions")
        .and_then(|v| v.as_array())
        .is_some_and(|arr| arr.iter().any(|v| v.as_str() == Some(rel_path)));
    if exists {
        return;
    }
    match settings
        .get_mut("extensions")
        .and_then(|v| v.as_array_mut())
    {
        Some(arr) => arr.push(serde_json::Value::String(rel_path.to_string())),
        None => {
            settings["extensions"] = serde_json::json!([rel_path]);
        }
    }
    if let Ok(new_content) = serde_json::to_string_pretty(&settings) {
        let _ = std::fs::write(&settings_path, new_content);
    }
}

/// 部署并注册一个随包分发的单文件扩展（幂等）——各 `ensure_*` 的公共落点。
fn ensure_extension_in(agent_dir: &Path, rel_path: &str, source: &str) {
    deploy_extension_file(agent_dir, rel_path, source);
    register_extension_in_settings(agent_dir, rel_path);
}

// ── v0.10.0 需求6-B：随包单文件扩展进插件体系（有稳定 id，能关）──
//
// 用户原话：「扩展支持关闭，尤其是内置的扩展，现在只能开着，没法关闭」。
// 此前这几件每次启动都被强制补装，插件中心里也没有它们的开关。现在每件在
// 插件中心有一张卡（id 见下），开关走和别的插件同一套禁用集（plugins.json）：
// 关了 → 部署文件删掉、settings.json 里的注册摘掉；再开 → 下次启动 / 启停时
// 重新部署并注册（部署幂等，内容相同不重写）。
//
// 「关 = 删文件」是必须的：引擎对 `<agent 目录>/extensions/` 是整目录自动发现
// （pi package-manager 的 addAutoDiscoveredResources，默认 enabled），settings.json
// 的 `extensions` 数组只是显式登记，摘掉登记拦不住装载（v0.10.0 收口批评审 P0：
// 关了以后新会话里工具审批照样弹）。只摘登记还有第二个后果——文件留在目录里，
// 启动后的「发现未注册的智能体扩展」会把它当成新扩展再请用户启用。
// 已经起着的进程里扩展还在：进程的启动签名含随包扩展的启用集
// （`process_config_tag`），空闲会话下次发送时按新配置重拉，预热池里的旧进程
// 按漂移回收；正在进行的那一轮不受影响。

/// 一件随包分发的单文件 pi 扩展。
pub(crate) struct BundledExtension {
    /// 插件中心的 id（plugins.json 禁用集记的就是它；不随版本变）。
    pub id: &'static str,
    pub display_name: &'static str,
    pub description: &'static str,
    /// `settings.json` `extensions` 数组里的路径。
    pub rel_path: &'static str,
    pub source: &'static str,
}

pub(crate) const BUNDLED_EXTENSIONS: [BundledExtension; 8] = [
    BundledExtension {
        id: "hub-ext.tool-approval",
        display_name: "工具审批",
        description: "智能体每执行一次工具前弹出确认（安全类：关了就不再逐次确认）",
        rel_path: "extensions/jishu-tool-approval.ts",
        source: JISHU_TOOL_APPROVAL_EXTENSION_TS,
    },
    BundledExtension {
        id: "hub-ext.batch-guard",
        display_name: "批量守卫",
        description: "一次执行大批工具前拦一下，防止误伤（安全类）",
        rel_path: "extensions/jishu-batch-guard.ts",
        source: JISHU_BATCH_GUARD_EXTENSION_TS,
    },
    BundledExtension {
        id: "hub-ext.session-context",
        display_name: "会话上下文",
        description: "每轮把当前会话号与产物引用格式告诉智能体",
        rel_path: "extensions/session-context.ts",
        source: SESSION_CONTEXT_EXTENSION_TS,
    },
    // html-preview 不另设 hub-ext id：右侧预览面板（会话插件 html-preview）和
    // 这个给智能体用的 preview_html 工具是同一个插件的两半，共用插件 id 的开关。
    BundledExtension {
        id: "html-preview",
        display_name: "HTML 预览",
        description: "智能体把 HTML 文件渲染到右侧预览面板的工具",
        rel_path: "extensions/html-preview.ts",
        source: HTML_PREVIEW_EXTENSION_TS,
    },
    BundledExtension {
        id: "hub-ext.plugin-invoke",
        display_name: "插件工具调用",
        description: "让智能体能调用插件提供的工具（关了以后插件工具都调不到）",
        rel_path: "extensions/plugin-invoke.ts",
        source: PLUGIN_INVOKE_EXTENSION_TS,
    },
    // v0.10.0 需求2 装包后：主智能体交动作的工具。关了以后主智能体回到「在回复最后写动作块」的老写法
    //（说明按开没开着选措辞，见 `command_center::talk::talk_context_block`）。工具本身只在 hub 给主智能体
    // 工作目录里的会话打了标记的进程里注册（JISHU_LEAD_ACTION_TOOL，见 `agent_runtime::hub_context_envs`）。
    BundledExtension {
        id: "hub-ext.lead-action",
        display_name: "主智能体交动作",
        description: "任务指挥台的主智能体把要做的事交给引擎的工具（关了以后，主智能体在回复里直接写出要交给引擎的事）",
        rel_path: "extensions/jishu-lead-action.ts",
        source: LEAD_ACTION_EXTENSION_TS,
    },
    // v0.10.1 需求4 反馈 #5：内置 jishu agent 执行任务步骤时上报结果。关了以后它回到「在回复最后一行
    // 写 STEP_RESULT 行」的老写法（引擎两边都认，见 `command_center::prompts::parse_step_marker`）。
    // 工具本身只在 hub 给项目目录里的会话打了标记的进程里注册（JISHU_STEP_RESULT_TOOL，见
    // `agent_runtime::hub_context_envs`）。
    BundledExtension {
        id: "hub-ext.step-result",
        display_name: "执行者上报结果",
        description: "任务指挥台的执行者上报步骤结果的工具（关了以后，它在回复里直接写出结果）",
        rel_path: "extensions/jishu-step-result.ts",
        source: STEP_RESULT_EXTENSION_TS,
    },
    // v0.10.2 需求16 第二步：会话的 Worktree 模式里给智能体的工作树工具（建 / 列 / 进入 / 删）。
    // 关了以后开了模式的会话里只剩每回合告知里的命令行约定。工具只在 hub 给开了模式的会话进程
    // 打了标记的地方注册（JISHU_WORKTREE_TOOL，见 `agent_runtime::hub_context_envs`）。
    BundledExtension {
        id: "hub-ext.worktree-tool",
        display_name: "工作树工具",
        description: "开了 Worktree 模式的会话里管理 git 工作树的工具（关了以后，智能体按告知里的约定自己用命令行做）",
        rel_path: "extensions/jishu-worktree.ts",
        source: WORKTREE_EXTENSION_TS,
    },
];

pub(crate) fn bundled_extension(id: &str) -> Option<&'static BundledExtension> {
    BUNDLED_EXTENSIONS.iter().find(|ext| ext.id == id)
}

/// 只在本模块里另起 id 的那几件（html-preview 复用已有插件 id，插件中心本来就有它的卡）。
pub(crate) fn own_bundled_extension_ids() -> impl Iterator<Item = &'static str> {
    BUNDLED_EXTENSIONS
        .iter()
        .filter(|ext| ext.id.starts_with("hub-ext."))
        .map(|ext| ext.id)
}

pub(crate) fn is_bundled_extension_enabled(id: &str) -> bool {
    !crate::agent::plugin::load_plugin_config()
        .disabled
        .iter()
        .any(|x| x == id)
}

/// 一件随包扩展部署到智能体扩展目录的文件现在在不在（引擎装载看的就是它）。
fn bundled_extension_deployed(agent_dir: &Path, ext: &BundledExtension) -> bool {
    agent_dir.join(ext.rel_path).exists()
}

/// 开着的随包扩展的 id，按登记表顺序用逗号连起来（进引擎进程的启动签名：
/// 启停随包扩展 = 改了一份「启动时固定」的配置，旧进程按漂移回收重拉）。
///
/// 按磁盘上的文件算，不按账本（plugins.json）算：账本在开关一按就先写了，文件要等
/// 注册表重建走到最后才删 / 才部署；中间那一段里起的进程要是按账本拿签名，装载的却是
/// 旧的文件状态，等文件真动了签名不再变，它就被当成新鲜的留下来（关的方向关不干净，
/// 开的方向不弹审批）。按文件算，文件真动了签名才变，窗口期起的进程事后一定判漂移；
/// 删文件失败时签名也如实不变（收口批二轮评审 P1-3 / P1-4）。
pub(crate) fn bundled_extension_state_tag() -> String {
    match jishu_agent_dir() {
        Ok(agent_dir) => bundled_extension_state_tag_in(&agent_dir),
        Err(_) => String::new(),
    }
}

fn bundled_extension_state_tag_in(agent_dir: &Path) -> String {
    BUNDLED_EXTENSIONS
        .iter()
        .filter(|ext| bundled_extension_deployed(agent_dir, ext))
        .map(|ext| ext.id)
        .collect::<Vec<_>>()
        .join(",")
}

/// 把一件随包扩展对齐到它的开关：开着 → 部署 + 注册；关着 → 部署文件删掉、注册摘掉
/// （文件留着引擎会自动装载，见模块说明；再开时重新部署，部署本身幂等）。
/// 对不齐（文件删不掉 / 写不上）时返回一句给人看的话：账本已经记了，但引擎眼里的状态没跟上，
/// 不能悄悄当成成功。
fn sync_extension_state(
    agent_dir: &Path,
    ext: &BundledExtension,
    enabled: bool,
) -> Result<(), String> {
    if enabled {
        ensure_extension_in(agent_dir, ext.rel_path, ext.source);
        if std::fs::read_to_string(agent_dir.join(ext.rel_path))
            .ok()
            .as_deref()
            == Some(ext.source)
        {
            Ok(())
        } else {
            Err(format!(
                "「{}」已记录开启，但部署到智能体扩展目录的文件没写上——下次启动会重试；在这之前新开的会话里用不了它",
                ext.display_name
            ))
        }
    } else {
        retire_extension(agent_dir, ext.rel_path).map_err(|e| {
            format!(
                "「{}」已记录关闭，但部署到智能体扩展目录的文件没删掉（{e}）——下次启动会重试；在这之前新开的会话里它仍然生效",
                ext.display_name
            )
        })
    }
}

/// 按禁用集对齐一件随包扩展（启动钩子与插件启停后调用，幂等）。对不齐时返回给人看的原因。
pub fn sync_bundled_extension(id: &str) -> Result<(), String> {
    let Some(ext) = bundled_extension(id) else {
        return Ok(());
    };
    let agent_dir = jishu_agent_dir()?;
    sync_extension_state(&agent_dir, ext, is_bundled_extension_enabled(id))
}

/// 全部对齐一遍；返回没对齐的那些的原因（给启动日志与界面开关用）。
pub fn sync_bundled_extensions() -> Vec<String> {
    BUNDLED_EXTENSIONS
        .iter()
        .filter_map(|ext| sync_bundled_extension(ext.id).err())
        .collect()
}

/// 随包扩展不能卸载：它的清单每次启动都会补回来，而卸载会顺手清掉停用标记，等于把用户
/// 刚关掉的扩展悄悄打开。界面与命令行同一个判据；返回给人看的原因。
pub(crate) fn refuse_removing_bundled(id: &str) -> Option<String> {
    bundled_extension(id).map(|ext| {
        format!(
            "「{}」是随包扩展，不能卸载（可以在插件中心关闭）",
            ext.display_name
        )
    })
}

/// 把登记表里的每一件随包扩展对齐到给定的开关（幂等）；返回没对齐的那些（扩展 id + 原因）。
/// 按登记表走：往登记表里加了新扩展，这里自动跟上。
pub(crate) fn sync_bundled_extensions_in(
    agent_dir: &Path,
    enabled: &dyn Fn(&str) -> bool,
) -> Vec<(&'static str, String)> {
    BUNDLED_EXTENSIONS
        .iter()
        .filter_map(|ext| {
            sync_extension_state(agent_dir, ext, enabled(ext.id))
                .err()
                .map(|reason| (ext.id, reason))
        })
        .collect()
}

/// 开机时把登记表里的每一件随包扩展对齐到各自的开关（Hub setup hook 调用；用户关了的那些
/// 对齐成「不部署」，见模块说明）。对不齐的只记一条告警，不阻断启动。
///
/// 只按登记表走，不逐件手写一行：v0.10.1 需求4 真机核对时抓到——新加的「执行者上报结果」
/// 登记了，开机那一串逐件的 `ensure_*` 调用里却漏了它，工具根本没部署出去。
pub fn ensure_bundled_extensions() {
    let Ok(agent_dir) = jishu_agent_dir() else {
        return;
    };
    for (id, reason) in sync_bundled_extensions_in(&agent_dir, &is_bundled_extension_enabled) {
        warn_if_unsynced(id, Err(reason));
    }
}

fn warn_if_unsynced(id: &str, result: Result<(), String>) {
    if let Err(reason) = result {
        log::warn!("[extension-deploy] 随包扩展 {id} 没对齐到开关：{reason}");
    }
}

/// v0.9.5 需求5：settings.json extensions 数组幂等移除 `rel_path`（register
/// 的逆；数组移空则保留空数组，不动其它键）。
pub(crate) fn unregister_extension_from_settings(agent_dir: &Path, rel_path: &str) {
    let settings_path = agent_dir.join("settings.json");
    let content = std::fs::read_to_string(&settings_path).unwrap_or_else(|_| "{}".to_string());
    let Ok(mut settings) = serde_json::from_str::<serde_json::Value>(&content) else {
        return;
    };
    if !settings.is_object() {
        return;
    }
    let Some(arr) = settings
        .get_mut("extensions")
        .and_then(|v| v.as_array_mut())
    else {
        return;
    };
    let before = arr.len();
    arr.retain(|v| v.as_str() != Some(rel_path));
    if arr.len() == before {
        return;
    }
    if let Ok(new_content) = serde_json::to_string_pretty(&settings) {
        let _ = std::fs::write(&settings_path, new_content);
    }
}

/// v0.9.5 需求5：下线自研 pi 扩展（一次性迁移，幂等）——删除已部署的
/// 扩展文件 + settings.json extensions 注册条目。被 npm 包扩展替换：
/// request-user-input.ts → @juicesharp/rpiv-ask-user-question（ask_user_question），
/// jishu-subagent.ts → pi-subagents（subagent/bg_wait）。
/// 删除的结果原样返回（文件本来就不在算成功）：这条函数现在也在「用户关掉一件随包扩展」
/// 的路径上，删失败 = 「关了」没关成，调用方要能知道、要给人一句话；启动期的一次性迁移
/// 调用方自己记日志、不阻断启动。注册条目照旧摘掉。
pub(crate) fn retire_extension(agent_dir: &Path, rel_path: &str) -> std::io::Result<()> {
    let target = agent_dir.join(rel_path);
    if target.exists() {
        std::fs::remove_file(&target)?;
    }
    unregister_extension_from_settings(agent_dir, rel_path);
    Ok(())
}

fn warn_retire_failed(rel_path: &str, result: std::io::Result<()>) {
    if let Err(e) = result {
        log::warn!("[extension-deploy] 下线扩展 {rel_path} 时没删掉部署文件：{e}");
    }
}

/// v0.9.5 需求5：自研 request_user_input 扩展下线（能力由 npm 包
/// rpiv-ask-user-question 的 ask_user_question 承接，GUI 确认卡链路不变）。
pub fn retire_request_user_input_extension() {
    let Ok(agent_dir) = jishu_agent_dir() else {
        return;
    };
    warn_retire_failed(
        "extensions/request-user-input.ts",
        retire_extension(&agent_dir, "extensions/request-user-input.ts"),
    );
}

/// v0.9.5 需求5：自研 dispatch_subagent 委派扩展下线（能力由 npm 包
/// pi-subagents 的 subagent 承接，前台流式工具卡交互不变）。
pub fn retire_jishu_subagent_extension() {
    let Ok(agent_dir) = jishu_agent_dir() else {
        return;
    };
    warn_retire_failed(
        "extensions/jishu-subagent.ts",
        retire_extension(&agent_dir, "extensions/jishu-subagent.ts"),
    );
}

// ── 任务执行器扩展下线（v0.10.0：现有任务实现整体清除）──

/// 任务执行器扩展在 settings.json 里的注册路径（v0.9.7 需求2 起随包部署）。
const TASK_RUNNER_EXT_REL: &str = "extensions/jishu-task-runner.ts";
/// 任务执行器的前身——三阶段 conductor 扩展（v0.9.7 已下线，跨版本升级的
/// 机器上可能仍有残留）。
const TASK_CONDUCTOR_EXT_REL: &str = "extensions/jishu-task-conductor.ts";
/// 执行器 registerTool 注册的三个工具（曾进 settings.json 的 defaultTools）。
const TASK_RUNNER_TOOLS: [&str; 3] = ["update_steps", "ask_user", "dispatch_to_node"];
/// hub 历史上部署到执行器技能目录的文件（runner 一份 + conductor 三份阶段技能）。
const TASK_SKILL_DIR_REL: &str = "skills/jishu-conductor-dev";
const TASK_SKILL_FILES: [&str; 4] = [
    "runner.SKILL.md",
    "discuss.SKILL.md",
    "plan.SKILL.md",
    "execute.SKILL.md",
];
/// 更早的任务规划技能目录（hub 部署）。
const TASK_PLANNER_SKILL_DIR_REL: &str = "skills/jishu-task-planner";
/// 任务规划技能的安装目录（规划器按登记表解析技能引用的落点）。
const TASK_PLAN_DIR_REL: &str = "task-plan";

/// v0.10.0：任务执行器扩展（jishu-task-runner）下线——现有任务实现（含执行
/// 引擎）整体清除，hub 历史上部署到用户机器的任务态产物随之回收。幂等，
/// 启动期调用；清的都是 hub 自己部署的东西，不动任何用户数据：
///
/// 1. 扩展文件 `extensions/jishu-task-runner.ts`（及前身 `jishu-task-conductor.ts`）
///    + settings.json `extensions` 注册条目；
/// 2. settings.json `defaultTools` 里的三个执行器工具名（见 [`prune_default_tools`]）；
/// 3. 技能包 `skills/jishu-conductor-dev/` 里 hub 部署过的四份 SKILL.md（目录里
///    还有别的文件就保留目录）与 `skills/jishu-task-planner/`，含早期误部署到
///    `<根>/skills/` 的同名残留；
/// 4. 任务规划技能目录 `task-plan/`。
///
/// 不在回收面（用户数据，保留原处）：会话 JSONL 里执行器写入的自定义条目、
/// 项目下的 `.jishu-hub/tasks/`、hub 数据目录里的任务库与运行记录。
pub fn retire_task_runner_extension() {
    let Ok(agent_dir) = jishu_agent_dir() else {
        return;
    };
    retire_task_runner_extension_in(&agent_dir);
}

fn retire_task_runner_extension_in(agent_dir: &Path) {
    let had_residue = [
        TASK_RUNNER_EXT_REL,
        TASK_CONDUCTOR_EXT_REL,
        TASK_SKILL_DIR_REL,
        TASK_PLANNER_SKILL_DIR_REL,
        TASK_PLAN_DIR_REL,
    ]
    .iter()
    .any(|rel| agent_dir.join(rel).exists());

    // 1. 扩展文件 + 注册条目。
    warn_retire_failed(
        TASK_RUNNER_EXT_REL,
        retire_extension(agent_dir, TASK_RUNNER_EXT_REL),
    );
    warn_retire_failed(
        TASK_CONDUCTOR_EXT_REL,
        retire_extension(agent_dir, TASK_CONDUCTOR_EXT_REL),
    );

    // 2. defaultTools 里的执行器工具名。
    prune_default_tools(agent_dir, &TASK_RUNNER_TOOLS);

    // 3. 技能包：只删 hub 部署过的文件，目录空了才删目录。
    let skill_dir = agent_dir.join(TASK_SKILL_DIR_REL);
    for name in TASK_SKILL_FILES {
        let path = skill_dir.join(name);
        if path.is_file() {
            let _ = std::fs::remove_file(&path);
        }
    }
    let _ = std::fs::remove_dir(&skill_dir);
    let roots = [agent_dir.to_path_buf()];
    let origin = crate::safe_delete::DeleteOrigin::system("回收任务执行器扩展残留");
    retire_dir_if_exists(&agent_dir.join(TASK_PLANNER_SKILL_DIR_REL), &roots, &origin);
    // 早期版本的误部署位置（`<根>/skills/`，根 = agent 目录的上一级）。
    if let Some(root) = agent_dir.parent() {
        let roots = [root.to_path_buf()];
        for stale in ["jishu-conductor-dev", "jishu-task-planner"] {
            retire_dir_if_exists(&root.join("skills").join(stale), &roots, &origin);
        }
    }

    // 4. 任务规划技能目录。
    retire_dir_if_exists(&agent_dir.join(TASK_PLAN_DIR_REL), &roots, &origin);

    if had_residue {
        log::info!("[extension-deploy] 任务执行器扩展已下线，用户侧残留已回收");
    }
}

/// 从 settings.json 的 `defaultTools` 摘掉指定工具名：只摘**精确同名**项，
/// 引擎的 `+name` / `-name` 增删项不动。摘完为空则整个键移除——空数组会让
/// 引擎一个内置工具都不启用，移除后回落引擎默认工具集。数组没变不写盘。
/// settings.json 缺失 / 损坏 / 顶层非 object / `defaultTools` 不是数组 → 不动。
fn prune_default_tools(agent_dir: &Path, tool_names: &[&str]) {
    let settings_path = agent_dir.join("settings.json");
    let content = std::fs::read_to_string(&settings_path).unwrap_or_else(|_| "{}".to_string());
    let Ok(mut settings) = serde_json::from_str::<serde_json::Value>(&content) else {
        return;
    };
    if !settings.is_object() {
        return;
    }
    let Some(arr) = settings
        .get_mut("defaultTools")
        .and_then(|v| v.as_array_mut())
    else {
        return;
    };
    let before = arr.len();
    arr.retain(|v| {
        !matches!(
            v.as_str(),
            Some(name) if tool_names.contains(&name)
        )
    });
    if arr.len() == before {
        return;
    }
    let emptied = arr.is_empty();
    if emptied {
        if let Some(obj) = settings.as_object_mut() {
            obj.remove("defaultTools");
        }
    }
    if let Ok(new_content) = serde_json::to_string_pretty(&settings) {
        // 原子写：pi 进程可能正在读同一份 settings.json。
        if let Err(e) = crate::util::atomic_write(&settings_path, new_content.as_bytes()) {
            log::warn!("[extension-deploy] defaultTools 清理写盘失败: {e}");
        }
    }
}

/// 目录存在则递归删掉（只走 safe_delete：根 = 调用方自己的目录，去向回收站；失败只记日志——回收不阻断启动）。
fn retire_dir_if_exists(path: &Path, roots: &[PathBuf], origin: &crate::safe_delete::DeleteOrigin) {
    if !path.exists() {
        return;
    }
    if let Err(e) = crate::safe_delete::remove_under(path, roots, origin.clone()) {
        log::warn!("[extension-deploy] 目录回收失败 {}：{e}", path.display());
    }
}

/// v0.9.5 需求5：pi-subagents 运行时配置（幂等）——HUB 每消息一个 pi
/// 进程，异步 runner 在 win32 非 detached 会被进程回收连带杀掉，故钉
/// `asyncByDefault:false`（前台进程内子代理 + onUpdate 流式，与旧
/// dispatch_subagent 工具卡一致）。落点 `extensions/subagent/config.json`
///（包内 getAgentDir 经宿主 piConfig 解析到 ~/.jishu-agent/agent）。
/// 仅当键缺失时补写——用户显式配置（true/false）优先。
pub fn ensure_subagents_runtime_config() {
    let Ok(agent_dir) = jishu_agent_dir() else {
        return;
    };
    ensure_subagents_runtime_config_in(&agent_dir);
}

fn ensure_subagents_runtime_config_in(agent_dir: &Path) {
    let config_path = agent_dir
        .join("extensions")
        .join("subagent")
        .join("config.json");
    let mut config: serde_json::Value = match std::fs::read_to_string(&config_path) {
        Ok(content) => match serde_json::from_str::<serde_json::Value>(&content) {
            Ok(v) if v.is_object() => v,
            _ => serde_json::json!({}),
        },
        Err(_) => serde_json::json!({}),
    };
    if config.get("asyncByDefault").is_some() {
        return;
    }
    config["asyncByDefault"] = serde_json::Value::Bool(false);
    if let Some(parent) = config_path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if let Ok(content) = serde_json::to_string_pretty(&config) {
        let _ = std::fs::write(&config_path, content);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // ── Pi 扩展部署辅助测试 ──

    fn ext_test_dir(name: &str) -> std::path::PathBuf {
        let dir =
            std::env::temp_dir().join(format!("jishu-ext-test-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn settings_extensions(dir: &Path) -> Vec<String> {
        let content = std::fs::read_to_string(dir.join("settings.json")).unwrap();
        let v: serde_json::Value = serde_json::from_str(&content).unwrap();
        v.get("extensions")
            .and_then(|x| x.as_array())
            .map(|arr| {
                arr.iter()
                    .map(|x| x.as_str().unwrap().to_string())
                    .collect()
            })
            .unwrap_or_default()
    }

    fn read_settings(dir: &Path) -> serde_json::Value {
        serde_json::from_str(&std::fs::read_to_string(dir.join("settings.json")).unwrap()).unwrap()
    }

    fn write_settings(dir: &Path, value: &serde_json::Value) {
        std::fs::write(
            dir.join("settings.json"),
            serde_json::to_string_pretty(value).unwrap(),
        )
        .unwrap();
    }

    #[test]
    fn register_extension_creates_settings_when_absent() {
        let dir = ext_test_dir("absent");
        register_extension_in_settings(&dir, "extensions/request-user-input.ts");
        assert!(settings_extensions(&dir).contains(&"extensions/request-user-input.ts".into()));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn register_extension_is_idempotent_and_preserves_other_keys() {
        let dir = ext_test_dir("idempotent");
        std::fs::write(
            dir.join("settings.json"),
            r#"{"defaultModel":"gpt-4o","extensions":["extensions/other.ts"]}"#,
        )
        .unwrap();
        register_extension_in_settings(&dir, "extensions/request-user-input.ts");
        let between = std::fs::read_to_string(dir.join("settings.json")).unwrap();
        register_extension_in_settings(&dir, "extensions/request-user-input.ts");
        let after = std::fs::read_to_string(dir.join("settings.json")).unwrap();
        assert_eq!(between, after, "二次注册不应改写文件");
        let v: serde_json::Value = serde_json::from_str(&after).unwrap();
        assert_eq!(
            v.get("defaultModel").and_then(|x| x.as_str()),
            Some("gpt-4o")
        );
        let arr = settings_extensions(&dir);
        assert_eq!(arr.len(), 2);
        assert!(arr.contains(&"extensions/other.ts".into()));
        assert!(arr.contains(&"extensions/request-user-input.ts".into()));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn register_extension_skips_corrupt_and_non_object_settings() {
        let dir = ext_test_dir("corrupt");
        // JSON 损坏：不动文件
        let corrupt = "not a json";
        std::fs::write(dir.join("settings.json"), corrupt).unwrap();
        register_extension_in_settings(&dir, "extensions/request-user-input.ts");
        assert_eq!(
            std::fs::read_to_string(dir.join("settings.json")).unwrap(),
            corrupt
        );
        // 顶层非 object：不动文件
        let arr_only = r#"["a","b"]"#;
        std::fs::write(dir.join("settings.json"), arr_only).unwrap();
        register_extension_in_settings(&dir, "extensions/request-user-input.ts");
        assert_eq!(
            std::fs::read_to_string(dir.join("settings.json")).unwrap(),
            arr_only
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn deploy_extension_file_is_idempotent() {
        let dir = ext_test_dir("deploy");
        deploy_extension_file(&dir, "extensions/x.ts", "hello");
        assert_eq!(
            std::fs::read_to_string(dir.join("extensions/x.ts")).unwrap(),
            "hello"
        );
        // 内容相同再调：内容不变、不报错
        deploy_extension_file(&dir, "extensions/x.ts", "hello");
        assert_eq!(
            std::fs::read_to_string(dir.join("extensions/x.ts")).unwrap(),
            "hello"
        );
        // 内容变化：覆盖
        deploy_extension_file(&dir, "extensions/x.ts", "world");
        assert_eq!(
            std::fs::read_to_string(dir.join("extensions/x.ts")).unwrap(),
            "world"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 随包单文件扩展：开机那一遍对齐（按登记表走）之后，登记表里的**每一件**扩展文件落盘、
    /// 内容就是内嵌源、settings.json 含注册条目；重复执行不改写文件。
    /// 以前这里是一份手写的五件清单，新加的扩展（主智能体「交动作」、执行者「上报结果」）不在清单里，
    /// 漏部署也测不出来（v0.10.1 需求4 真机核对时抓到）——现在照登记表逐件核。
    #[test]
    fn bundled_extensions_deploy_and_register() {
        let dir = ext_test_dir("bundled");
        let reasons = sync_bundled_extensions_in(&dir, &|_: &str| true);
        assert!(reasons.is_empty(), "没对齐：{reasons:?}");
        for ext in BUNDLED_EXTENSIONS.iter() {
            assert!(!ext.source.trim().is_empty(), "{} 内嵌源为空", ext.rel_path);
            assert_eq!(
                std::fs::read_to_string(dir.join(ext.rel_path)).unwrap(),
                ext.source,
                "{}",
                ext.id
            );
            assert!(
                settings_extensions(&dir).contains(&ext.rel_path.to_string()),
                "{} 未注册",
                ext.id
            );
        }
        let between = std::fs::read_to_string(dir.join("settings.json")).unwrap();
        assert!(sync_bundled_extensions_in(&dir, &|_: &str| true).is_empty());
        assert_eq!(
            std::fs::read_to_string(dir.join("settings.json")).unwrap(),
            between,
            "二次执行不改写 settings.json"
        );
        assert_eq!(settings_extensions(&dir).len(), BUNDLED_EXTENSIONS.len());
        // 执行者「上报结果」在登记表里，也就跟着部署了。
        assert!(dir.join("extensions/jishu-step-result.ts").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 用户关了其中一件：只那一件不部署、不注册，其余照常（开机那一遍按各自的开关对齐）。
    #[test]
    fn startup_sync_keeps_a_disabled_bundled_extension_out_and_deploys_the_rest() {
        // 目录名别和别的用例撞（并行跑时互相删对方的目录）。
        let dir = ext_test_dir("bundled-startup-off");
        let reasons = sync_bundled_extensions_in(&dir, &|id: &str| id != "hub-ext.step-result");
        assert!(reasons.is_empty(), "没对齐：{reasons:?}");
        assert!(!dir.join("extensions/jishu-step-result.ts").exists());
        assert!(!settings_extensions(&dir).contains(&"extensions/jishu-step-result.ts".to_string()));
        for ext in BUNDLED_EXTENSIONS
            .iter()
            .filter(|ext| ext.id != "hub-ext.step-result")
        {
            assert!(dir.join(ext.rel_path).exists(), "{} 没部署", ext.id);
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 开机那一遍只有一处入口、按登记表走（`ensure_bundled_extensions`）：启动代码里不再逐件手写
    /// `ensure_*`——逐件写就会漏（v0.10.1 需求4 真机核对时抓到「执行者上报结果」漏部署）。
    #[test]
    fn startup_syncs_bundled_extensions_from_the_registry_only() {
        let setup = include_str!("lib.rs");
        assert!(
            setup.contains("extension_deploy::ensure_bundled_extensions()"),
            "启动代码没有调用按登记表对齐的那一处"
        );
        for name in [
            "ensure_jishu_tool_approval_extension",
            "ensure_jishu_batch_guard_extension",
            "ensure_session_context_extension",
            "ensure_html_preview_extension",
            "ensure_plugin_invoke_extension",
            "ensure_lead_action_extension",
            "ensure_step_result_extension",
        ] {
            assert!(
                !setup.contains(&format!("extension_deploy::{name}(")),
                "启动代码里又出现了逐件的 {name}：新加扩展会漏，只保留按登记表走的那一处"
            );
        }
    }

    /// 登记表本身（v0.10.0 需求6-B）：id 稳定且唯一、路径互不相同、源码非空；
    /// html-preview 复用已有插件 id，其余几件是自己的 hub-ext id。
    #[test]
    fn bundled_extension_registry_is_consistent() {
        let mut ids = std::collections::HashSet::new();
        let mut paths = std::collections::HashSet::new();
        for ext in &BUNDLED_EXTENSIONS {
            assert!(ids.insert(ext.id), "id 重复：{}", ext.id);
            assert!(paths.insert(ext.rel_path), "路径重复：{}", ext.rel_path);
            assert!(!ext.source.trim().is_empty(), "{} 内嵌源为空", ext.id);
            assert!(!ext.display_name.trim().is_empty());
            assert!(!ext.description.trim().is_empty());
        }
        assert!(bundled_extension("html-preview").is_some());
        assert_eq!(own_bundled_extension_ids().count(), 7);
        assert!(bundled_extension("hub-ext.lead-action").is_some());
        assert!(bundled_extension("hub-ext.step-result").is_some());
        assert!(bundled_extension("hub-ext.worktree-tool").is_some());
        assert!(bundled_extension("hub-ext.nope").is_none());
    }

    /// v0.10.0 需求6-B（CU-5）：用户关了的随包扩展——没装过的不补装、不注册；
    /// 装过的部署文件删掉、注册摘掉（文件留着引擎会整目录自动装载——收口批评审 P0）；
    /// 再开回来重新部署并注册；同批里开着的照常。
    #[test]
    fn disabled_bundled_extension_is_not_deployed_or_registered() {
        let dir = ext_test_dir("bundled-off");
        let approval = bundled_extension("hub-ext.tool-approval").unwrap();
        let context = bundled_extension("hub-ext.session-context").unwrap();
        // 关着：不补装、不注册
        sync_extension_state(&dir, approval, false).unwrap();
        assert!(!dir.join(approval.rel_path).exists());
        assert!(
            !dir.join("settings.json").exists(),
            "关着的扩展不该凭空建出 settings.json"
        );
        // 同一批里开着的照常
        sync_extension_state(&dir, context, true).unwrap();
        assert!(dir.join(context.rel_path).exists());
        assert!(settings_extensions(&dir).contains(&context.rel_path.to_string()));
        // 开过一次（已部署已注册）再关：文件删掉（否则引擎照样装载）、注册摘掉，别的扩展不动
        sync_extension_state(&dir, approval, true).unwrap();
        assert!(settings_extensions(&dir).contains(&approval.rel_path.to_string()));
        sync_extension_state(&dir, approval, false).unwrap();
        assert!(
            !dir.join(approval.rel_path).exists(),
            "关了的随包扩展文件还在扩展目录里——引擎整目录自动装载，关了等于没关"
        );
        assert!(!settings_extensions(&dir).contains(&approval.rel_path.to_string()));
        assert!(
            settings_extensions(&dir).contains(&context.rel_path.to_string()),
            "别的扩展的注册不该被摘"
        );
        assert!(
            dir.join(context.rel_path).exists(),
            "别的扩展的文件不该被删"
        );
        // 再关一次：幂等
        sync_extension_state(&dir, approval, false).unwrap();
        assert!(!dir.join(approval.rel_path).exists());
        // 再开：文件重新部署（内容是随包的那一份）、注册回来
        sync_extension_state(&dir, approval, true).unwrap();
        assert_eq!(
            std::fs::read_to_string(dir.join(approval.rel_path)).unwrap(),
            approval.source
        );
        assert!(settings_extensions(&dir).contains(&approval.rel_path.to_string()));
        assert_eq!(settings_extensions(&dir).len(), 2);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 收口批二轮评审 P1-3：进进程启动签名的随包扩展状态按磁盘上的文件算——文件部署了才进签名、
    /// 删掉了才出签名（账本先写、文件后动，窗口期起的进程要能事后判漂移）。
    #[test]
    fn bundled_state_tag_follows_the_files_on_disk() {
        let dir = ext_test_dir("tag-disk");
        let approval = bundled_extension("hub-ext.tool-approval").unwrap();
        let context = bundled_extension("hub-ext.session-context").unwrap();
        assert_eq!(bundled_extension_state_tag_in(&dir), "");
        sync_extension_state(&dir, context, true).unwrap();
        assert_eq!(bundled_extension_state_tag_in(&dir), context.id);
        sync_extension_state(&dir, approval, true).unwrap();
        assert_eq!(
            bundled_extension_state_tag_in(&dir),
            format!("{},{}", approval.id, context.id),
            "按登记表顺序"
        );
        // 关掉：文件删掉的那一刻出签名（不等账本）
        sync_extension_state(&dir, approval, false).unwrap();
        assert_eq!(bundled_extension_state_tag_in(&dir), context.id);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 收口批二轮评审 P1-4：部署文件删不掉（杀毒软件占着 / 只读 / 被别的进程握着）时不能悄悄
    /// 当成关成功——返回一句给人看的话，点名是哪一件；签名如实不变（引擎眼里的状态没变）。
    /// 用一个同名目录模拟「删不掉」：remove_file 对目录报错。
    #[test]
    fn disabling_reports_when_the_deployed_file_cannot_be_removed() {
        let dir = ext_test_dir("bundled-undeletable");
        let approval = bundled_extension("hub-ext.tool-approval").unwrap();
        std::fs::create_dir_all(dir.join(approval.rel_path)).unwrap();
        assert_eq!(bundled_extension_state_tag_in(&dir), approval.id);
        let reason = sync_extension_state(&dir, approval, false).unwrap_err();
        assert!(
            reason.contains(approval.display_name),
            "要点名是哪一件：{reason}"
        );
        assert!(reason.contains("没删掉"), "{reason}");
        assert!(reason.contains("下次启动会重试"), "{reason}");
        assert_eq!(
            bundled_extension_state_tag_in(&dir),
            approval.id,
            "文件还在，签名就该当它还装载着——不然旧进程不会被换掉"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 界面与命令行共用同一条「随包扩展不能卸载」的判据；不是随包扩展的不拦。
    #[test]
    fn removing_a_bundled_extension_is_refused_with_the_display_name() {
        let reason = refuse_removing_bundled("html-preview").unwrap();
        assert!(reason.contains("HTML 预览"));
        assert!(reason.contains("不能卸载"));
        assert!(refuse_removing_bundled("hub-ext.tool-approval").is_some());
        assert!(refuse_removing_bundled("some-user-plugin").is_none());
    }

    /// 两条卸载路径（界面、命令行）都接到共用判据上；命令行启停随包扩展也当场对齐部署文件
    /// （收口批二轮评审 P1-2：此前只堵了界面那一条）。读源码钉住接线。
    #[test]
    fn removal_and_cli_paths_are_wired_to_the_shared_predicates() {
        let gui: &str = include_str!("commands/plugins.rs");
        let cli: &str = include_str!("cli/commands/plugins.rs");
        for (name, src) in [
            ("commands/plugins.rs", gui),
            ("cli/commands/plugins.rs", cli),
        ] {
            assert!(
                src.contains("refuse_removing_bundled("),
                "{name} 的卸载路径没走共用判据"
            );
        }
        assert!(
            cli.contains("sync_bundled_extension(id)"),
            "命令行启停随包扩展没有当场对齐部署文件"
        );
    }

    /// v0.9.5 需求5：自研扩展下线迁移——retire_extension 删文件 + 摘
    /// settings.json 注册（幂等：重复调用无副作用，未部署过也安全）。
    #[test]
    fn retire_extension_removes_file_and_registration() {
        let dir = ext_test_dir("retire");
        std::fs::create_dir_all(dir.join("extensions")).unwrap();
        std::fs::write(dir.join("extensions/x-retire.ts"), "old").unwrap();
        // settings.json 预置：目标条目 + 其它条目共存
        let settings = serde_json::json!({
            "extensions": ["extensions/x-retire.ts", "extensions/keep.ts"],
            "packages": ["npm:pi-subagents@0.72.0"],
        });
        std::fs::write(
            dir.join("settings.json"),
            serde_json::to_string_pretty(&settings).unwrap(),
        )
        .unwrap();

        retire_extension(&dir, "extensions/x-retire.ts").unwrap();
        assert!(!dir.join("extensions/x-retire.ts").exists());
        let arr = settings_extensions(&dir);
        assert!(!arr.contains(&"extensions/x-retire.ts".to_string()));
        assert!(arr.contains(&"extensions/keep.ts".to_string()));
        // packages 键不受影响（扩展注册与包注册分治）
        let parsed: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(dir.join("settings.json")).unwrap())
                .unwrap();
        assert_eq!(
            parsed["packages"][0].as_str().unwrap(),
            "npm:pi-subagents@0.72.0"
        );
        // 幂等：再次 retire 无副作用
        retire_extension(&dir, "extensions/x-retire.ts").unwrap();
        assert!(settings_extensions(&dir).contains(&"extensions/keep.ts".to_string()));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// v0.10.0：任务执行器扩展下线——扩展文件、注册条目、defaultTools 里的
    /// 执行器工具名、技能包、task-plan 目录一次清掉；settings 其它键不动；
    /// 技能目录里用户自放的文件保留；重复调用无副作用。
    #[test]
    fn retire_task_runner_extension_cleans_all_deployed_artifacts() {
        let dir = ext_test_dir("retire-runner");
        std::fs::create_dir_all(dir.join("extensions")).unwrap();
        std::fs::create_dir_all(dir.join(TASK_SKILL_DIR_REL)).unwrap();
        std::fs::create_dir_all(dir.join("task-plan/superpowers")).unwrap();
        std::fs::write(dir.join(TASK_RUNNER_EXT_REL), "// runner").unwrap();
        std::fs::write(
            dir.join(TASK_SKILL_DIR_REL).join("runner.SKILL.md"),
            "runner",
        )
        .unwrap();
        std::fs::write(dir.join(TASK_SKILL_DIR_REL).join("notes.md"), "user note").unwrap();
        std::fs::write(dir.join("task-plan/superpowers/SKILL.md"), "skill").unwrap();
        write_settings(
            &dir,
            &serde_json::json!({
                "extensions": [TASK_RUNNER_EXT_REL, "extensions/session-context.ts"],
                "defaultTools": [
                    "read", "bash", "update_steps", "ask_user", "powershell",
                    "dispatch_to_node", "-web_fetch", "+todo"
                ],
                "packages": ["npm:pi-subagents@0.72.0"],
                "defaultThinkingLevel": "low",
            }),
        );

        retire_task_runner_extension_in(&dir);

        assert!(!dir.join(TASK_RUNNER_EXT_REL).exists(), "扩展文件未删");
        assert_eq!(
            settings_extensions(&dir),
            vec!["extensions/session-context.ts".to_string()],
            "只摘执行器的注册条目"
        );
        let parsed = read_settings(&dir);
        assert_eq!(
            parsed["defaultTools"],
            serde_json::json!(["read", "bash", "powershell", "-web_fetch", "+todo"]),
            "只摘精确同名的三个执行器工具，增删项保留"
        );
        assert_eq!(parsed["packages"][0], "npm:pi-subagents@0.72.0");
        assert_eq!(parsed["defaultThinkingLevel"], "low");
        assert!(
            !dir.join(TASK_SKILL_DIR_REL)
                .join("runner.SKILL.md")
                .exists(),
            "hub 部署的技能文件未删"
        );
        assert!(
            dir.join(TASK_SKILL_DIR_REL).join("notes.md").is_file(),
            "技能目录里用户自放的文件不得删"
        );
        assert!(!dir.join("task-plan").exists(), "task-plan 目录未删");

        // 幂等：重复调用无副作用。
        let before = std::fs::read_to_string(dir.join("settings.json")).unwrap();
        retire_task_runner_extension_in(&dir);
        assert_eq!(
            std::fs::read_to_string(dir.join("settings.json")).unwrap(),
            before
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// v0.10.0：技能目录里只有 hub 部署的文件时，摘完文件后空目录一并删除。
    #[test]
    fn retire_task_runner_extension_removes_emptied_skill_dir() {
        let dir = ext_test_dir("retire-runner-empty");
        std::fs::create_dir_all(dir.join(TASK_SKILL_DIR_REL)).unwrap();
        std::fs::write(
            dir.join(TASK_SKILL_DIR_REL).join("runner.SKILL.md"),
            "runner",
        )
        .unwrap();
        std::fs::create_dir_all(dir.join(TASK_PLANNER_SKILL_DIR_REL)).unwrap();
        std::fs::write(dir.join(TASK_PLANNER_SKILL_DIR_REL).join("SKILL.md"), "old").unwrap();

        retire_task_runner_extension_in(&dir);

        assert!(!dir.join(TASK_SKILL_DIR_REL).exists());
        assert!(!dir.join(TASK_PLANNER_SKILL_DIR_REL).exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// v0.10.0：defaultTools 摘完为空 → 整个键移除（回落引擎默认工具集，
    /// 不留一个「零内置工具」的空数组）。
    #[test]
    fn retire_task_runner_extension_drops_emptied_default_tools() {
        let dir = ext_test_dir("retire-runner-tools");
        write_settings(
            &dir,
            &serde_json::json!({
                "defaultTools": ["update_steps", "ask_user", "dispatch_to_node"],
                "theme": "dark",
            }),
        );

        retire_task_runner_extension_in(&dir);

        let parsed = read_settings(&dir);
        assert!(parsed.get("defaultTools").is_none(), "摘空的键应移除");
        assert_eq!(parsed["theme"], "dark");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// v0.10.0：跨版本升级——只装过三阶段 conductor 的机器（v0.9.6 及以前，
    /// 未经 v0.9.7 的 conductor 下线迁移）：扩展文件、注册条目、阶段技能与
    /// 早期误部署位置（`<根>/skills/`）的残留一并回收。
    #[test]
    fn retire_task_runner_extension_cleans_legacy_conductor_residue() {
        let root = ext_test_dir("retire-conductor");
        let dir = root.join("agent");
        std::fs::create_dir_all(dir.join("extensions")).unwrap();
        let stale_root_skills = root.join("skills").join("jishu-conductor-dev");
        std::fs::create_dir_all(&stale_root_skills).unwrap();
        std::fs::write(stale_root_skills.join("discuss.SKILL.md"), "stale").unwrap();
        let skill_dir = dir.join(TASK_SKILL_DIR_REL);
        std::fs::create_dir_all(&skill_dir).unwrap();
        std::fs::write(skill_dir.join("plan.SKILL.md"), "retired").unwrap();
        std::fs::write(dir.join(TASK_CONDUCTOR_EXT_REL), "// retired").unwrap();
        write_settings(
            &dir,
            &serde_json::json!({ "extensions": [TASK_CONDUCTOR_EXT_REL] }),
        );

        retire_task_runner_extension_in(&dir);

        assert!(!dir.join(TASK_CONDUCTOR_EXT_REL).exists());
        assert!(settings_extensions(&dir).is_empty());
        assert!(!skill_dir.join("plan.SKILL.md").exists());
        assert!(!stale_root_skills.exists(), "误部署位置的残留未清");
        let _ = std::fs::remove_dir_all(&root);
    }

    /// v0.10.0：从未部署过 / settings.json 缺失或损坏——不 panic、不改文件。
    #[test]
    fn retire_task_runner_extension_tolerates_missing_and_corrupt_state() {
        let dir = ext_test_dir("retire-runner-clean");
        retire_task_runner_extension_in(&dir);
        assert!(!dir.join("settings.json").exists(), "无残留时不凭空建文件");

        std::fs::write(dir.join("settings.json"), "not a json").unwrap();
        retire_task_runner_extension_in(&dir);
        assert_eq!(
            std::fs::read_to_string(dir.join("settings.json")).unwrap(),
            "not a json",
            "损坏的 settings.json 不动"
        );

        write_settings(&dir, &serde_json::json!({ "defaultTools": "read" }));
        retire_task_runner_extension_in(&dir);
        assert_eq!(
            read_settings(&dir)["defaultTools"],
            serde_json::json!("read"),
            "defaultTools 不是数组时不动"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// v0.9.5 需求5：pi-subagents 运行时配置——缺键补 asyncByDefault:false，
    /// 已有显式值不覆盖。
    #[test]
    fn subagents_runtime_config_patched_only_when_key_missing() {
        let dir = ext_test_dir("subagent-cfg");
        let config_path = dir.join("extensions").join("subagent").join("config.json");
        ensure_subagents_runtime_config_in(&dir); // 缺文件 → 建默认
        let cfg: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(&config_path).unwrap()).unwrap();
        assert_eq!(cfg["asyncByDefault"].as_bool(), Some(false));
        // 用户显式 true + 其它键 → 不覆盖、不丢失
        std::fs::write(
            &config_path,
            serde_json::to_string_pretty(
                &serde_json::json!({"asyncByDefault": true, "maxSubagentDepth": 2}),
            )
            .unwrap(),
        )
        .unwrap();
        ensure_subagents_runtime_config_in(&dir);
        let cfg: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(&config_path).unwrap()).unwrap();
        assert_eq!(cfg["asyncByDefault"].as_bool(), Some(true));
        assert_eq!(cfg["maxSubagentDepth"].as_u64(), Some(2));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
