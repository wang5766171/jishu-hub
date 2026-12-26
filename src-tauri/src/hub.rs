// Note: `state.json` 的写入有纪律（D2）：所有「读出来、改一项、写回去」都经
// [`update_state`]——进程内一把锁把读-改-写串起来（同步命令在主线程、异步命令在
// 异步运行时线程，各写各的快照会互相覆盖）；读不出来就报错，绝不拿默认值顶替着
// 写回去。其它 JSON 文件（sessions.json 等）仍是无锁的整文件写。

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

#[cfg(test)]
#[path = "hub_state_tests.rs"]
mod state_tests;

fn hub_dir() -> Result<PathBuf, Box<dyn std::error::Error>> {
    // 需求17（D9 甲）：问 `hub_home()`——显式设了 `JISHU_HUB_HOME` 照设的走，
    // 开发构建缺省落在 `~/.jishu-hub-dev`，不再自己拼用户主目录下的 `~/.jishu-hub`。
    let dir = crate::agent::manifest::hub_home();
    std::fs::create_dir_all(&dir)?;
    Ok(dir)
}

fn read_json<T: for<'de> Deserialize<'de>>(
    path: &PathBuf,
) -> Result<T, Box<dyn std::error::Error>> {
    let content = std::fs::read_to_string(path)?;
    Ok(serde_json::from_str(&content)?)
}

fn write_json<T: Serialize>(path: &Path, data: &T) -> Result<(), Box<dyn std::error::Error>> {
    let json = serde_json::to_string_pretty(data)?;
    crate::util::atomic_write(path, json.as_bytes())?;
    Ok(())
}

#[derive(Debug, Serialize, Deserialize, Default)]
pub struct SessionNames {
    pub names: HashMap<String, String>,
}

fn session_names_path() -> Result<PathBuf, Box<dyn std::error::Error>> {
    Ok(hub_dir()?.join("sessions.json"))
}

pub fn get_session_names() -> Result<HashMap<String, String>, Box<dyn std::error::Error>> {
    let path = session_names_path()?;
    if !path.exists() {
        return Ok(HashMap::new());
    }
    let data: SessionNames = read_json(&path)?;
    Ok(data.names)
}

pub fn rename_session(session_id: String, name: String) -> Result<(), Box<dyn std::error::Error>> {
    let path = session_names_path()?;
    let mut data = if path.exists() {
        read_json::<SessionNames>(&path)?
    } else {
        SessionNames::default()
    };
    data.names.insert(session_id, name);
    write_json(&path, &data)
}

pub fn delete_session_name(session_id: String) -> Result<(), Box<dyn std::error::Error>> {
    let path = session_names_path()?;
    if !path.exists() {
        return Ok(());
    }
    let mut data: SessionNames = read_json(&path)?;
    data.names.remove(&session_id);
    write_json(&path, &data)
}

