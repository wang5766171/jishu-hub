//! 任务指挥台的候选数据：可用项目和全部智能体（S6 不能用的也列出来并写明原因、S8 同名项目带上级目录）。
//!
//! v0.10.1 需求4 L5：从 `commands/command_center.rs` 拆出，只搬位置、不改逻辑。命令名、入参、返回都不变；
//! `lib.rs` 里的注册路径（`commands::command_center::<命令名>`）照旧——门面原样再导出。

use std::collections::HashMap;
use std::path::{Path, PathBuf};

use serde::Serialize;
use tauri::AppHandle;

use super::{blocking, registry_of, CommandCenterState};

/// 没装（`unusable_reason` 的取值之一）。
pub(crate) const UNUSABLE_NOT_INSTALLED: &str = "not_installed";

/// 事件走 CLI 通道，指挥台看不到回合何时结束（`unusable_reason` 的另一个取值）。
pub(crate) const UNUSABLE_CLI_TRANSPORT: &str = "cli_transport";

/// 可用项目：路径、名单里的名字，以及下拉框里显示的名字（同名时带上级目录，
/// 保证不重复，见 [`disambiguated_display_names`]）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub(crate) struct CommandCenterProject {
    pub path: String,
    pub name: String,
    pub display_name: String,
}

/// 智能体（全部列出，S6）：`usable` 为假的不能给任务用，`unusable_reason` 说明
/// 原因——没装（`not_installed`），或它的事件走 CLI 通道、指挥台看不到
/// （`cli_transport`）。能用的排在前面。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub(crate) struct CommandCenterAgent {
    pub id: String,
    pub label: String,
    pub usable: bool,
    pub unusable_reason: Option<String>,
    /// 内置智能体（随应用出厂的那一个）：新建任务时执行者的默认值是它（公司实测反馈轮第 3 条）。
    /// 界面按这个标志认，不在任务页里写死智能体的 id（收口批评审 P1）。
    pub builtin: bool,
}

/// 项目在界面上显示的名字：用户改过名就用改名，否则目录名（与项目页同一口径）。
fn project_display_name(dir_name: &str, custom_name: Option<&str>) -> String {
    custom_name
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .unwrap_or(dir_name)
        .to_string()
}

/// 某一级的候选显示名：第 0 级就是名字本身；第 n 级带上 n 级上级目录
/// （`test（work）`、`test（company/work）`）；上级不够了就带完整路径。
fn display_name_candidate(base: &str, path: &Path, level: usize) -> String {
    if level == 0 {
        return base.to_string();
    }
    let mut ancestors: Vec<&str> = Vec::new();
    let mut dir = path.parent();
    while let Some(current) = dir {
        if let Some(name) = current.file_name().and_then(|n| n.to_str()) {
            ancestors.push(name);
            if ancestors.len() == level {
                break;
            }
        }
        dir = current.parent();
    }
    let detail = if ancestors.len() == level {
        ancestors
            .iter()
            .rev()
            .copied()
            .collect::<Vec<_>>()
            .join("/")
    } else {
        path.to_string_lossy().into_owned()
    };
    format!("{base}（{detail}）")
}

/// 同名项目的显示名（S8）：不重名的照旧；重名的先带上一级目录 `test（work）`，
/// 还重就再带一级 `test（company/work）`，直到不重复。路径都一样的（按理不该有）
/// 最后加序号。返回的名单保证两两不同，顺序与输入一致。
pub(crate) fn disambiguated_display_names(entries: &[(String, PathBuf)]) -> Vec<String> {
    let mut levels = vec![0usize; entries.len()];
    let mut names: Vec<String> = entries.iter().map(|(base, _)| base.clone()).collect();
    loop {
        let clashing: Vec<usize> = (0..names.len())
            .filter(|&i| names.iter().filter(|n| *n == &names[i]).count() > 1)
            .collect();
        if clashing.is_empty() {
            break;
        }
        let mut progressed = false;
        for i in clashing {
            let next_level = levels[i] + 1;
            let next = display_name_candidate(&entries[i].0, &entries[i].1, next_level);
            if next != names[i] {
                names[i] = next;
                levels[i] = next_level;
                progressed = true;
            }
        }
        if !progressed {
            break; // 已经带上了完整路径还重名：下面加序号
        }
    }
    let mut seen: HashMap<String, usize> = HashMap::new();
    for name in names.iter_mut() {
        let count = seen.entry(name.clone()).or_insert(0);
        *count += 1;
        if *count > 1 {
            *name = format!("{name}（{count}）");
        }
    }
    names
}

