use std::sync::Mutex;

use crate::{agent, AppState};

#[tauri::command]
pub(crate) async fn skillhub_check_update(
    slug: String,
) -> Result<agent::piindex::SkillUpdateStatus, String> {
    agent::piindex::skillhub_check_update(&slug).await
}

/// 技能检测更新（SkillHub 台账 vs 市场 latest）。
#[tauri::command]
pub(crate) async fn skillhub_check_updates(
) -> Result<Vec<agent::piindex::SkillUpdateStatus>, String> {
    agent::piindex::skillhub_check_updates().await
}

/// 技能批量更新（空=全部有更新的；覆盖安装+台账刷新）。
/// 评审 P2：与 extension_update 同形状返回 {updated, failed}。
#[tauri::command]
pub(crate) async fn skillhub_update(
    slugs: Option<Vec<String>>,
) -> Result<agent::piindex::BatchUpdateReport, String> {
    agent::piindex::skillhub_update(slugs).await
}

// ── v0.9.7 需求3 C2：插件市场三源 IPC ─────────────────────────────────────

/// C2-① 精选（内置市场化）：curated.json 单一真源（19 件 required + 可选件
/// + scenes）。`scene` 过滤（None=全量）。
#[tauri::command]
pub(crate) fn market_list_curated(
    scene: Option<String>,
) -> Result<Vec<agent::plugin::market::MarketEntry>, String> {
    Ok(agent::plugin::market::market_list_curated(scene.as_deref()))
}

/// v0.9.8 需求5：场景套装清单（curated: 引用启动期校验；skillhub: 安装期解析）。
#[tauri::command]
pub(crate) fn market_list_bundles() -> Result<Vec<agent::plugin::market::MarketBundle>, String> {
    Ok(agent::plugin::market::market_list_bundles())
}

// ── v0.9.8 需求5（合并版）：装备推荐数据面（equipment.db 四表） ──

/// 标签库整表（前端拉取后本地算 L0/L1；官方件档案由 curated 侧另行合并）。
/// 读失败时界面按「货架是空的」处理，所以这里记一笔日志——不然货架整张读不出来，应用日志里一个字都没有。
#[tauri::command]
pub(crate) fn equipment_tags_list() -> Result<Vec<agent::equipment_db::EquipmentTagRow>, String> {
    let rows = agent::equipment_db::tags_list();
    if let Err(e) = &rows {
        log::warn!("[equip] 标签库读不出来（界面按空货架处理）：{e}");
    }
    rows
}

/// 需求7 补充（v0.9.8）：pi（TUI）真实 / 命令集（get_commands 探针拉取
/// ——扩展/提示模板/技能三源，10 分钟缓存；builtin 子集由前端执行映射承载）。
#[tauri::command]
pub(crate) async fn pi_slash_commands(
) -> Result<Vec<agent::jishu_self::slash_commands::PiSlashCommand>, String> {
    Ok(agent::jishu_self::slash_commands::fetch_pi_slash_commands().await)
}

/// 需求5（合并版）：工作区场景分析（顶层文件标记零推理；无定论 None——
/// 前端回落画像/草稿/入门）。basis 是用户可读依据（透明可解释）。
#[derive(serde::Serialize)]
pub(crate) struct WorkspaceSceneView {
    pub scene: String,
    pub basis: Vec<String>,
}

#[tauri::command]
pub(crate) fn workspace_scene(project_path: String) -> Result<Option<WorkspaceSceneView>, String> {
    // 兼容编码项目名（--C--…--形态）：市场等无真实路径的调用方传
    // load_last_project 的编码名，此处统一解码。
    let decoded = if project_path.starts_with("--") {
        crate::project::decode_project_path(&project_path)
    } else {
        project_path
    };
    Ok(
        agent::workspace_scene::detect_workspace_scene(std::path::Path::new(&decoded)).map(|r| {
            WorkspaceSceneView {
                scene: r.scene,
                basis: r.basis,
            }
        }),
    )
}