#[derive(Debug, Serialize, Deserialize, Default)]
pub struct AppState {
    pub last_page: Option<String>,
    pub last_project: Option<String>,
    pub language: Option<String>,
    pub always_on_top: Option<bool>,
    /// 关闭窗口时的行为（v0.10.0 需求7）：ask（首次问，默认）/ tray（最小化到托盘）/
    /// quit（直接退出）。首次关闭弹窗的「记住我的选择」和设置页改的是同一项。
    #[serde(default)]
    pub close_behavior: Option<String>,
    pub theme: Option<String>,
    pub font_size_base: Option<String>,
    pub font_size_prose: Option<String>,
    #[serde(default)]
    pub agent_binary_paths: HashMap<String, String>,
    #[serde(default)]
    pub agent_last_health: HashMap<String, serde_json::Value>,
    /// 上次自动更新检查的时间戳（epoch ms），用于 24h 冷却（v0.7.2 需求 1 / M3.2）。
    #[serde(default)]
    pub last_update_check: Option<i64>,
    /// agent 工具模式（v0.7.3 需求2 P-1）：agent_id -> "full" | "readonly"。
    /// Hub 全局持久化；PiRpc spawn 时按 readonly 追加 --tools 白名单。
    #[serde(default)]
    pub agent_tool_mode: HashMap<String, String>,
    // v0.10.0 需求6-A：这里原有「智能体级」的 agent_thinking_level（agent_id -> 档位），
    // 每次起会话都盖到新会话上——已删。思考等级的权威在 Pi 的会话记录里；旧 state.json
    // 里残留的那个键读入时被忽略、下次写入时自然消失。
    /// v0.10.3 需求23：每家智能体「最近一次选择」的思考档位（agent_id -> 档位）。和上面
    /// 被删的那个不是一回事：这个只在**选档位时**更新、只给**新会话**继承（显示与起会话），
    /// 续聊仍由 Pi 按会话自己的记录恢复——与 v0.10.2 需求8 给模型定的「输入框里选的即
    /// 下次新会话的默认」同语义。发起页选的不写这里（那一屏的模型也是只属于这一次发起）。
    #[serde(default)]
    pub agent_last_thinking_level: HashMap<String, String>,
    /// agent 自动压缩开关（v0.7.4 需求1 A3）：agent_id -> bool。未配置 =
    /// 跟随 agent 自身默认；PiRpc spawn 完成 get_state 后应用。
    #[serde(default)]
    pub agent_auto_compaction: HashMap<String, bool>,
    /// v0.9.7 需求4：首启引导完成标志。None/Some(false) = 未完成（走三步
    /// 引导）；Some(true) = 直接进主界面。首次运行 0.9.7 统一走一遍引导
    ///（全局裁决：不考虑老版本体验，引擎覆盖重装可接受）。
    #[serde(default)]
    pub onboarded: Option<bool>,
    /// v0.9.8 需求6：首启引导选择的场景清单（plugin-scenes id，可多选）。
    /// None/空 = 未选（自定义跳过）——会话输入框场景建议条不提示。
    #[serde(default)]
    pub onboarding_scenes: Option<Vec<String>>,
    /// v0.9.8 需求6：场景建议条关闭标志（用户点 × 后 Some(true)，跨重启
    /// 持久；引导重选场景时重置）。None/Some(false) = 未关闭。
    #[serde(default)]
    pub scene_suggest_dismissed: Option<bool>,
    /// v0.10.1 需求1 A4-3：氛围光（会话内容区背景里两团很淡、慢慢漂的光）。
    /// 它是偏好不是必需——暗色下搭配不当会糊成灰雾，开着还常驻两个合成层——
    /// 所以 None / Some(false) = 关（默认），Some(true) = 开。
    #[serde(default)]
    pub ambient_light: Option<bool>,
    /// v0.10.3 需求32：删除安全基线的阈值与回收目录保留天数（None = 默认值；读写经
    /// `safe_delete::load_settings` / `save_settings`，每项都要在可调范围内）。
    #[serde(default)]
    pub safe_delete: Option<crate::safe_delete::SafeDeleteSettings>,
    /// v0.10.1 需求1 D-7：界面密度（compact 紧凑 / standard 标准 / comfortable 宽松）。
    /// 它是全局外观偏好，不随主题走。None = 没设置过（界面按标准处理）；只存上面三个值，
    /// 别的在落盘前就拦住。
    #[serde(default)]
    pub density: Option<String>,
    // ── v0.9.8 需求5（合并版）：装备推荐配置（六键）。总开关 None = 关
    //（v0.10.1 需求5 起默认关闭、可手动打开：推荐是纯自动的，为了公开透明，
    // 装上不推任何东西，用户在安装引导或管理页打开后才开始）；其余五键
    // None = 开 / 1 / 含第三方——总开关一开，各处按默认值运作。──
    #[serde(default)]
    pub equip_recommend_enabled: Option<bool>,
    #[serde(default)]
    pub equip_recommend_session_card: Option<bool>,
    #[serde(default)]
    pub equip_recommend_session_limit: Option<u32>,
    #[serde(default)]
    pub equip_recommend_input_bar: Option<bool>,
    #[serde(default)]
    pub equip_recommend_market_zone: Option<bool>,
    #[serde(default)]
    pub equip_recommend_third_party: Option<bool>,
}

/// 装备推荐配置视图（需求5 合并版；默认值在此单源）。
pub struct EquipRecommendConfig {
    pub enabled: bool,
    pub session_card: bool,
    pub session_limit: u32,
    pub input_bar: bool,
    pub market_zone: bool,
    pub third_party: bool,
}

/// 默认构造：总开关关，其余开。读不到配置（文件损坏等）时按它处理——读不到
/// 按关，不按全开。
impl Default for EquipRecommendConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            session_card: true,
            session_limit: 1,
            input_bar: true,
            market_zone: true,
            third_party: true,
        }
    }
}

impl EquipRecommendConfig {
    pub fn from_state(s: &AppState) -> Self {
        Self {
            // 从没设置过 = 关（v0.10.1 需求5：默认关闭，可手动打开）。
            enabled: s.equip_recommend_enabled.unwrap_or(false),
            session_card: s.equip_recommend_session_card.unwrap_or(true),
            session_limit: s
                .equip_recommend_session_limit
                .filter(|n| *n > 0)
                .unwrap_or(1),
            input_bar: s.equip_recommend_input_bar.unwrap_or(true),
            market_zone: s.equip_recommend_market_zone.unwrap_or(true),
            third_party: s.equip_recommend_third_party.unwrap_or(true),
        }
    }
}

pub fn equip_recommend_config() -> EquipRecommendConfig {
    load_state()
        .map(|s| EquipRecommendConfig::from_state(&s))
        .unwrap_or_default()
}