/// 未隐藏的项目（隐藏与合并的从属项由登记簿的扫描过滤）。
fn list_projects(registry: &crate::agent::AgentRegistry) -> Vec<CommandCenterProject> {
    let custom_names = crate::hub::load_project_metas().unwrap_or_default();
    let projects = registry.scan_projects();
    let entries: Vec<(String, PathBuf)> = projects
        .iter()
        .map(|project| {
            (
                project_display_name(
                    &project.name,
                    custom_names
                        .get(&project.encoded_name)
                        .and_then(|meta| meta.custom_name.as_deref()),
                ),
                project.path.clone(),
            )
        })
        .collect();
    let display_names = disambiguated_display_names(&entries);
    projects
        .into_iter()
        .zip(entries)
        .zip(display_names)
        .map(
            |((project, (name, _)), display_name)| CommandCenterProject {
                path: project.path.to_string_lossy().into_owned(),
                name,
                display_name,
            },
        )
        .collect()
}

/// 这个智能体为什么不能给任务用（S6）：没装是 `not_installed`；装了但它的事件
/// 不经事件门（`Cli` / `Embedded` 两类通道）是 `cli_transport`——指挥台靠事件门
/// 知道一步做完了没，看不到就管不了它。能用的返回 `None`。
pub(crate) fn agent_unusable_reason(
    installed: bool,
    transport: &crate::agent::TransportSurface,
) -> Option<&'static str> {
    if !installed {
        Some(UNUSABLE_NOT_INSTALLED)
    } else if matches!(
        transport,
        crate::agent::TransportSurface::Cli | crate::agent::TransportSurface::Embedded
    ) {
        Some(UNUSABLE_CLI_TRANSPORT)
    } else {
        None
    }
}

/// 这个智能体现在能不能用于任务（v0.10.1 需求4 评审修复，D-P2-7 的收拢）：在候选清单里
/// 找得到、并且可用，才算能；找不到 / 不能用回一句完整的原因——和界面置灰写的那套理由
/// 同源（[`agent_unusable_reason`] 的词典），调用方在它后面接自己的话（「不能选它执行
/// 这一步」/「不能换它重做这一步」）。
///
/// 纯函数，不碰应用句柄：候选由调用方按**此刻**取好传进来（建任务、改某一步的执行者、
/// 看板上的换人重做、步骤会话上切换智能体都从这一个函数判）。普通会话切换智能体不归它管
/// ——那里装了就可以（需求6），走的是 `session_handoff::check_target` 的另一把尺子。
pub(crate) fn ensure_task_agent(
    agents: &[CommandCenterAgent],
    agent_id: &str,
) -> Result<(), String> {
    match agents.iter().find(|agent| agent.id == agent_id) {
        Some(agent) if agent.usable => Ok(()),
        Some(agent) => {
            let why = match agent.unusable_reason.as_deref() {
                Some(UNUSABLE_NOT_INSTALLED) => "还没有安装",
                _ => "它的事件不经过指挥台，任务没法知道它哪一步做完了",
            };
            Err(format!("这个智能体现在不能用于任务（{why}）"))
        }
        None => Err("这个智能体现在不能用于任务（不在可用列表里）".to_string()),
    }
}