/// 标签 upsert（懒固化/tags_hint 回写共用；空字段不覆盖已有值）。
#[tauri::command]
pub(crate) fn equipment_tag_upsert(
    r#ref: String,
    title: Option<String>,
    tags: Option<Vec<String>>,
    stars: Option<u8>,
    source: Option<String>,
) -> Result<(), String> {
    agent::equipment_db::tag_upsert(
        &r#ref,
        title.as_deref(),
        tags.as_deref(),
        stars,
        source.as_deref(),
    )
}

/// 最近一份任务画像（L1 消费：市场推荐区/输入框建议条）。
#[tauri::command]
pub(crate) fn task_profile_latest() -> Result<Option<agent::equipment_db::TaskProfileRow>, String> {
    agent::equipment_db::profile_latest()
}

/// 画像落盘（L2 推荐块解析时调用；同会话覆盖 + LRU 20）。
#[tauri::command]
pub(crate) fn task_profile_upsert(
    session_id: String,
    scene: String,
    keywords: Vec<String>,
) -> Result<(), String> {
    agent::equipment_db::profile_upsert(&session_id, &scene, &keywords)
}

/// 该会话已推 ref 清单（防重复推过滤）。
#[tauri::command]
pub(crate) fn equip_recommended_list(session_id: String) -> Result<Vec<String>, String> {
    agent::equipment_db::recommended_list(&session_id)
}

/// 该会话已推荐批次计数（限次硬闸判定）。
#[tauri::command]
pub(crate) fn equip_recommended_count(session_id: String) -> Result<i64, String> {
    agent::equipment_db::recommended_batch_count(&session_id)
}

/// 推荐记录（推荐卡首次渲染时调用；幂等）。
#[tauri::command]
pub(crate) fn equip_recommended_add(session_id: String, refs: Vec<String>) -> Result<(), String> {
    agent::equipment_db::recommended_add(&session_id, &refs)
}

/// 重置推荐记忆（设置页动作）。
#[tauri::command]
pub(crate) fn equip_recommended_clear() -> Result<(), String> {
    agent::equipment_db::recommended_clear()
}

/// 来源台账（诊断/版本前运行报告）。
#[tauri::command]
pub(crate) fn equip_origins_list() -> Result<Vec<agent::equipment_db::OriginRow>, String> {
    agent::equipment_db::origins_list()
}

/// 装备推荐配置（六键；默认值 hub.rs 单源）。
#[derive(serde::Serialize)]
pub(crate) struct EquipConfigView {
    pub enabled: bool,
    pub session_card: bool,
    pub session_limit: u32,
    pub input_bar: bool,
    pub market_zone: bool,
    pub third_party: bool,
}

#[tauri::command]
pub(crate) fn equip_config_get() -> Result<EquipConfigView, String> {
    let c = crate::hub::equip_recommend_config();
    Ok(EquipConfigView {
        enabled: c.enabled,
        session_card: c.session_card,
        session_limit: c.session_limit,
        input_bar: c.input_bar,
        market_zone: c.market_zone,
        third_party: c.third_party,
    })
}

/// 配置局部更新（None 字段不动）。
#[tauri::command]
pub(crate) fn equip_config_set(
    enabled: Option<bool>,
    session_card: Option<bool>,
    session_limit: Option<u32>,
    input_bar: Option<bool>,
    market_zone: Option<bool>,
    third_party: Option<bool>,
) -> Result<(), String> {
    crate::hub::set_equip_recommend_config(
        enabled,
        session_card,
        session_limit,
        input_bar,
        market_zone,
        third_party,
    )
}

/// C2-① 安装（幂等；pi-package 形态含 npm 包安装）。评审 P1-8：成功后
/// rebuild_registry 热生效——清单/分发/settings.json packages 即时刷新
/// （对齐 skillhub_install 既有写法，装完不用重启/手动刷新）。
/// v0.9.8 需求5（合并版）：meta 携带推荐链路来源（via）与 agent 推荐理由
/// 标签（tags）——安装收尾挂进 equipment.db（来源台账+标签固化）。
#[tauri::command]
pub(crate) async fn market_install(
    app: tauri::AppHandle,
    state: tauri::State<'_, Mutex<AppState>>,
    plugin_id: String,
    meta: Option<agent::equipment_db::InstallMeta>,
) -> Result<String, String> {
    let result = agent::plugin::market::market_install(&plugin_id).await?;
    let meta = meta.unwrap_or_default();
    let _ = agent::equipment_db::record_install(
        &format!("curated:{plugin_id}"),
        meta.via_or_manual(),
        None,
        meta.tags.as_deref(),
    );
    super::plugins::rebuild_registry(&app, &state);
    Ok(result)
}