/// 配置局部更新（None 字段不动；enabled=false 时其余键保留用户设置，
/// 重开总开关即恢复原配置——不写「关=清空」的破坏语义）。
pub fn set_equip_recommend_config(
    enabled: Option<bool>,
    session_card: Option<bool>,
    session_limit: Option<u32>,
    input_bar: Option<bool>,
    market_zone: Option<bool>,
    third_party: Option<bool>,
) -> Result<(), String> {
    update_state(|state| {
        if let Some(v) = enabled {
            state.equip_recommend_enabled = Some(v);
        }
        if let Some(v) = session_card {
            state.equip_recommend_session_card = Some(v);
        }
        if let Some(v) = session_limit {
            state.equip_recommend_session_limit = Some(v);
        }
        if let Some(v) = input_bar {
            state.equip_recommend_input_bar = Some(v);
        }
        if let Some(v) = market_zone {
            state.equip_recommend_market_zone = Some(v);
        }
        if let Some(v) = third_party {
            state.equip_recommend_third_party = Some(v);
        }
    })
    .map_err(|e| e.to_string())
}

/// 测试用：把 state.json 换到临时目录里（不碰开发机真实的 `~/.jishu-hub`）。
#[cfg(test)]
static STATE_DIR_FOR_TEST: Mutex<Option<PathBuf>> = Mutex::new(None);

/// 测试用：指定 state.json 所在目录；`None` 恢复默认。
#[cfg(test)]
pub fn set_state_dir_for_test(dir: Option<PathBuf>) {
    *STATE_DIR_FOR_TEST.lock().unwrap_or_else(|e| e.into_inner()) = dir;
}

/// 测试用的隔离目录（见 [`set_state_dir_for_test`]）：随用户走的几个小 JSON（state.json、
/// hidden_projects.json、manual_projects.json）在测试里都落在这里，不碰开发机真实的 `~/.jishu-hub`。
#[cfg(test)]
fn isolated_state_dir() -> Option<PathBuf> {
    let dir = STATE_DIR_FOR_TEST
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone();
    if let Some(dir) = &dir {
        std::fs::create_dir_all(dir).ok()?;
    }
    dir
}

fn state_path() -> Result<PathBuf, Box<dyn std::error::Error>> {
    #[cfg(test)]
    if let Some(dir) = isolated_state_dir() {
        return Ok(dir.join("state.json"));
    }
    Ok(hub_dir()?.join("state.json"))
}

/// 读取某 agent 的工具模式：`None` = 从未设置过（前端按 full 默认回退）。
/// 读不出来时报错——不再悄悄当成「没设置过」（D2：那会让界面上显示成默认档）。
pub fn load_agent_tool_mode(agent_id: &str) -> Result<Option<String>, Box<dyn std::error::Error>> {
    Ok(load_state()?.agent_tool_mode.get(agent_id).cloned())
}

/// 设置某 agent 的工具模式并持久化（显式存储含 full 在内的所有选择，
/// 保证读取值与用户选择一致）。
pub fn save_agent_tool_mode(agent_id: &str, mode: &str) -> Result<(), String> {
    update_state(|state| {
        state
            .agent_tool_mode
            .insert(agent_id.to_string(), mode.to_string());
    })
    .map_err(|e| e.to_string())
}

/// 去掉某 agent 的工具模式记录（回到「从未设置过」）。回滚用；本来就没设过也无害。
pub fn remove_agent_tool_mode(agent_id: &str) -> Result<(), String> {
    update_state(|state| {
        state.agent_tool_mode.remove(agent_id);
    })
    .map_err(|e| e.to_string())
}

/// 读取某 agent 的自动压缩偏好（未配置 = 跟随 agent 默认）。
pub fn load_agent_auto_compaction(agent_id: &str) -> Option<bool> {
    load_state()
        .ok()?
        .agent_auto_compaction
        .get(agent_id)
        .copied()
}

/// 设置某 agent 的自动压缩偏好并持久化。
pub fn save_agent_auto_compaction(agent_id: &str, enabled: bool) -> Result<(), String> {
    update_state(|state| {
        state
            .agent_auto_compaction
            .insert(agent_id.to_string(), enabled);
    })
    .map_err(|e| e.to_string())
}

/// 读取某 agent 最近一次选择的思考档位（v0.10.3 需求23：新会话的显示与起会话从这里
/// 继承；None = 这家智能体没选过，新会话照旧用模型自己的缺省档）。
pub fn load_agent_last_thinking_level(agent_id: &str) -> Option<String> {
    load_state()
        .ok()?
        .agent_last_thinking_level
        .get(agent_id)
        .cloned()
}

/// 记录某 agent 最近一次选择的思考档位（输入框里选的即下次新会话的默认——与模型同
/// 语义；发起页选的不走这里）。
pub fn save_agent_last_thinking_level(agent_id: &str, level: &str) -> Result<(), String> {
    update_state(|state| {
        state
            .agent_last_thinking_level
            .insert(agent_id.to_string(), level.to_string());
    })
    .map_err(|e| e.to_string())
}

/// 读不到与「还没有」要分开：文件不存在才是默认值；读不出来（占用、损坏、
/// 权限）原样报错——读的人按默认值处理是读的人的决定，这里不替它决定。
pub fn load_state() -> Result<AppState, Box<dyn std::error::Error>> {
    let path = state_path()?;
    let content = match std::fs::read_to_string(&path) {
        Ok(content) => content,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Ok(AppState::default());
        }
        Err(e) => return Err(e.into()),
    };
    Ok(serde_json::from_str(&content)?)
}

