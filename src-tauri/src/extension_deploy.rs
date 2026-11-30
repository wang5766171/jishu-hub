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

/// v0.9.3 需求22 P1：逐次工具审批扩展（自 pi 内置迁主仓部署，零 fork）。
/// 在 Hub setup hook 调用，每次启动自动确保。
pub fn ensure_jishu_tool_approval_extension() {
    let Ok(agent_dir) = jishu_agent_dir() else {
        return;
    };
    ensure_extension_in(
        &agent_dir,
        "extensions/jishu-tool-approval.ts",
        JISHU_TOOL_APPROVAL_EXTENSION_TS,
    );
}

/// v0.9.3 需求22 P2：工具批次守卫扩展（自 pi harness 内置迁主仓部署，零 fork）。
pub fn ensure_jishu_batch_guard_extension() {
    let Ok(agent_dir) = jishu_agent_dir() else {
        return;
    };
    ensure_extension_in(
        &agent_dir,
        "extensions/jishu-batch-guard.ts",
        JISHU_BATCH_GUARD_EXTENSION_TS,
    );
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
pub(crate) fn retire_extension(agent_dir: &Path, rel_path: &str) {
    let target = agent_dir.join(rel_path);
    if target.exists() {
        let _ = std::fs::remove_file(&target);
    }
    unregister_extension_from_settings(agent_dir, rel_path);
}

/// v0.9.5 需求5：自研 request_user_input 扩展下线（能力由 npm 包
/// rpiv-ask-user-question 的 ask_user_question 承接，GUI 确认卡链路不变）。
pub fn retire_request_user_input_extension() {
    let Ok(agent_dir) = jishu_agent_dir() else {
        return;
    };
    retire_extension(&agent_dir, "extensions/request-user-input.ts");
}

/// v0.9.5 需求5：自研 dispatch_subagent 委派扩展下线（能力由 npm 包
/// pi-subagents 的 subagent 承接，前台流式工具卡交互不变）。
pub fn retire_jishu_subagent_extension() {
    let Ok(agent_dir) = jishu_agent_dir() else {
        return;
    };
    retire_extension(&agent_dir, "extensions/jishu-subagent.ts");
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
    retire_extension(agent_dir, TASK_RUNNER_EXT_REL);
    retire_extension(agent_dir, TASK_CONDUCTOR_EXT_REL);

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
    remove_dir_all_if_exists(&agent_dir.join(TASK_PLANNER_SKILL_DIR_REL));
    // 早期版本的误部署位置（`<根>/skills/`，根 = agent 目录的上一级）。
    if let Some(root) = agent_dir.parent() {
        for stale in ["jishu-conductor-dev", "jishu-task-planner"] {
            remove_dir_all_if_exists(&root.join("skills").join(stale));
        }
    }

    // 4. 任务规划技能目录。
    remove_dir_all_if_exists(&agent_dir.join(TASK_PLAN_DIR_REL));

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

/// 目录存在则递归删除（失败只记日志——回收不阻断启动）。
fn remove_dir_all_if_exists(path: &Path) {
    if !path.exists() {
        return;
    }
    if let Err(e) = std::fs::remove_dir_all(path) {
        log::warn!("[extension-deploy] 目录回收失败 {}: {e}", path.display());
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

/// 自动部署 `session-context` 扩展：把当前 session_id 与产物引用格式注入
/// system prompt（每轮），取代往 user message 拼提示词的旧做法（避免污染
/// 会话列表名/内容/搜索）。
pub fn ensure_session_context_extension() {
    let Ok(agent_dir) = jishu_agent_dir() else {
        return;
    };
    ensure_extension_in(
        &agent_dir,
        "extensions/session-context.ts",
        SESSION_CONTEXT_EXTENSION_TS,
    );
}

/// 自动部署 `html-preview` 扩展（v0.9.2 测试期）：注册 preview_html 工具，
/// agent 开发 HTML 页面后可主动调用，把文件渲染到 Hub 右侧预览面板。
pub fn ensure_html_preview_extension() {
    let Ok(agent_dir) = jishu_agent_dir() else {
        return;
    };
    ensure_extension_in(
        &agent_dir,
        "extensions/html-preview.ts",
        HTML_PREVIEW_EXTENSION_TS,
    );
}

/// v0.9.5 需求1（原需求26）6b：通用 plugin-invoke 扩展部署（幂等）——读取
/// hub 物化的 agent-tools.json 动态注册 agent 工具（扩展文件静态，声明数据
/// 运行时读；启停联动经 materialize_agent_tools 刷新物化面）。
pub fn ensure_plugin_invoke_extension() {
    let Ok(agent_dir) = jishu_agent_dir() else {
        return;
    };
    ensure_extension_in(
        &agent_dir,
        "extensions/plugin-invoke.ts",
        PLUGIN_INVOKE_EXTENSION_TS,
    );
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

    /// 随包分发的五个单文件扩展：经各 `ensure_*` 的公共落点部署后，扩展
    /// 文件落盘且 settings.json 含注册条目（重复执行不改写文件）。
    #[test]
    fn bundled_extensions_deploy_and_register() {
        let dir = ext_test_dir("bundled");
        let bundled = [
            (
                "extensions/jishu-tool-approval.ts",
                JISHU_TOOL_APPROVAL_EXTENSION_TS,
            ),
            (
                "extensions/jishu-batch-guard.ts",
                JISHU_BATCH_GUARD_EXTENSION_TS,
            ),
            (
                "extensions/session-context.ts",
                SESSION_CONTEXT_EXTENSION_TS,
            ),
            ("extensions/html-preview.ts", HTML_PREVIEW_EXTENSION_TS),
            ("extensions/plugin-invoke.ts", PLUGIN_INVOKE_EXTENSION_TS),
        ];
        for (rel, source) in bundled {
            assert!(!source.trim().is_empty(), "{rel} 内嵌源为空");
            ensure_extension_in(&dir, rel, source);
            assert_eq!(std::fs::read_to_string(dir.join(rel)).unwrap(), source);
            assert!(
                settings_extensions(&dir).contains(&rel.to_string()),
                "{rel} 未注册"
            );
        }
        let between = std::fs::read_to_string(dir.join("settings.json")).unwrap();
        for (rel, source) in bundled {
            ensure_extension_in(&dir, rel, source);
        }
        assert_eq!(
            std::fs::read_to_string(dir.join("settings.json")).unwrap(),
            between,
            "二次执行不改写 settings.json"
        );
        assert_eq!(settings_extensions(&dir).len(), bundled.len());
        let _ = std::fs::remove_dir_all(&dir);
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

        retire_extension(&dir, "extensions/x-retire.ts");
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
        retire_extension(&dir, "extensions/x-retire.ts");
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