/// 候选里的一个智能体：带着能不能用、不能用是为什么、是不是内置的那一个。
pub(crate) fn agent_entry(
    id: &str,
    label: &str,
    installed: bool,
    transport: &crate::agent::TransportSurface,
    builtin: bool,
) -> CommandCenterAgent {
    let unusable_reason = agent_unusable_reason(installed, transport);
    CommandCenterAgent {
        id: id.to_string(),
        label: label.to_string(),
        usable: unusable_reason.is_none(),
        unusable_reason: unusable_reason.map(str::to_string),
        builtin,
    }
}

/// 只对执行者是内置智能体的步骤能选模型（v0.10.2 需求15 第 8 条第 3 点：模型覆盖只有内置
/// 智能体消费，别家设了也不生效，界面不给选；这里再拦一道）。`executor` 是这一步换完执行者
/// 之后的那个智能体号（不给执行者 = 任务默认）。纯函数：候选由调用方按此刻取好传进来。
pub(crate) fn ensure_builtin_executor(
    agents: &[CommandCenterAgent],
    executor: &str,
) -> Result<(), String> {
    match agents.iter().find(|agent| agent.id == executor) {
        Some(agent) if agent.builtin => Ok(()),
        Some(_) => Err(format!(
            "「{executor}」不是内置智能体，步骤选不了模型（选了也不生效）"
        )),
        None => Err(format!("「{executor}」不在候选里，步骤选不了模型")),
    }
}

/// 选的模型必须在那家执行者的候选里（v0.10.2 需求15 第 8 条第 3 点）。候选就是发起页模型
/// 下拉那一套（`picker_options`，value 是「服务商/模型」）。纯函数。
pub(crate) fn ensure_step_model_in_candidates(
    options: &[crate::agent::model_picker::ModelPickerOption],
    provider: &str,
    model: &str,
) -> Result<(), String> {
    let wanted = format!("{provider}/{model}");
    if options.iter().any(|option| option.value == wanted) {
        Ok(())
    } else {
        Err("选的模型不在这家执行者的候选里，换一个再试".to_string())
    }
}

/// 候选的顺序（S6）：能用的排前面；组内内置的排前面，其余按显示名——下拉列表
/// 每次打开顺序一致。
pub(crate) fn order_agents(mut agents: Vec<(bool, CommandCenterAgent)>) -> Vec<CommandCenterAgent> {
    agents.sort_by(|a, b| {
        (!a.1.usable)
            .cmp(&(!b.1.usable))
            .then_with(|| (!a.0).cmp(&(!b.0)))
            .then_with(|| a.1.label.cmp(&b.1.label))
    });
    agents.into_iter().map(|(_, agent)| agent).collect()
}

fn agent_usable(status: &crate::agent::AgentStatus) -> bool {
    agent_unusable_reason(status.health.installed, &status.transport).is_none()
}

/// 全部智能体（S6）：不能用的也列出来，带着原因（界面置灰并说明）。
fn list_agents(registry: &crate::agent::AgentRegistry) -> Vec<CommandCenterAgent> {
    let mut statuses = registry.list_agent_statuses();
    if !statuses.iter().any(agent_usable) {
        // 一个能用的都没有：可能只是健康缓存还没预热（没人探测过）。探测一次再看。
        registry.refresh_health_blocking();
        statuses = registry.list_agent_statuses();
    }
    let agents = statuses
        .iter()
        .map(|status| {
            (
                status.builtin,
                agent_entry(
                    &status.id,
                    &status.display_name,
                    status.health.installed,
                    &status.transport,
                    status.builtin,
                ),
            )
        })
        .collect();
    order_agents(agents)
}

/// 此刻的候选（项目 + 智能体），读登记簿和健康状态都在阻塞线程池上。建任务、换执行者（`tasks` / `steps`）也从这里取。
pub(super) async fn candidates(
    app: &AppHandle,
) -> Result<(Vec<CommandCenterProject>, Vec<CommandCenterAgent>), String> {
    let registry = registry_of(app)?;
    blocking(move || Ok((list_projects(&registry), list_agents(&registry)))).await
}