/// state.json 读-改-写的互斥（D2）。同步命令在主线程、异步命令在异步运行时线程：
/// 两个 `save_*` 撞在一起时各读各的快照、后写的盖掉先写的（切了档位读回旧值、
/// 上次打开的项目丢了……）。所有写入都经 [`update_state`]。
static STATE_LOCK: Mutex<()> = Mutex::new(());

/// 读-改-写 state.json 的唯一入口：锁内重新读盘、改、写回。读不出来就报错——
/// 绝不拿默认值顶替着写回去（那会把用户的所有设置一起抹掉）。
pub fn update_state(change: impl FnOnce(&mut AppState)) -> Result<(), Box<dyn std::error::Error>> {
    let _guard = STATE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut state = load_state()?;
    change(&mut state);
    save_state(&state)
}

/// v0.9.7 需求4：首启引导完成标志（Some(true) 即已完成）。
pub fn get_onboarded() -> bool {
    load_state()
        .map(|s| s.onboarded == Some(true))
        .unwrap_or(false)
}

/// 标记引导完成（幂等）。
pub fn set_onboarded(value: bool) -> Result<(), String> {
    update_state(|state| state.onboarded = Some(value)).map_err(|e| e.to_string())
}

/// v0.9.8 需求6：引导选择的场景清单（None/空 = 未选，自定义跳过）。
pub fn get_onboarding_scenes() -> Option<Vec<String>> {
    load_state()
        .ok()
        .and_then(|s| s.onboarding_scenes)
        .filter(|v| !v.is_empty())
}

/// 持久化场景清单（空清单归一为 None——与「未选」同形，避免空态歧义）。
pub fn set_onboarding_scenes(scenes: Vec<String>) -> Result<(), String> {
    update_state(|state| {
        state.onboarding_scenes = if scenes.is_empty() {
            None
        } else {
            Some(scenes)
        };
    })
    .map_err(|e| e.to_string())
}

/// v0.9.8 需求6：场景建议条是否已被用户关闭。
pub fn get_scene_suggest_dismissed() -> bool {
    load_state()
        .map(|s| s.scene_suggest_dismissed == Some(true))
        .unwrap_or(false)
}

/// 场景建议条关闭标志持久化（引导重选场景时前端重置为 false）。
pub fn set_scene_suggest_dismissed(value: bool) -> Result<(), String> {
    update_state(|state| state.scene_suggest_dismissed = Some(value)).map_err(|e| e.to_string())
}

/// v0.10.1 需求1 A4-3：氛围光开没开。没设置过、或状态文件读不出来，都按关算
///（读不出来时不拿默认值写回去——只在内存里按关处理）。
pub fn get_ambient_light() -> bool {
    load_state()
        .map(|s| s.ambient_light == Some(true))
        .unwrap_or(false)
}

/// 氛围光开关持久化（外观页的开关；读不出来就报错，不拿默认值顶替着写回去）。
pub fn set_ambient_light(value: bool) -> Result<(), String> {
    update_state(|state| state.ambient_light = Some(value)).map_err(|e| e.to_string())
}

/// 整份写回。只在 [`update_state`] 的锁内调用——单独调用会把别的写入者刚写的
/// 改动盖掉。
fn save_state(state: &AppState) -> Result<(), Box<dyn std::error::Error>> {
    let path = state_path()?;
    write_json(&path, state)
}

pub fn migrate_v0_5_0() -> Result<(), Box<dyn std::error::Error>> {
    let session_path = session_names_path()?;
    if session_path.exists() {
        let mut data: SessionNames = read_json(&session_path)?;
        let legacy_names: Vec<(String, String)> = data
            .names
            .iter()
            .filter(|(key, _)| !key.contains(':'))
            .map(|(key, value)| (key.clone(), value.clone()))
            .collect();
        let mut changed = false;
        for (key, value) in legacy_names {
            let namespaced = format!("claude-code:{key}");
            if let std::collections::hash_map::Entry::Vacant(entry) = data.names.entry(namespaced) {
                entry.insert(value);
                changed = true;
            }
        }
        if changed {
            write_json(&session_path, &data)?;
        }
    }

    // v0.7.0：全局 active_agent_id 概念已移除（需求一：智能体切换去全局化）。
    // 旧 state.json 中的 active_agent_id 字段会被 serde 静默忽略（AppState 未启用
    // deny_unknown_fields），无需数据迁移。
    Ok(())
}

pub fn load_language() -> Result<Option<String>, Box<dyn std::error::Error>> {
    let state = load_state()?;
    Ok(state.language)
}

pub fn save_language(lang: &str) -> Result<(), Box<dyn std::error::Error>> {
    // 值没变就不写盘：前端每次启动挂载都会同步一次界面语言（收口批二轮评审），不必每次都原子写一遍
    if load_state()?.language.as_deref() == Some(lang) {
        return Ok(());
    }
    update_state(|state| state.language = Some(lang.to_string()))
}