/// C2-① 卸载（还原未部署态；required 拒绝）。评审 P1-8：成功后
/// rebuild_registry 热生效（对齐 skillhub_uninstall 的统一卸载链）。
#[tauri::command]
pub(crate) async fn market_uninstall(
    app: tauri::AppHandle,
    state: tauri::State<'_, Mutex<AppState>>,
    plugin_id: String,
) -> Result<String, String> {
    let result = agent::plugin::market::market_uninstall(&plugin_id).await?;
    // 04-R3：同 plugin_remove——卸载后刷新 agent-tool 物化清单（防幽灵
    // 工具残留，三卸载链同收口）。
    agent::plugin::materialize_agent_tools();
    super::plugins::rebuild_registry(&app, &state);
    Ok(result)
}

/// C2-③ 技能市场：列表（场景分组/搜索/分页）。
#[tauri::command]
pub(crate) async fn skillhub_list(
    scene: Option<String>,
    keyword: Option<String>,
    page: Option<u32>,
    page_size: Option<u32>,
) -> Result<agent::skillhub::SkillhubListResult, String> {
    agent::skillhub::skillhub_list(
        scene.as_deref(),
        keyword.as_deref(),
        page.unwrap_or(1),
        page_size.unwrap_or(20),
    )
    .await
}

/// C2-③ 技能市场：详情。
#[tauri::command]
pub(crate) async fn skillhub_detail(
    slug: String,
) -> Result<agent::skillhub::SkillhubEntry, String> {
    agent::skillhub::skillhub_detail(&slug).await
}

/// C2-③ 技能市场：安装台账（市场「已安装」态）。读不了 / 解析不了 → Err
/// （v0.9.8 评审修复轮 R3，此前恒返回 Ok）：调用方（前端
/// `fetchInstalledLedgers`）按「已装态不明：不推荐、不安装」处理。
#[tauri::command]
pub(crate) fn skillhub_installed() -> Result<std::collections::BTreeMap<String, String>, String> {
    agent::skillhub::skillhub_installed()
}

/// C2-③ 技能市场：安装（下载→校验→注册为 hub 目录形式插件→分发→记台账；
/// 2026-11-14 用户裁决：安装导入 jishu hub 已安装，走 hub 插件链）。
/// v0.9.8 需求5（合并版）：meta 携带 via/title/tags——安装收尾挂 equipment.db。
#[tauri::command]
pub(crate) async fn skillhub_install(
    app: tauri::AppHandle,
    state: tauri::State<'_, Mutex<AppState>>,
    slug: String,
    meta: Option<agent::equipment_db::InstallMeta>,
) -> Result<String, String> {
    let result = agent::skillhub::skillhub_install(&slug).await?;
    let meta = meta.unwrap_or_default();
    let _ = agent::equipment_db::record_install(
        &format!("skillhub:{slug}"),
        meta.via_or_manual(),
        meta.title.as_deref(),
        meta.tags.as_deref(),
    );
    // 插件清单/分发即时刷新（对齐 plugin_create_skill_folder 的安装后处理）。
    super::plugins::rebuild_registry(&app, &state);
    Ok(result)
}

/// C2-③ 技能市场：卸载（hub 插件形态走统一卸载链，另清台账）。
#[tauri::command]
pub(crate) fn skillhub_uninstall(
    app: tauri::AppHandle,
    state: tauri::State<'_, Mutex<AppState>>,
    slug: String,
) -> Result<String, String> {
    if agent::skillhub::hub_plugin_root(&slug).is_some() {
        super::plugins::plugin_remove(app, state, slug.clone())?;
    }
    agent::skillhub::skillhub_uninstall(&slug)
}