#[tauri::command]
pub(crate) async fn command_center_projects(
    app: AppHandle,
    cc: tauri::State<'_, CommandCenterState>,
) -> Result<Vec<CommandCenterProject>, String> {
    let (projects, _agents) = candidates(&app).await?;
    cc.memo.set_projects(
        projects
            .iter()
            .map(|project| project.path.clone())
            .collect(),
    );
    Ok(projects)
}

#[tauri::command]
pub(crate) async fn command_center_agents(
    app: AppHandle,
) -> Result<Vec<CommandCenterAgent>, String> {
    let (_projects, agents) = candidates(&app).await?;
    Ok(agents)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 项目显示名：改过名用改名（空白的不算），否则目录名。
    #[test]
    fn project_display_name_prefers_a_custom_name() {
        assert_eq!(project_display_name("alpha", None), "alpha");
        assert_eq!(project_display_name("alpha", Some("  ")), "alpha");
        assert_eq!(
            project_display_name("alpha", Some(" 登录专项 ")),
            "登录专项"
        );
    }

    fn entry(name: &str, path: &str) -> (String, PathBuf) {
        (name.to_string(), PathBuf::from(path))
    }

    /// S8：不重名的不动；重名的带上一级目录，上一级也重就再带一级（完整路径兜底）。
    #[test]
    fn duplicate_project_names_are_told_apart_by_parent_directories() {
        let names = |entries: &[(String, PathBuf)]| disambiguated_display_names(entries);
        assert_eq!(names(&[entry("alpha", "D:/work/alpha")]), ["alpha"]);
        assert_eq!(
            names(&[
                entry("alpha", "D:/work/alpha"),
                entry("test", "D:/work/test"),
                entry("test", "D:/home/test"),
            ]),
            ["alpha", "test（work）", "test（home）"]
        );
        assert_eq!(
            names(&[
                entry("test", "D:/company/work/test"),
                entry("test", "D:/oss/work/test"),
            ]),
            ["test（company/work）", "test（oss/work）"]
        );
        // Windows 写法的路径一样处理。
        assert_eq!(
            names(&[
                entry("test", r"D:\work\test"),
                entry("test", r"D:\home\test")
            ]),
            ["test（work）", "test（home）"]
        );
        // 第三个只在上一级就区分开了，不再往上带；上级不够（就在盘符下）的项目
        // 用完整路径兜底。
        assert_eq!(
            names(&[
                entry("test", "D:/company/work/test"),
                entry("test", "D:/oss/work/test"),
                entry("test", "D:/lab/test"),
                entry("test", "E:/lab/test"),
            ]),
            [
                "test（company/work）",
                "test（oss/work）",
                "test（D:/lab/test）",
                "test（E:/lab/test）",
            ]
        );
    }

    /// S8：区分出来的名字不能撞上别的项目（比如有人恰好改名叫「test（work）」）；
    /// 连路径都一样的加序号。返回的名单两两不同。
    #[test]
    fn display_names_stay_unique_against_other_names_and_identical_paths() {
        let names = disambiguated_display_names(&[
            entry("test（work）", "D:/x/y"),
            entry("test", "D:/work/test"),
            entry("test", "D:/z/test"),
        ]);
        assert_eq!(
            names,
            ["test（work）（x）", "test（D:/work/test）", "test（z）"]
        );

        let names = disambiguated_display_names(&[
            entry("test", "D:/work/test"),
            entry("test", "D:/work/test"),
        ]);
        assert_eq!(names, ["test（D:/work/test）", "test（D:/work/test）（2）"]);
    }

    /// 候选在线上的形状（前端按这几个字段取值）。
    #[test]
    fn candidate_shapes_on_the_wire() {
        let project = CommandCenterProject {
            path: "D:/work/test".into(),
            name: "test".into(),
            display_name: "test（work）".into(),
        };
        assert_eq!(
            serde_json::to_value(&project).unwrap(),
            serde_json::json!({ "path": "D:/work/test", "name": "test", "display_name": "test（work）" })
        );
    }

    /// S6：不能用的智能体也列出来并说明原因；能用的排前面，组内顺序与原来一样。
    #[test]
    fn agents_carry_usability_and_reason_with_usable_first() {
        use crate::agent::TransportSurface::*;
        let usable = agent_entry("a", "Alpha", true, &AcpPreferred, false);
        let missing = agent_entry("b", "Bravo", false, &AcpPreferred, false);
        let cli = agent_entry("c", "Charlie", true, &Cli, false);
        let embedded = agent_entry("d", "Delta", true, &Embedded, false);
        let codex = agent_entry("e", "Echo", true, &CodexAppServer, false);
        let pi = agent_entry("f", "Foxtrot", true, &PiRpc, false);
        assert!(usable.usable && usable.unusable_reason.is_none());
        assert!(codex.usable && pi.usable, "走事件门的通道都能用");
        assert_eq!(
            missing.unusable_reason.as_deref(),
            Some(UNUSABLE_NOT_INSTALLED)
        );
        assert_eq!(cli.unusable_reason.as_deref(), Some(UNUSABLE_CLI_TRANSPORT));
        assert_eq!(
            embedded.unusable_reason.as_deref(),
            Some(UNUSABLE_CLI_TRANSPORT)
        );
        // 没装又走 CLI 通道：先说没装。
        assert_eq!(
            agent_unusable_reason(false, &Cli),
            Some(UNUSABLE_NOT_INSTALLED)
        );

        let ordered = order_agents(vec![
            (false, missing),
            (false, cli.clone()),
            (true, usable.clone()),
            (false, codex.clone()),
            (false, embedded),
            (false, pi.clone()),
        ]);
        let ids: Vec<&str> = ordered.iter().map(|a| a.id.as_str()).collect();
        assert_eq!(ids, ["a", "e", "f", "b", "c", "d"]);

        assert_eq!(
            serde_json::to_value(&cli).unwrap(),
            serde_json::json!({
                "id": "c",
                "label": "Charlie",
                "usable": false,
                "unusable_reason": "cli_transport",
                "builtin": false,
            })
        );
        // 内置智能体带标记：前端「执行者默认选内置智能体」只认这个标志，不写死智能体 id
        // （收口批评审 R-B P1-2）。
        let builtin = agent_entry("jishu-self", "Jishu Agent", true, &PiRpc, true);
        assert_eq!(
            serde_json::to_value(&builtin).unwrap()["builtin"],
            serde_json::json!(true)
        );
    }

    /// 「能不能用于任务」的纯函数（v0.10.1 需求4 评审修复 D-P2-7 的收拢）：能用的过；
    /// 没装的、装了但走命令行通道（事件不经指挥台）的、不在可用列表里的，各自挡下并写明
    /// 原因——原因和界面置灰的那套说法同字面（`commandCenter.*` 词典），调用方只在自己
    /// 后面接话。
    #[test]
    fn task_agent_gate_accepts_usable_and_refuses_the_rest_with_the_listed_reasons() {
        use crate::agent::TransportSurface::*;
        let agents = vec![
            agent_entry("acp", "Alpha", true, &AcpPreferred, false),
            agent_entry("codex", "Bravo", true, &CodexAppServer, false),
            agent_entry("pi", "Charlie", true, &PiRpc, false),
            agent_entry("missing", "Delta", false, &AcpPreferred, false),
            agent_entry("cli", "Echo", true, &Cli, false),
            agent_entry("embedded", "Foxtrot", true, &Embedded, false),
        ];
        // 正常的：走事件门的通道都能用。
        for id in ["acp", "codex", "pi"] {
            assert!(ensure_task_agent(&agents, id).is_ok(), "{id}");
        }
        // 没装：
        assert_eq!(
            ensure_task_agent(&agents, "missing").unwrap_err(),
            "这个智能体现在不能用于任务（还没有安装）"
        );
        // 装了但走命令行通道（事件不经过指挥台——以前只查「装没装」的那处放它过去了）：
        assert_eq!(
            ensure_task_agent(&agents, "cli").unwrap_err(),
            "这个智能体现在不能用于任务（它的事件不经过指挥台，任务没法知道它哪一步做完了）"
        );
        assert_eq!(
            ensure_task_agent(&agents, "embedded").unwrap_err(),
            "这个智能体现在不能用于任务（它的事件不经过指挥台，任务没法知道它哪一步做完了）"
        );
        // 可用列表之外：
        assert_eq!(
            ensure_task_agent(&agents, "ghost").unwrap_err(),
            "这个智能体现在不能用于任务（不在可用列表里）"
        );
    }

    /// 步骤模型的守卫（v0.10.2 需求15 第 8 条第 3 点）：只对内置智能体的步骤能选；
    /// 模型必须在那家的候选里（候选的 value 是「服务商/模型」）。
    #[test]
    fn step_model_gate_takes_only_builtin_executors_and_listed_models() {
        use crate::agent::model_picker::ModelPickerOption;
        use crate::agent::TransportSurface::*;
        let agents = vec![
            agent_entry("jishu-self", "Jishu Agent", true, &PiRpc, true),
            agent_entry("codex", "Codex", true, &CodexAppServer, false),
        ];
        // 内置智能体：能选。
        assert!(ensure_builtin_executor(&agents, "jishu-self").is_ok());
        // 别家：不生效，直接拦下。
        assert_eq!(
            ensure_builtin_executor(&agents, "codex").unwrap_err(),
            "「codex」不是内置智能体，步骤选不了模型（选了也不生效）"
        );
        // 不在候选里：拦下。
        assert_eq!(
            ensure_builtin_executor(&agents, "ghost").unwrap_err(),
            "「ghost」不在候选里，步骤选不了模型"
        );
        // 模型在候选里：过；不在：说人话。
        let options = vec![ModelPickerOption {
            value: "zhipu/glm-5.3".into(),
            label: "智谱 · glm-5.3".into(),
            thinking_levels: Vec::new(),
            reasoning: false,
        }];
        assert!(ensure_step_model_in_candidates(&options, "zhipu", "glm-5.3").is_ok());
        assert_eq!(
            ensure_step_model_in_candidates(&options, "zhipu", "glm-4").unwrap_err(),
            "选的模型不在这家执行者的候选里，换一个再试"
        );
    }
}
/// 「这家执行者有哪些模型候选」（2026-12-24 批次02 反馈）：内置智能体的
/// `picker_options`（和发起页模型下拉同源），value 是「服务商/模型」拆成对；不是内置智能体 /
/// 不支持选模型的给拒绝原因（原样进方案退回的话里）。与 [`ensure_builtin_executor`] /
/// [`ensure_step_model_in_candidates`] 同一套守卫，只是把结果交给引擎（方案校验）用——
/// 接入层建指挥台服务时经 `set_model_options_probe` 交给它。
pub(crate) fn model_options_probe(
    app: tauri::AppHandle,
) -> impl Fn(&str) -> Result<Vec<(String, String)>, String> + Send + Sync {
    move |agent_id: &str| {
        let registry = super::registry_of(&app)?;
        let agent = registry.require_agent(agent_id)?;
        let store = agent.as_model_store().ok_or_else(|| {
            format!("「{agent_id}」不是内置智能体，步骤选不了模型（选了也不生效）")
        })?;
        let options = store.picker_options()?;
        Ok(options
            .iter()
            .filter_map(|option| {
                // value 形如「provider/model」；拆不成对的不进候选（不会出现，防御一下）。
                option.value.split_once('/')
            })
            .map(|(provider, model)| (provider.to_string(), model.to_string()))
            .collect())
    }
}