/// 读取关闭窗口时的行为（没设过 = None，由调用方按「问」处理）。
pub fn load_close_behavior() -> Result<Option<String>, Box<dyn std::error::Error>> {
    Ok(load_state()?.close_behavior)
}

/// 保存关闭窗口时的行为（合法值由调用方校验）。
pub fn save_close_behavior(value: &str) -> Result<(), Box<dyn std::error::Error>> {
    update_state(|state| state.close_behavior = Some(value.to_string()))
}

pub fn load_always_on_top() -> Result<bool, Box<dyn std::error::Error>> {
    let state = load_state();
    Ok(state.unwrap_or_default().always_on_top.unwrap_or(false))
}

pub fn save_always_on_top(value: bool) -> Result<(), Box<dyn std::error::Error>> {
    update_state(|state| state.always_on_top = Some(value))
}

pub fn load_last_project() -> Result<Option<String>, Box<dyn std::error::Error>> {
    let state = load_state()?;
    Ok(state.last_project)
}

pub fn save_last_project(encoded_name: &str) -> Result<(), Box<dyn std::error::Error>> {
    update_state(|state| state.last_project = Some(encoded_name.to_string()))
}

/// 读取上次自动更新检查时间戳（epoch ms）。
pub fn load_last_update_check() -> Option<i64> {
    load_state().ok().and_then(|s| s.last_update_check)
}

/// 记录本次自动更新检查时间戳（v0.7.2 需求 1 / M3.2 冷却用）。
pub fn save_last_update_check(ts: i64) -> Result<(), Box<dyn std::error::Error>> {
    update_state(|state| state.last_update_check = Some(ts))
}

pub fn load_font_sizes() -> Result<(Option<String>, Option<String>), Box<dyn std::error::Error>> {
    let state = load_state()?;
    Ok((state.font_size_base, state.font_size_prose))
}

pub fn save_font_sizes(base: &str, prose: &str) -> Result<(), Box<dyn std::error::Error>> {
    update_state(|state| {
        state.font_size_base = Some(base.to_string());
        state.font_size_prose = Some(prose.to_string());
    })
}

/// v0.10.1 需求1 D-7：界面密度。没设置过 = None（界面按标准处理）；状态文件读不出来就报错，
/// 不拿默认值顶替。
pub fn load_density() -> Result<Option<String>, Box<dyn std::error::Error>> {
    Ok(load_state()?.density)
}

/// 界面密度持久化（外观页三选一）。只有三个合法档位，别的值在落盘前拦住（fail loud）；
/// 状态文件读不出来同样报错，不拿默认值写回去。
pub fn save_density(value: &str) -> Result<(), Box<dyn std::error::Error>> {
    if !matches!(value, "compact" | "standard" | "comfortable") {
        return Err(
            format!("不合法的密度档位: {value}（合法：compact / standard / comfortable）").into(),
        );
    }
    update_state(|state| state.density = Some(value.to_string()))
}

#[derive(Debug, Serialize, Deserialize, Default)]
pub struct HiddenProjects {
    pub encoded_names: Vec<String>,
}

fn hidden_projects_path() -> Result<PathBuf, Box<dyn std::error::Error>> {
    // 测试与 state.json 共用同一个隔离目录（见 state_path 的说明）。
    #[cfg(test)]
    if let Some(dir) = isolated_state_dir() {
        return Ok(dir.join("hidden_projects.json"));
    }
    Ok(hub_dir()?.join("hidden_projects.json"))
}

pub fn hide_project(encoded_name: &str) -> Result<(), Box<dyn std::error::Error>> {
    let path = hidden_projects_path()?;
    let mut data = if path.exists() {
        read_json::<HiddenProjects>(&path)?
    } else {
        HiddenProjects::default()
    };
    if !data.encoded_names.contains(&encoded_name.to_string()) {
        data.encoded_names.push(encoded_name.to_string());
    }
    write_json(&path, &data)
}

pub fn unhide_project(encoded_name: &str) -> Result<(), Box<dyn std::error::Error>> {
    let path = hidden_projects_path()?;
    if !path.exists() {
        return Ok(());
    }
    let mut data: HiddenProjects = read_json(&path)?;
    data.encoded_names.retain(|e| e != encoded_name);
    write_json(&path, &data)
}

pub fn is_project_hidden(encoded_name: &str) -> Result<bool, Box<dyn std::error::Error>> {
    let path = hidden_projects_path()?;
    if !path.exists() {
        return Ok(false);
    }
    let data: HiddenProjects = read_json(&path)?;
    Ok(data.encoded_names.contains(&encoded_name.to_string()))
}

/// 一次性加载全部隐藏项目 encoded_name 集合（v0.7.2 需求 1 / M4.1）。
/// 供扫描时批量判断，避免每个项目都重读 hidden_projects.json（N 项目 = N 次磁盘读）。
pub fn load_hidden_set() -> std::collections::HashSet<String> {
    let path = match hidden_projects_path() {
        Ok(p) => p,
        Err(_) => return std::collections::HashSet::new(),
    };
    if !path.exists() {
        return std::collections::HashSet::new();
    }
    match read_json::<HiddenProjects>(&path) {
        Ok(data) => data.encoded_names.into_iter().collect(),
        Err(_) => std::collections::HashSet::new(),
    }
}

// --- Manual Projects ---

#[derive(Debug, Serialize, Deserialize, Default)]
pub struct ManualProjects {
    #[serde(default)]
    pub paths: Vec<String>,
}

fn manual_projects_path() -> Result<PathBuf, Box<dyn std::error::Error>> {
    // 测试与 state.json 共用同一个隔离目录（见 set_state_dir_for_test 的说明）——登记簿也是随用户走的数据，
    // 测试往里写就是往开发机真实的项目清单里写。
    #[cfg(test)]
    if let Some(dir) = isolated_state_dir() {
        return Ok(dir.join("manual_projects.json"));
    }
    Ok(hub_dir()?.join("manual_projects.json"))
}

pub fn add_manual_project(path: &str) -> Result<(), Box<dyn std::error::Error>> {
    let path_obj = manual_projects_path()?;
    let mut data = if path_obj.exists() {
        read_json::<ManualProjects>(&path_obj)?
    } else {
        ManualProjects::default()
    };
    if !data.paths.contains(&path.to_string()) {
        data.paths.push(path.to_string());
    }
    write_json(&path_obj, &data)
}
pub fn load_manual_projects() -> Result<Vec<String>, Box<dyn std::error::Error>> {
    let path = manual_projects_path()?;
    if !path.exists() {
        return Ok(Vec::new());
    }
    let data: ManualProjects = read_json(&path)?;
    Ok(data.paths)
}

// --- ProjectMeta (custom names, tags, notes) ---

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct ProjectMeta {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub custom_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tags: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub notes: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct ProjectMetas {
    #[serde(default)]
    pub metas: HashMap<String, ProjectMeta>,
}

fn project_metas_path() -> Result<PathBuf, Box<dyn std::error::Error>> {
    Ok(hub_dir()?.join("project_meta.json"))
}

pub fn load_project_metas() -> Result<HashMap<String, ProjectMeta>, Box<dyn std::error::Error>> {
    let path = project_metas_path()?;
    if !path.exists() {
        return Ok(HashMap::new());
    }
    let metas: ProjectMetas = read_json(&path)?;
    Ok(metas.metas)
}

pub fn save_project_meta(
    encoded_name: &str,
    meta: ProjectMeta,
) -> Result<(), Box<dyn std::error::Error>> {
    let path = project_metas_path()?;
    let mut metas = if path.exists() {
        read_json::<ProjectMetas>(&path)?
    } else {
        ProjectMetas::default()
    };

    // If meta is all None/default, remove the entry
    if meta.custom_name.is_none() && meta.tags.is_none() && meta.notes.is_none() {
        metas.metas.remove(encoded_name);
    } else {
        metas.metas.insert(encoded_name.to_string(), meta);
    }

    write_json(&path, &metas)
}

// --- Project Merges ---

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct ProjectMerges {
    #[serde(default)]
    pub merges: HashMap<String, Vec<String>>,
}
fn project_merges_path() -> Result<PathBuf, Box<dyn std::error::Error>> {
    Ok(hub_dir()?.join("project_merges.json"))
}
pub fn load_project_merges() -> Result<ProjectMerges, Box<dyn std::error::Error>> {
    let path = project_merges_path()?;
    if !path.exists() {
        return Ok(ProjectMerges::default());
    }
    read_json(&path)
}

fn save_project_merges(merges: &ProjectMerges) -> Result<(), Box<dyn std::error::Error>> {
    write_json(&project_merges_path()?, merges)
}

pub fn merge_projects_logical(
    primary: &str,
    secondaries: Vec<String>,
) -> Result<(), Box<dyn std::error::Error>> {
    let mut merges = load_project_merges()?;

    // First, remove all secondaries from being primaries themselves
    for s in &secondaries {
        merges.merges.remove(s);
    }

    // Then, add secondaries to the primary's list
    let existing = merges.merges.entry(primary.to_string()).or_default();
    for s in secondaries {
        if !existing.contains(&s) {
            existing.push(s);
        }
    }

    save_project_merges(&merges)
}

pub fn split_project(primary: &str) -> Result<(), Box<dyn std::error::Error>> {
    let mut merges = load_project_merges()?;
    merges.merges.remove(primary);
    save_project_merges(&merges)
}

pub fn get_merged_secondaries(primary: &str) -> Result<Vec<String>, Box<dyn std::error::Error>> {
    let merges = load_project_merges()?;
    Ok(merges.merges.get(primary).cloned().unwrap_or_default())
}

/// Get all secondary encoded names across all merges
pub fn get_all_secondaries() -> Result<Vec<String>, Box<dyn std::error::Error>> {
    let merges = load_project_merges()?;
    Ok(merges.merges.values().flatten().cloned().collect())
}
// --- Terminal Session Tracking ---

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TerminalSessionInfo {
    pub pid: u32,
    pub project_path: String,
    pub started_at: String,
    #[serde(default)]
    pub agent_id: Option<String>,
    #[serde(default)]
    pub window_id: Option<String>,
}

#[derive(Debug, Serialize, Deserialize, Default)]
pub struct TerminalSessions {
    pub sessions: HashMap<String, TerminalSessionInfo>,
}

fn terminal_sessions_path() -> Result<PathBuf, Box<dyn std::error::Error>> {
    Ok(hub_dir()?.join("terminal_sessions.json"))
}

pub fn register_terminal_session(
    session_id: String,
    pid: u32,
    project_path: String,
    agent_id: String,
    window_id: String,
) -> Result<(), Box<dyn std::error::Error>> {
    let path = terminal_sessions_path()?;
    let mut sessions: TerminalSessions = if path.exists() {
        read_json(&path)?
    } else {
        TerminalSessions::default()
    };
    sessions.sessions.insert(
        session_id,
        TerminalSessionInfo {
            pid,
            project_path,
            agent_id: Some(agent_id),
            window_id: Some(window_id),
            started_at: chrono::Utc::now().to_rfc3339(),
        },
    );
    write_json(&path, &sessions)
}

/// Find a running terminal for the given session by searching process command lines.
/// More reliable than PID tracking because wt.exe may delegate to existing WindowsTerminal.exe
/// and the spawned PID dies immediately.
pub fn find_session_terminal(
    session_id: &str,
) -> Result<Option<TerminalSessionInfo>, Box<dyn std::error::Error>> {
    if let Some(pid) = find_process_by_resume(session_id)? {
        let path = terminal_sessions_path()?;
        let mut sessions: TerminalSessions = if path.exists() {
            read_json(&path)?
        } else {
            TerminalSessions::default()
        };
        let info = TerminalSessionInfo {
            pid,
            project_path: sessions
                .sessions
                .get(session_id)
                .map(|s| s.project_path.clone())
                .unwrap_or_default(),
            started_at: sessions
                .sessions
                .get(session_id)
                .map(|s| s.started_at.clone())
                .unwrap_or_else(|| chrono::Utc::now().to_rfc3339()),
            agent_id: sessions
                .sessions
                .get(session_id)
                .and_then(|s| s.agent_id.clone()),
            window_id: sessions
                .sessions
                .get(session_id)
                .and_then(|s| s.window_id.clone()),
        };
        sessions
            .sessions
            .insert(session_id.to_string(), info.clone());
        write_json(&path, &sessions)?;
        Ok(Some(info))
    } else {
        let path = terminal_sessions_path()?;
        if path.exists() {
            let mut sessions: TerminalSessions = read_json(&path)?;
            if sessions.sessions.remove(session_id).is_some() {
                write_json(&path, &sessions)?;
            }
        }
        Ok(None)
    }
}

/// Focus the Windows Terminal window for a given session using its named window.
pub fn focus_session_terminal(session_id: &str) -> Result<bool, Box<dyn std::error::Error>> {
    #[cfg(target_os = "windows")]
    {
        let mut candidates = Vec::new();
        let path = terminal_sessions_path()?;
        if path.exists() {
            let sessions: TerminalSessions = read_json(&path)?;
            if let Some(info) = sessions.sessions.get(session_id) {
                if let Some(window_id) = &info.window_id {
                    candidates.push(window_id.clone());
                }
                if let Some(agent_id) = &info.agent_id {
                    candidates.push(crate::agent::command_config::terminal_window_id(
                        agent_id, session_id,
                    ));
                }
            }
        }
        candidates.extend([
            crate::agent::command_config::terminal_window_id("claude-code", session_id),
            crate::agent::command_config::terminal_window_id("codex", session_id),
            crate::agent::command_config::terminal_window_id("opencode", session_id),
        ]);
        candidates.sort();
        candidates.dedup();

        for window_name in candidates {
            let output = std::process::Command::new("wt")
                .args(["-w", &window_name, "focus-tab"])
                .output()?;
            if output.status.success() {
                return Ok(true);
            }
        }
        Ok(false)
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = session_id;
        Ok(false)
    }
}

fn find_process_by_resume(session_id: &str) -> Result<Option<u32>, Box<dyn std::error::Error>> {
    if !crate::agent::command_config::is_safe_session_id(session_id) {
        return Ok(None);
    }
    #[cfg(target_os = "windows")]
    {
        let marker_filter = crate::agent::command_config::resume_markers(session_id)
            .into_iter()
            .map(|marker| {
                let escaped = marker
                    .replace('\'', "''")
                    .replace('[', "`[")
                    .replace(']', "`]")
                    .replace('*', "`*")
                    .replace('?', "`?");
                format!("$_.CommandLine -like '*{}*'", escaped)
            })
            .collect::<Vec<_>>()
            .join(" -or ");
        let mut command = std::process::Command::new("powershell");
        let output = crate::process_command::std_no_window(
            command.args([
                "-NoProfile", "-NonInteractive", "-Command",
                &format!(
                    "$p = Get-CimInstance Win32_Process | Where-Object {{ ({}) -and $_.Name -ne 'powershell.exe' -and $_.Name -ne 'bash.exe' }}; if ($p) {{ ($p | Select-Object -First 1).ProcessId }}",
                    marker_filter
                ),
            ]),
        )
            .output()?;
        if output.status.success() {
            let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
            if !stdout.is_empty() {
                if let Ok(pid) = stdout.lines().next().unwrap_or("").trim().parse::<u32>() {
                    return Ok(Some(pid));
                }
            }
        }
        Ok(None)
    }
    #[cfg(not(target_os = "windows"))]
    {
        let pattern = crate::agent::command_config::resume_markers(session_id).join("|");
        let output = std::process::Command::new("pgrep")
            .args(["-f", &pattern])
            .output()?;
        if output.status.success() {
            let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
            if let Some(pid_str) = stdout.lines().next() {
                if let Ok(pid) = pid_str.trim().parse::<u32>() {
                    return Ok(Some(pid));
                }
            }
        }
        Ok(None)
    }
}

pub fn cleanup_dead_sessions() -> Result<u32, Box<dyn std::error::Error>> {
    let path = terminal_sessions_path()?;
    let mut sessions: TerminalSessions = if path.exists() {
        read_json(&path)?
    } else {
        TerminalSessions::default()
    };
    let before = sessions.sessions.len();
    sessions.sessions.retain(|session_id, _info| {
        find_process_by_resume(session_id)
            .map(|r| r.is_some())
            .unwrap_or(false)
    });
    let removed = (before - sessions.sessions.len()) as u32;
    write_json(&path, &sessions)?;
    Ok(removed)
}

// --- Config Templates ---

/// 模版类型定义（数据内聚在各 adapter 的 config_templates() 中——
/// v0.7.4 审查 A4：claude 模版已迁回 claude_code.rs，hub 层只留契约类型）。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ConfigTemplate {
    pub id: String,
    pub name: String,
    pub description: String,
    pub config: serde_json::Value,
    /// 应用前需要用户补填信息（密钥/模型等）。由各 adapter 在
    /// config_templates() 中声明——前端据此决定是否弹出补填对话框，
    /// 适配层驱动，前端不按 agent 写死判断（声明驱动，不问身份）。
    #[serde(default)]
    pub requires_fill: bool,
    /// 模型库写入声明（v0.7.5 需求6）：Some = 应用本模版时除 config（经
    /// save_config 写 agent 配置）外，还需经模型库通道（set_models_config）
    /// 写入渠道/模型。值为模型库增量骨架（`{ "providers": {} }` = 渠道由
    /// 用户在补填弹窗选择服务商预设后组装，前端与模型设置页共用同一预设
    /// 注册表）；adapter 也可直接预置渠道数据作为预填。不声明则不触碰模型库。
    #[serde(default)]
    pub model_store_patch: Option<serde_json::Value>,
}

// --- User Presets (per-agent) ---

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Preset {
    pub id: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub config: serde_json::Value,
    #[serde(rename = "createdAt")]
    pub created_at: String,
}

#[derive(Debug, Serialize, Deserialize, Default)]
struct Presets {
    presets: Vec<Preset>,
}

fn presets_path(agent_id: &str) -> Result<PathBuf, Box<dyn std::error::Error>> {
    Ok(hub_dir()?.join("presets").join(format!("{agent_id}.json")))
}

pub fn list_presets(agent_id: &str) -> Result<Vec<Preset>, Box<dyn std::error::Error>> {
    let path = presets_path(agent_id)?;
    if !path.exists() {
        return Ok(Vec::new());
    }
    let data: Presets = read_json(&path)?;
    Ok(data.presets)
}

pub fn save_preset(agent_id: &str, preset: Preset) -> Result<(), Box<dyn std::error::Error>> {
    let path = presets_path(agent_id)?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let mut data = if path.exists() {
        read_json::<Presets>(&path)?
    } else {
        Presets::default()
    };
    if let Some(idx) = data.presets.iter().position(|p| p.id == preset.id) {
        data.presets[idx] = preset;
    } else {
        data.presets.push(preset);
    }
    let json = serde_json::to_string_pretty(&data)?;
    std::fs::write(&path, json)?;
    Ok(())
}

pub fn delete_preset(agent_id: &str, id: &str) -> Result<(), Box<dyn std::error::Error>> {
    let path = presets_path(agent_id)?;
    let mut data = if path.exists() {
        read_json::<Presets>(&path)?
    } else {
        return Ok(());
    };
    data.presets.retain(|p| p.id != id);
    let json = serde_json::to_string_pretty(&data)?;
    std::fs::write(&path, json)?;
    Ok(())
}
