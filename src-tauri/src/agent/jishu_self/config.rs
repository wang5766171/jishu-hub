use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::PathBuf;

use crate::config::{BackupEntry, McpServerConfig};

/// Pi RetrySettings（settings-manager.ts:29-34）中与行为页相关的子集。
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct PiRetrySettings {
    pub enabled: Option<bool>,
    pub max_retries: Option<u32>,
    #[serde(
        rename = "baseDelayMs",
        skip_serializing_if = "Option::is_none",
        default
    )]
    pub base_delay_ms: Option<u64>,
}

/// Jishu self-agent config schema. Independent of ClaudeConfig — each agent
/// owns its own file format, struct, and CRUD path.
///
/// Pi Settings 真实字段（v0.7.4 R15 死字段整改：activeModel/temperature/
/// maxTokens/thinkingEnabled/permissions/skipDangerous/verbose/maxTurns
/// 均不在 Pi Settings schema 中，已删除——历史文件里的这些键经合并逻辑
/// 原样保留、Pi 忽略）。真活的全局默认模型/激活模型在 Hub 侧
///（~/.jishu-hub/settings.json）与 models.json。
/// v0.7.5：补回 Pi schema 中行为相关的真实字段 compaction/defaultTools/
/// retry（R15 只保留了 defaultThinkingLevel，行为页设置项不完整）；
/// 移除死字段 contextCompaction 与 env/systemInstructions/globalMemory
///（v0.7.4 审查 C1：经 Pi settings schema 复核确认均不存在，历史键
/// 原样保留、Pi 忽略）。
/// v0.10.0 需求6 装包后反馈第 4 条：全局的 defaultThinkingLevel 退役——默认思考
/// 档位按模型设（`modelThinkingLevels`，见 `set_model_thinking_level`），
/// 落盘里的旧值经 [`RETIRED_KEYS`] 剔除。按模型的那张表不设成这里的字段：
/// 它是模型的配置，只在原始 JSON 里读写（通用配置视图不带它，见 [`config_view`]）。
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct JishuConfig {
    /// Pi CompactionSettings：全局默认上下文压缩策略（项目级深合并覆盖）。
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub compaction: Option<crate::project_config::ProjectCompaction>,

    /// Pi defaultTools：初始激活的内置工具集（全集 read/bash/edit/write/
    /// grep/find/ls + powershell[Windows，v0.9.1 需求3 #3]；未设置时 Pi 默认
    /// read/bash/edit/write）。
    #[serde(
        rename = "defaultTools",
        skip_serializing_if = "Option::is_none",
        default
    )]
    pub default_tools: Option<Vec<String>>,

    /// Pi RetrySettings：模型请求失败重试策略。
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub retry: Option<PiRetrySettings>,

    pub mcp_servers: Option<HashMap<String, McpServerConfig>>,

    pub theme: Option<String>,
}

fn jishu_dir() -> Result<PathBuf, Box<dyn std::error::Error>> {
    super::paths::agent_dir()
}

pub fn jishu_config_path() -> Result<PathBuf, Box<dyn std::error::Error>> {
    super::paths::settings_path()
}

fn jishu_backup_dir() -> Result<PathBuf, Box<dyn std::error::Error>> {
    super::paths::backups_dir()
}

/// 键级 upsert/remove jishu-hub（纯函数可单测）：Some = 写自家条目（用户
/// 自建同名条目 args 形态不符则保护不动）；None = 回收自家（仅形态属自家）。
fn upsert_hub_entry_in_root(
    root: &mut serde_json::Value,
    entry: Option<&serde_json::Value>,
) -> Result<(), Box<dyn std::error::Error>> {
    use crate::agent::mcp_server::HUB_MCP_ENTRY_NAME;
    if root.get("mcpServers").and_then(|v| v.as_object()).is_none() {
        root["mcpServers"] = serde_json::json!({});
    }
    let servers = root
        .get_mut("mcpServers")
        .and_then(|v| v.as_object_mut())
        .expect("mcpServers object just ensured");
    let looks_ours = |v: &serde_json::Value| -> bool {
        let args = v.get("args").and_then(|a| a.as_array());
        matches!(args, Some(a)
            if a.len() >= 2
                && a[0].as_str() == Some("mcp")
                && a[1].as_str() == Some("serve"))
    };
    match entry {
        Some(e) => {
            let overwrite = servers
                .get(HUB_MCP_ENTRY_NAME)
                .map(looks_ours)
                .unwrap_or(true);
            if overwrite {
                servers.insert(HUB_MCP_ENTRY_NAME.to_string(), e.clone());
            }
        }
        None => {
            if servers
                .get(HUB_MCP_ENTRY_NAME)
                .map(looks_ours)
                .unwrap_or(false)
            {
                servers.remove(HUB_MCP_ENTRY_NAME);
            }
        }
    }
    Ok(())
}

/// user-global standard MCP（`~/.config/mcp/mcp.json`）的 jishu-hub 键级
/// 管理：Some(entry) = upsert 自家条目；None = 回收自家条目（同名用户自建
/// 条目 args 形态不符则保留）。其余键原样保留（共享标准位）。
fn upsert_standard_global_mcp(
    entry: Option<&crate::config::McpServerConfig>,
) -> Result<(), Box<dyn std::error::Error>> {
    let path = super::paths::standard_global_mcp_path()?;
    super::paths::assert_write_stays_in_test_home(&path);
    let mut root: serde_json::Value = if path.exists() {
        serde_json::from_str(&std::fs::read_to_string(&path)?)
            .unwrap_or_else(|_| serde_json::json!({"mcpServers": {}}))
    } else {
        serde_json::json!({"mcpServers": {}})
    };
    upsert_hub_entry_in_root(
        &mut root,
        entry.map(serde_json::to_value).transpose()?.as_ref(),
    )?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let content = serde_json::to_string_pretty(&root)?;
    crate::util::atomic_write(&path, content.as_bytes())?;
    Ok(())
}

/// Sync mcpServers from JishuConfig to ~/.jishu-agent/agent/mcp.json.
/// v0.9.5 需求11（pi 1.1.0）：该路径即 pi 原生 MCP 的用户级配置（configDir
/// 下）——pi 原生 client 直接读取。同步改为**键级 upsert/remove**：只管
/// jishu-hub 键（hub 配置面开→写入；关→回收），用户经 `pi mcp add` 等方式
/// 自行添加的其他 server 条目原样保留（此前全量重建会覆盖用户条目）。
/// user-global standard（~/.config/mcp/mcp.json）仍键级同步（通用标准位，
/// 其他 MCP client 共享，pi 原生不读但无害）。
pub fn sync_mcp_json(config: &JishuConfig) -> Result<(), Box<dyn std::error::Error>> {
    let hub_entry = config
        .mcp_servers
        .as_ref()
        .and_then(|m| m.get(crate::agent::mcp_server::HUB_MCP_ENTRY_NAME).cloned());
    upsert_standard_global_mcp(hub_entry.as_ref())?;

    let mcp_path = super::paths::mcp_json_path()?;
    super::paths::assert_write_stays_in_test_home(&mcp_path);

    let mut root: serde_json::Value = if mcp_path.exists() {
        std::fs::read_to_string(&mcp_path)?
            .parse()
            .unwrap_or_else(|_| serde_json::json!({"mcpServers": {}}))
    } else {
        serde_json::json!({"mcpServers": {}})
    };
    if !root
        .get("mcpServers")
        .map(|v| v.is_object())
        .unwrap_or(false)
    {
        root["mcpServers"] = serde_json::json!({});
    }
    match hub_entry {
        Some(entry) => {
            root["mcpServers"][crate::agent::mcp_server::HUB_MCP_ENTRY_NAME] =
                serde_json::to_value(entry)?;
        }
        None => {
            if let Some(servers) = root.get_mut("mcpServers").and_then(|v| v.as_object_mut()) {
                servers.remove(crate::agent::mcp_server::HUB_MCP_ENTRY_NAME);
            }
        }
    }
    crate::util::atomic_write(&mcp_path, serde_json::to_string_pretty(&root)?.as_bytes())?;
    Ok(())
}

/// Pi 原生项目级设置：`<project>/.jishu-agent/settings.json`（深合并覆盖全局；
/// 字段为 Pi Settings schema：defaultModel / defaultThinkingLevel 等，
/// 不含 permissions/env——行为参数块那些字段 Pi 并不读取）。
///
/// 路径依据：fork 的 `piConfig.configDir = ".jishu-agent"`（package.json），
/// Pi `FileSettingsStorage` 取 `join(cwd, CONFIG_DIR_NAME, "settings.json")`
///（settings-manager.js:47）。v0.7.4 R16 误按上游 `.pi` 目录名核查，
/// 写入目录 Pi 从未读取（v0.7.5 需求3 修正，不留兼容）。
pub fn pi_project_settings_path(project_path: &str) -> Result<PathBuf, Box<dyn std::error::Error>> {
    Ok(std::path::Path::new(project_path)
        .join(".jishu-agent")
        .join("settings.json"))
}

pub fn load_pi_project_settings_raw(
    project_path: &str,
) -> Result<serde_json::Value, Box<dyn std::error::Error>> {
    let path = pi_project_settings_path(project_path)?;
    if !path.exists() {
        return Ok(serde_json::json!({}));
    }
    let content = std::fs::read_to_string(&path)?;
    if content.trim().is_empty() {
        return Ok(serde_json::json!({}));
    }
    Ok(serde_json::from_str(&content)?)
}

/// 写项目 .jishu-agent/settings.json：只改 defaultModel / defaultThinkingLevel /
/// compaction 三组键，其余（含用户手写的 Pi 字段）原样保留；null = 删除该键。
pub fn save_pi_project_settings_fields(
    project_path: &str,
    model: Option<&str>,
    thinking_level: Option<&str>,
    compaction: Option<&crate::project_config::ProjectCompaction>,
) -> Result<(), Box<dyn std::error::Error>> {
    let path = pi_project_settings_path(project_path)?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let mut value = load_pi_project_settings_raw(project_path)?;
    let obj = value
        .as_object_mut()
        .ok_or("project settings.json must be an object")?;
    // Pi 按 (defaultProvider, defaultModel) 二元组解析（model-resolver.ts:671），
    // "provider/model" 拆分写入；None/无法拆分 = 删除整组。
    match model.and_then(|m| m.split_once('/')) {
        Some((provider, model_id)) if !model_id.is_empty() => {
            obj.insert("defaultProvider".to_string(), serde_json::json!(provider));
            obj.insert("defaultModel".to_string(), serde_json::json!(model_id));
        }
        _ => {
            obj.remove("defaultProvider");
            obj.remove("defaultModel");
        }
    }
    match thinking_level {
        Some(l) if !l.is_empty() => {
            obj.insert("defaultThinkingLevel".to_string(), serde_json::json!(l));
        }
        _ => {
            obj.remove("defaultThinkingLevel");
        }
    }
    match compaction {
        Some(c) => {
            obj.insert("compaction".to_string(), serde_json::to_value(c)?);
        }
        None => {
            obj.remove("compaction");
        }
    }
    crate::util::atomic_write(&path, serde_json::to_string_pretty(&value)?.as_bytes())?;
    Ok(())
}

/// v0.9.1 需求13 测试期补充：重试默认值固化——pi 对未配置的 retry 段
/// 原生回退 maxRetries=3（settings-manager getRetrySettings `?? 3`），
/// hub 产品默认（10 次）必须落盘才触达（模板只影响应用模板/新配置，
/// 存量未配置用户实测仍 3 次）。启动时幂等调用：retry 段缺失 → 写入完整
/// 默认 {enabled: true, maxRetries: 10, baseDelayMs: 2000}；retry 段存在
/// 但缺 maxRetries → 仅补 maxRetries=10（enabled/baseDelayMs 的显式选择
/// 不覆盖）；已显式配置任何 maxRetries → 不动。
pub fn ensure_default_retry_settings() {
    let Ok(mut v) = load_jishu_config() else {
        return;
    };
    if ensure_default_retry_in_value(&mut v) {
        let _ = save_jishu_config(&v);
    }
}

/// 纯函数（测试注入）：返回是否发生写入。
fn ensure_default_retry_in_value(v: &mut serde_json::Value) -> bool {
    let Some(obj) = v.as_object_mut() else {
        return false;
    };
    match obj.get("retry").and_then(|r| r.as_object()).cloned() {
        None => {
            obj.insert(
                "retry".to_string(),
                serde_json::json!({ "enabled": true, "maxRetries": 10, "baseDelayMs": 2000 }),
            );
            true
        }
        Some(retry) => {
            if retry.contains_key("maxRetries") {
                return false;
            }
            let mut merged = retry;
            merged.insert("maxRetries".to_string(), serde_json::json!(10));
            obj.insert("retry".to_string(), serde_json::Value::Object(merged));
            true
        }
    }
}

/// 保温模式的三个取值（pi 设置里的 `cacheWarming`）。
pub const CACHE_WARMING_MODES: [&str; 3] = ["off", "streaming", "idle"];
const CACHE_WARMING_KEY: &str = "cacheWarming";
/// hub 的默认保温模式（v0.10.1 需求1 C-4）。pi 自己的默认是 `idle`（空闲也保温）——hub 的会话进程
/// 常驻，空闲时会真的保温花钱，所以 hub 这边默认收成「只在生成时保温」。用户选过的值不碰。
const DEFAULT_CACHE_WARMING: &str = "streaming";

/// 设置里存的保温模式：没设、或者不是三个合法值之一 → None。
pub(super) fn stored_cache_warming_in(value: &serde_json::Value) -> Option<&'static str> {
    let mode = value.get(CACHE_WARMING_KEY)?.as_str()?;
    CACHE_WARMING_MODES.iter().copied().find(|m| *m == mode)
}

/// 实际生效的保温模式：存了合法值用它，否则 hub 的默认。进程启动签名也按它算。
pub(super) fn effective_cache_warming_in(value: &serde_json::Value) -> &'static str {
    stored_cache_warming_in(value).unwrap_or(DEFAULT_CACHE_WARMING)
}

/// 启动时幂等调用（v0.10.1 需求1 C-4）：`cacheWarming` 键缺失 → 写入 hub 的默认。
/// **只在键缺失时写**：用户已经选过的值（包括不认识的值）都不覆盖。
pub fn ensure_default_cache_warming() {
    let Ok(mut v) = load_jishu_config() else {
        return;
    };
    if ensure_default_cache_warming_in_value(&mut v) {
        let _ = save_jishu_config(&v);
    }
}

/// 纯函数（测试注入）：返回是否发生写入。
fn ensure_default_cache_warming_in_value(v: &mut serde_json::Value) -> bool {
    let Some(obj) = v.as_object_mut() else {
        return false;
    };
    if obj.contains_key(CACHE_WARMING_KEY) {
        return false;
    }
    obj.insert(
        CACHE_WARMING_KEY.to_string(),
        serde_json::json!(DEFAULT_CACHE_WARMING),
    );
    true
}

/// 设置文件本身的内容，没做任何剔除（文件不存在 = 空对象）。通用配置视图、按模型的默认思考档位、
/// 进程启动签名都从它出发。
fn read_jishu_config_file() -> Result<serde_json::Value, Box<dyn std::error::Error>> {
    let path = jishu_config_path()?;
    if !path.exists() {
        return Ok(serde_json::to_value(JishuConfig::default())?);
    }
    let content = std::fs::read_to_string(&path)?;
    let value: serde_json::Value = serde_json::from_str(&content).map_err(|e| {
        format!(
            "Failed to parse {}: {}",
            path.file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("settings.json"),
            e
        )
    })?;
    Ok(value)
}

/// 「通用配置视图」：行为页、高级设置、模版快照看到的字段 = 文件内容 − 死键 − 退役键 − 按模型的默认
/// 思考档位。最后这一项是模型的配置（v0.10.0 需求6 装包后反馈第 4 条，用户：「不应该在agent统一的
/// 设置中，应该在添加模型的位置按不同模型进行设置」）：用户预设是整视图的快照，视图里带着它，应用预设
/// 就等于把各模型的档位整表回滚。它只经专用命令读写（[`load_model_thinking_levels`] /
/// [`set_model_thinking_level`]）。纯函数。
pub(super) fn config_view(raw: &serde_json::Value) -> serde_json::Value {
    let mut value = raw.clone();
    strip_dead_keys(&mut value);
    if let Some(obj) = value.as_object_mut() {
        obj.remove(MODEL_THINKING_LEVELS_KEY);
    }
    value
}

/// 读「有效配置视图」（见 [`config_view`]）。文件里剔掉的键要等下次保存才落盘清除。
pub fn load_jishu_config() -> Result<serde_json::Value, Box<dyn std::error::Error>> {
    Ok(config_view(&read_jishu_config_file()?))
}

/// Pi Settings schema 中不存在的死键（R15 + 需求2 C1 逐一经
/// settings-manager.ts 核实）：旧版 UI 误写入或旧结构体残留，Pi 从不读取。
/// 保存时主动剔除（v0.7.5 需求4：模版快照与应用模版都会经此清理，
/// 历史 settings.json 中的残留随任一次 GUI 保存自然清除）。
const KNOWN_DEAD_KEYS: &[&str] = &[
    // v0.7.4 R15 整改清单
    "activeModel",
    "temperature",
    "maxTokens",
    "thinkingEnabled",
    "permissions",
    "skipDangerous",
    "skipDangerousModePermissionPrompt",
    "verbose",
    "maxTurns",
    // v0.7.5 需求2 C1 复核追加
    "env",
    "systemInstructions",
    "globalMemory",
    "contextCompaction",
];

/// 全局设置里退役的键（v0.10.0 需求6 装包后反馈第 4 条，用户：「模型默认思考等级设置，不应该在
/// agent 统一的设置中，应该在添加模型的位置按不同模型进行设置」）。全局的默认思考档位不再有设置
/// 入口，落盘里的旧值、旧模版带进来的值一并剔除——留着它，它会继续对所有没单独设的模型生效，
/// 而界面上既看不到也改不了。Pi 的这个字段本身没死：项目级 `.jishu-agent/settings.json`
/// 里的照旧有效（项目设置那一页）。
const RETIRED_KEYS: &[&str] = &["defaultThinkingLevel"];

/// 读「有效配置视图」和保存时都要剔除的键：Pi 从不读的死键 + 已退役的键。
fn is_dropped_key(key: &str) -> bool {
    KNOWN_DEAD_KEYS.contains(&key) || RETIRED_KEYS.contains(&key)
}

/// 从配置 JSON 对象中就地剔除死键与退役键（load 的「有效配置视图」用）。
fn strip_dead_keys(value: &mut serde_json::Value) {
    if let Some(obj) = value.as_object_mut() {
        obj.retain(|key, _| !is_dropped_key(key));
    }
}

/// 键级覆盖合并（v0.7.5 修复「恢复默认无法保存」）：
/// 前端 save_config 只传变更键（压缩/工具/重试/MCP 各自独立保存），
/// patch 中显式 `null` = 从落盘对象删除该键（恢复 Pi 默认），非 null = 写入/
/// 整组替换，未提及的键保留 existing 原值。此前实现把「null 删除」误当成
/// 「未提及」从 existing 恢复旧值，导致行为页选「默认」永远存不上。
/// 合并前后均剔除死键与退役键（含 patch 中出现的——应用带死键 / 全局默认
/// 思考档位的旧模版同样免疫）。
///
/// `model_levels_in_patch`：这份补丁是不是「写按模型的默认思考档位」的专用补丁。通用通道（行为页保存、
/// 应用预设、启动固化）传 `false`——补丁里即使带着 `modelThinkingLevels`（旧版本存的预设快照里会有）也
/// 不理，文件里那张表原样保留：它是模型的配置，只从模型页那一个入口写（[`set_model_thinking_level`]）。
fn merge_config_patch(
    existing: Option<serde_json::Map<String, serde_json::Value>>,
    patch: &serde_json::Map<String, serde_json::Value>,
    model_levels_in_patch: bool,
) -> serde_json::Map<String, serde_json::Value> {
    let mut merged = existing.unwrap_or_default();
    merged.retain(|key, _| !is_dropped_key(key));
    for (key, value) in patch {
        let guarded = !model_levels_in_patch && key == MODEL_THINKING_LEVELS_KEY;
        if is_dropped_key(key) || guarded {
            continue;
        }
        if value.is_null() {
            merged.remove(key);
        } else {
            merged.insert(key.clone(), value.clone());
        }
    }
    merged
}

/// 按模型的默认思考等级：Pi 原生设置字段 `modelThinkingLevels`（「渠道/模型 id」→ 档位）。
/// 新会话启动时 Pi 自己按它定档位：这个模型单独设过的 → 这个项目设过的（项目级
/// `defaultThinkingLevel`）→ 内置默认（中）。续聊的会话按自己的会话记录恢复，不受影响。
const MODEL_THINKING_LEVELS_KEY: &str = "modelThinkingLevels";

fn model_thinking_level_entry(
    provider: &str,
    model: &str,
) -> Result<String, Box<dyn std::error::Error>> {
    let (provider, model) = (provider.trim(), model.trim());
    if provider.is_empty() || model.is_empty() {
        return Err("渠道和模型都不能为空".into());
    }
    Ok(format!("{provider}/{model}"))
}

/// 设置里的整张表（没有 / 形状不对 = 空表）。进程启动签名也按它算（mod.rs `process_config_tag`）。
pub(super) fn model_thinking_levels_in(value: &serde_json::Value) -> HashMap<String, String> {
    value
        .get(MODEL_THINKING_LEVELS_KEY)
        .and_then(|v| v.as_object())
        .map(|map| {
            map.iter()
                .filter_map(|(key, level)| {
                    level.as_str().map(|level| (key.clone(), level.to_string()))
                })
                .collect()
        })
        .unwrap_or_default()
}

/// 纯函数（单测）：把一个模型的档位并进整张表，返回要交给键级保存的 patch。
/// 删到表空了连键一起删——和 Pi 自己 `removeModelThinkingLevel` 的写法一致，不留空对象。
fn model_thinking_level_patch(
    current: &HashMap<String, String>,
    provider: &str,
    model: &str,
    level: Option<&str>,
) -> Result<serde_json::Value, Box<dyn std::error::Error>> {
    let entry = model_thinking_level_entry(provider, model)?;
    let mut map = current.clone();
    match level {
        Some(level) => {
            map.insert(entry, level.to_string());
        }
        None => {
            map.remove(&entry);
        }
    }
    if map.is_empty() {
        return Ok(serde_json::json!({ MODEL_THINKING_LEVELS_KEY: null }));
    }
    Ok(serde_json::json!({ MODEL_THINKING_LEVELS_KEY: map }))
}

/// 按模型的默认思考等级整张表（「渠道/模型 id」→ 档位）。读的是设置文件本身——这张表不在通用配置视图里。
pub fn load_model_thinking_levels() -> Result<HashMap<String, String>, Box<dyn std::error::Error>> {
    Ok(model_thinking_levels_in(&read_jishu_config_file()?))
}

/// 写一个模型的默认思考等级；None = 删掉它的条目。整张表 read-modify-write 在这里一次做完
/// （键级合并对非 null 值是整组替换，调用方不能各自拼半张表）。
pub fn set_model_thinking_level(
    provider: &str,
    model: &str,
    level: Option<&str>,
) -> Result<(), Box<dyn std::error::Error>> {
    let current = model_thinking_levels_in(&read_jishu_config_file()?);
    let patch = model_thinking_level_patch(&current, provider, model, level)?;
    write_config_patch(&patch, true)
}

/// 键级保存（通用通道）：补丁里只带变更键，未提及的键保留文件里的原值。按模型的默认思考档位不从这个
/// 通道写（见 [`merge_config_patch`]）。
pub fn save_jishu_config(config: &serde_json::Value) -> Result<(), Box<dyn std::error::Error>> {
    write_config_patch(config, false)
}

/// v0.10.1 评审 B2-11：保温模式和四类提示开关的校验——键级补丁和整文件写入**同一个标准**
///（各写入口都过这里）。对传进来的这份 JSON 逐键看：`cacheWarming` 出现且非 null 就必须是
/// 三个合法值之一；`notices` 出现就必须是「对象、四个键各是布尔」（null = 删除，放行）。
fn validate_cache_warming_and_notices(
    config: &serde_json::Value,
) -> Result<(), Box<dyn std::error::Error>> {
    // 保温模式只认 pi 的三个值。写错值 pi 会退回它自己的默认（idle），和界面上选的对不上
    // ——在落盘之前拦住（这一步在任何读写之前，不留半截文件）。null = 删除该键（恢复
    // hub 默认），照旧放行。
    if let Some(mode) = config.get(CACHE_WARMING_KEY) {
        if !mode.is_null() && stored_cache_warming_in(config).is_none() {
            return Err(format!(
                "保温模式只能是 {}（收到的是 {mode}）",
                CACHE_WARMING_MODES.join(" / ")
            )
            .into());
        }
    }
    // 四类提示的开关（`notices`）只认「对象、四个键各是布尔」——写坏了引擎读设置会出错。
    if let Some(notices) = config.get(super::session_notices::NOTICES_SETTING_KEY) {
        super::session_notices::validate_notices_settings(notices)?;
    }
    Ok(())
}

fn write_config_patch(
    config: &serde_json::Value,
    model_levels_in_patch: bool,
) -> Result<(), Box<dyn std::error::Error>> {
    let patch = config
        .as_object()
        .ok_or("config must be a JSON object for key-level patching")?;
    validate_cache_warming_and_notices(config)?;
    let path = jishu_config_path()?;
    super::paths::assert_write_stays_in_test_home(&path);
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    backup_jishu_config()?;

    let existing = if path.exists() {
        std::fs::read_to_string(&path)
            .ok()
            .and_then(|c| serde_json::from_str::<serde_json::Value>(&c).ok())
            .and_then(|v| v.as_object().cloned())
    } else {
        None
    };

    let merged = merge_config_patch(existing, patch, model_levels_in_patch);

    // 校验合并结果仍可解析为 JishuConfig（未知键忽略；类型错配在此暴露），
    // 并提取 typed 用于 mcp.json 同步。
    let typed: JishuConfig = serde_json::from_value(serde_json::to_value(&merged)?)?;

    let json = serde_json::to_string_pretty(&merged)?;
    crate::util::atomic_write(&path, json.as_bytes())?;

    // Sync mcpServers to ~/.jishu-agent/mcp.json for pi-mcp-adapter
    sync_mcp_json(&typed)?;

    Ok(())
}

pub fn backup_jishu_config() -> Result<PathBuf, Box<dyn std::error::Error>> {
    let dir = jishu_dir()?;
    std::fs::create_dir_all(&dir)?;
    let backup_dir = jishu_backup_dir()?;
    super::paths::assert_write_stays_in_test_home(&backup_dir);
    std::fs::create_dir_all(&backup_dir)?;
    let src = jishu_config_path()?;
    let timestamp = chrono::Local::now().format("%Y%m%d_%H%M%S");
    let dst = backup_dir.join(format!("settings_{}.json", timestamp));
    if src.exists() {
        std::fs::copy(&src, &dst)?;
    }
    cleanup_old_jishu_backups(&backup_dir, 10)?;
    Ok(dst)
}

fn cleanup_old_jishu_backups(
    backup_dir: &std::path::Path,
    keep: usize,
) -> Result<(), Box<dyn std::error::Error>> {
    let mut backups: Vec<std::path::PathBuf> = std::fs::read_dir(backup_dir)?
        .filter_map(|e| e.ok())
        .filter(|e| {
            e.path()
                .extension()
                .map(|ext| ext == "json")
                .unwrap_or(false)
                && e.file_name().to_string_lossy().starts_with("settings_")
        })
        .map(|e| e.path())
        .collect();
    if backups.len() <= keep {
        return Ok(());
    }
    backups.sort_by(|a, b| b.file_name().cmp(&a.file_name()));
    for old in backups.iter().skip(keep) {
        let _ = std::fs::remove_file(old);
    }
    Ok(())
}

pub fn list_jishu_backups() -> Result<Vec<BackupEntry>, Box<dyn std::error::Error>> {
    let backup_dir = jishu_backup_dir()?;
    if !backup_dir.exists() {
        return Ok(Vec::new());
    }
    let mut backups: Vec<BackupEntry> = std::fs::read_dir(&backup_dir)?
        .filter_map(|e| e.ok())
        .map(|e| {
            let path = e.path();
            let name = path
                .file_name()
                .unwrap_or_default()
                .to_string_lossy()
                .to_string();
            // settings_ / models_ 两种前缀共用同一时间戳格式（v0.7.4：渠道
            // 配置改动也会自动备份 models_*.json）。
            let timestamp = ["settings_", "models_"].iter().find_map(|prefix| {
                path.file_stem()
                    .unwrap_or_default()
                    .to_string_lossy()
                    .strip_prefix(prefix)
                    .and_then(|s| {
                        chrono::NaiveDateTime::parse_from_str(s, "%Y%m%d_%H%M%S")
                            .ok()
                            .map(|dt| dt.format("%Y-%m-%d %H:%M:%S").to_string())
                    })
            });
            BackupEntry {
                name,
                path: path.to_string_lossy().to_string(),
                timestamp,
            }
        })
        .filter(|b| b.name.ends_with(".json"))
        .collect();
    backups.sort_by(|a, b| b.name.cmp(&a.name));
    Ok(backups)
}

/// 整文件内容里的退役键（[`RETIRED_KEYS`]）剔掉。纯函数：一个都没动过就原样返回（不改用户的排版）；
/// 动过了重新排版。不是合法 JSON → 报错（调用方本来也要报）。
pub(super) fn retire_in_raw(content: &str) -> Result<String, Box<dyn std::error::Error>> {
    let mut value: serde_json::Value = serde_json::from_str(content)?;
    let Some(obj) = value.as_object_mut() else {
        return Ok(content.to_string());
    };
    if !obj.keys().any(|key| RETIRED_KEYS.contains(&key.as_str())) {
        return Ok(content.to_string());
    }
    obj.retain(|key, _| !RETIRED_KEYS.contains(&key.as_str()));
    Ok(serde_json::to_string_pretty(&value)?)
}

/// **整文件写入的唯一落盘口**：恢复备份、导入、原始编辑保存、启动清理四条通道都走它，落盘前把退役键
/// 剔掉（v0.10.0 需求6 装包后反馈第 4 条）；保温模式和 notices 过同一个校验（评审 B2-11——修前只有
/// 键级补丁那条路拦，从整文件通道写进一个不认识的保温模式时界面按 hub 默认显示、签名按默认算，引擎
/// 却按它自己的默认跑）。退役规则原先只在键级合并那一处执行，整文件写入绕过它：恢复一份升级前的
/// 备份、或导入旧导出，磁盘上就重新出现全局的默认思考档位——界面读的是剔过的视图（模型页全显示
/// 「默认」），Pi 读的是磁盘原文（所有没单独设的模型按旧全局档位跑），看不见却在生效，一直持续到
/// 下一次经合并的保存。启动清理通道写回的是文件里已有的内容（不新增值），带不合法值的老文件在这里
/// 被拒时保持原样（清理静默跳过，`ensure_retired_keys_gone` 吞错不动盘）。
fn write_whole_jishu_config(content: &str) -> Result<(), Box<dyn std::error::Error>> {
    let content = retire_in_raw(content)?;
    let value: serde_json::Value = serde_json::from_str(&content)?;
    validate_cache_warming_and_notices(&value)?;
    let dst = jishu_config_path()?;
    super::paths::assert_write_stays_in_test_home(&dst);
    if let Some(parent) = dst.parent() {
        std::fs::create_dir_all(parent)?;
    }
    Ok(crate::util::atomic_write(&dst, content.as_bytes())?)
}

/// 启动时幂等调用（和 [`ensure_default_retry_settings`] 放在一起）：设置文件里还留着退役键就落盘剔掉。
/// 存量文件里的旧值以前也会被清，但那不是这里做的——是别的保存（重试固化、MCP 同步的整视图回写）
/// 顺手带走的；哪天那些路径改成「没变就不写」，旧值就一直留着。文件读不出来就不动它。
pub fn ensure_retired_keys_gone() {
    let Ok(raw) = load_raw_jishu_config() else {
        return;
    };
    if raw.trim().is_empty() {
        return;
    }
    if let Ok(cleaned) = retire_in_raw(&raw) {
        if cleaned != raw {
            let _ = write_whole_jishu_config(&cleaned);
        }
    }
}

pub fn restore_jishu_backup(backup_path: &str) -> Result<(), Box<dyn std::error::Error>> {
    let name = std::path::Path::new(backup_path)
        .file_name()
        .unwrap_or_default()
        .to_string_lossy()
        .to_string();
    let content = std::fs::read_to_string(backup_path)?;
    if name.starts_with("models_") {
        // 渠道/模型库备份：校验后恢复到 agent 目录的 models.json。
        let parsed: crate::agent::jishu_self::pi_models_config::PiModelsConfig =
            serde_json::from_str(&content)?;
        let dst = crate::agent::jishu_self::pi_models_config::default_models_path()?;
        super::paths::assert_write_stays_in_test_home(&dst);
        let json = serde_json::to_string_pretty(&parsed)?;
        crate::util::atomic_write(&dst, format!("{json}\n").as_bytes())?;
        return Ok(());
    }
    let _: JishuConfig = serde_json::from_str(&content)?;
    write_whole_jishu_config(&content)
}

pub fn export_jishu_config(export_path: &str) -> Result<(), Box<dyn std::error::Error>> {
    let src = jishu_config_path()?;
    let content = std::fs::read_to_string(&src)?;
    crate::util::atomic_write(std::path::Path::new(export_path), content.as_bytes())?;
    Ok(())
}

pub fn import_jishu_config(
    import_path: &str,
) -> Result<serde_json::Value, Box<dyn std::error::Error>> {
    let content = std::fs::read_to_string(import_path)?;
    let value: serde_json::Value = serde_json::from_str(&content)?;
    let _: JishuConfig = serde_json::from_value(value)?;
    backup_jishu_config()?;
    write_whole_jishu_config(&content)?;
    // 回给界面的是落盘后的样子。
    Ok(serde_json::from_str(&retire_in_raw(&content)?)?)
}

pub fn load_raw_jishu_config() -> Result<String, Box<dyn std::error::Error>> {
    let path = jishu_config_path()?;
    if !path.exists() {
        return Ok(String::new());
    }
    Ok(std::fs::read_to_string(&path)?)
}

pub fn save_raw_jishu_config(content: &str) -> Result<(), Box<dyn std::error::Error>> {
    let _: serde_json::Value = serde_json::from_str(content)?;
    backup_jishu_config()?;
    write_whole_jishu_config(content)
}

#[cfg(test)]
mod tests {
    /// v0.9.1 需求13 测试期：重试默认固化三态。
    #[test]
    fn retry_default_materialization() {
        use serde_json::json;
        // 无 retry 段 → 写入完整默认。
        let mut v = json!({"defaultThinkingLevel": "high"});
        assert!(super::ensure_default_retry_in_value(&mut v));
        assert_eq!(v["retry"]["maxRetries"], json!(10));
        assert_eq!(v["retry"]["enabled"], json!(true));
        // retry 段存在但缺 maxRetries → 仅补 10，显式字段保留。
        let mut v2 = json!({"retry": {"enabled": false}});
        assert!(super::ensure_default_retry_in_value(&mut v2));
        assert_eq!(v2["retry"]["maxRetries"], json!(10));
        assert_eq!(v2["retry"]["enabled"], json!(false));
        // 已显式配置 → 不动。
        let mut v3 = json!({"retry": {"maxRetries": 5, "enabled": true}});
        assert!(!super::ensure_default_retry_in_value(&mut v3));
        assert_eq!(v3["retry"]["maxRetries"], json!(5));
        // 幂等：再次运行无写入。
        assert!(!super::ensure_default_retry_in_value(&mut v2));
    }

    /// v0.10.1 需求1 C-4：保温默认固化——**只在键缺失时写** hub 的默认，已有的值（哪怕是不认识的值）不碰；幂等。
    #[test]
    fn cache_warming_default_is_written_only_when_the_key_is_missing() {
        use serde_json::json;
        // 没设过 → 写入 streaming，别的键不动
        let mut v = json!({"retry": {"maxRetries": 10}});
        assert!(super::ensure_default_cache_warming_in_value(&mut v));
        assert_eq!(v["cacheWarming"], json!("streaming"));
        assert_eq!(v["retry"]["maxRetries"], json!(10));
        // 幂等
        assert!(!super::ensure_default_cache_warming_in_value(&mut v));
        // 用户自己选过 off / idle → 不动
        for mode in ["off", "idle"] {
            let mut chosen = json!({"cacheWarming": mode});
            assert!(!super::ensure_default_cache_warming_in_value(&mut chosen));
            assert_eq!(chosen["cacheWarming"], json!(mode));
        }
        // 存的是一个不认识的值 → 不覆盖（它不是「缺失」）；实际生效按 hub 默认
        let mut odd = json!({"cacheWarming": "sometimes"});
        assert!(!super::ensure_default_cache_warming_in_value(&mut odd));
        assert_eq!(odd["cacheWarming"], json!("sometimes"));
        assert_eq!(super::effective_cache_warming_in(&odd), "streaming");
        // 顶层不是对象 → 不动
        let mut not_object = json!([]);
        assert!(!super::ensure_default_cache_warming_in_value(
            &mut not_object
        ));
        assert_eq!(not_object, json!([]));
    }

    /// 实际生效的保温模式：存了合法值用它，否则 hub 默认；键级补丁能写进合法值、null 删键。
    ///（真落盘的那一段在 [`cache_warming_saving_touches_the_file_only_for_valid_values`]。）
    #[test]
    fn cache_warming_effective_value_and_saving() {
        use serde_json::json;
        let effective = super::effective_cache_warming_in;
        assert_eq!(effective(&json!({})), "streaming");
        assert_eq!(effective(&json!({"cacheWarming": "off"})), "off");
        assert_eq!(
            effective(&json!({"cacheWarming": "streaming"})),
            "streaming"
        );
        assert_eq!(effective(&json!({"cacheWarming": "idle"})), "idle");
        assert_eq!(effective(&json!({"cacheWarming": true})), "streaming");
        assert_eq!(effective(&json!({"cacheWarming": "IDLE"})), "streaming");

        let obj = |v: serde_json::Value| v.as_object().cloned().unwrap();
        let existing = json!({"cacheWarming": "off", "retry": {"maxRetries": 3}});
        let merged = merge_config_patch(
            Some(obj(existing)),
            &obj(json!({"cacheWarming": "idle"})),
            false,
        );
        assert_eq!(merged["cacheWarming"], json!("idle"));
        assert_eq!(merged["retry"]["maxRetries"], json!(3), "别的键不动");
        let merged = merge_config_patch(
            Some(obj(json!({"cacheWarming": "off"}))),
            &obj(json!({"cacheWarming": null})),
            false,
        );
        assert!(
            merged.get("cacheWarming").is_none(),
            "null = 删键，回到 hub 默认"
        );
    }

    /// 真落盘的那一段：不合法的保温模式在碰任何文件之前被拦住，说清能填什么、收到的是什么；合法值落盘；
    /// null 删键。
    ///
    /// **整段在一次性临时 home 里跑**（[`super::super::paths::use_temp_home_for_test`]）。2026-12-08 这条
    /// 断言原来直接调在真实目录上，「不碰用户的文件」全靠校验是对的——变异检查把校验故意拿掉之后，
    /// 它把 `cacheWarming: "sometimes"` 写进了用户真实的设置文件。现在先过闸门再写：隔离没盖到的地方
    /// 一律在写之前红。
    #[test]
    fn cache_warming_saving_touches_the_file_only_for_valid_values() {
        use serde_json::json;
        // 真实的文件：先记下原样，最后核一字未动（比对只报「变了」，不打印内容）
        let real_settings = super::jishu_config_path().unwrap();
        let real_mcp = super::super::paths::standard_global_mcp_path().unwrap();
        let real_before = (
            std::fs::read(&real_settings).ok(),
            std::fs::read(&real_mcp).ok(),
        );

        let home = super::super::paths::use_temp_home_for_test();
        let temp_home = home.path().to_path_buf();
        // 闸门 1：这份文件里不许直接问系统 home（直接问的那一处测试盖不到，写的就是真实文件）
        let direct_home_lookups = include_str!("config.rs")
            .matches(&["dirs", "home_dir("].join("::"))
            .count();
        assert_eq!(
            direct_home_lookups, 0,
            "这份文件里有地方直接问系统 home——改成从 paths 取"
        );
        // 闸门 2：每一条会写的路径都落在临时 home 里
        let agent_dir = temp_home.join(".jishu-agent").join("agent");
        assert_eq!(
            super::jishu_config_path().unwrap(),
            agent_dir.join("settings.json"),
            "测试用的临时 home 没有生效"
        );
        assert_eq!(
            super::jishu_backup_dir().unwrap(),
            agent_dir.join("backups"),
            "备份目录没有跟着临时 home 走"
        );
        assert_eq!(
            super::super::paths::mcp_json_path().unwrap(),
            agent_dir.join("mcp.json"),
            "agent 目录下的 mcp.json 没有跟着临时 home 走"
        );
        assert_eq!(
            super::super::paths::standard_global_mcp_path().unwrap(),
            temp_home.join(".config").join("mcp").join("mcp.json"),
            "user-global 的 mcp.json 没有跟着临时 home 走"
        );
        let on_disk = || -> serde_json::Value {
            std::fs::read_to_string(super::jishu_config_path().unwrap())
                .expect("设置文件这时已经落盘")
                .parse()
                .unwrap()
        };

        // 不合法的值：拦住；这时任何文件都还没碰
        let err = super::write_config_patch(&json!({"cacheWarming": "sometimes"}), false)
            .expect_err("不合法的保温模式要拦住");
        assert!(
            err.to_string().contains("off / streaming / idle"),
            "要说清能填什么：{err}"
        );
        assert!(
            err.to_string().contains("sometimes"),
            "要指明收到的是什么：{err}"
        );
        assert!(
            !super::jishu_config_path().unwrap().exists(),
            "被拦住时不能留下文件"
        );
        assert!(
            !super::jishu_backup_dir().unwrap().exists(),
            "被拦住时不能动备份目录"
        );

        // 合法的值：落盘，同一次补丁里的别的键照旧写进去
        super::write_config_patch(
            &json!({"retry": {"maxRetries": 3}, "cacheWarming": "idle"}),
            false,
        )
        .unwrap();
        assert_eq!(on_disk()["cacheWarming"], json!("idle"));
        assert_eq!(on_disk()["retry"]["maxRetries"], json!(3));

        // null = 删键：回到 hub 默认，别的键不动
        super::write_config_patch(&json!({"cacheWarming": null}), false).unwrap();
        let saved = on_disk();
        assert!(saved.get("cacheWarming").is_none(), "null = 删键");
        assert_eq!(saved["retry"]["maxRetries"], json!(3), "别的键不动");
        assert_eq!(super::effective_cache_warming_in(&saved), "streaming");

        // 真实的文件一字未动
        let real_after = (
            std::fs::read(&real_settings).ok(),
            std::fs::read(&real_mcp).ok(),
        );
        assert!(
            real_after == real_before,
            "真实的设置文件在测试期间变了：要么这条测试没隔离干净，要么恰好有别的进程在写它"
        );
    }

    /// v0.10.1 需求1 D11 甲：四类提示的开关（`notices`）只认「对象、四个键各是布尔」——写坏了引擎读设置
    /// 会出错。和保温模式一样在落盘之前拦住；隔离、闸门、核对真实文件都和上一条同一个做法。
    #[test]
    fn notice_switches_are_validated_before_touching_the_file() {
        use crate::agent::jishu_self::session_notices::{notice_switches_now, NoticeSwitches};
        use serde_json::json;
        let real_settings = super::jishu_config_path().unwrap();
        let real_mcp = super::super::paths::standard_global_mcp_path().unwrap();
        let real_before = (
            std::fs::read(&real_settings).ok(),
            std::fs::read(&real_mcp).ok(),
        );
        let home = super::super::paths::use_temp_home_for_test();
        super::super::paths::assert_writes_stay_in_temp_home(home.path());

        // 不合法的值：拦住，这时任何文件都还没碰
        for bad in [
            json!({"notices": "yes"}),
            json!({"notices": {"cacheMisses": "yes"}}),
            json!({"notices": {"reasoningDrops": 1}}),
        ] {
            let err = super::write_config_patch(&bad, false).expect_err("不合法的开关要拦住");
            assert!(err.to_string().contains("notices"), "要说清是哪一组：{err}");
            assert!(
                !super::jishu_config_path().unwrap().exists(),
                "被拦住时不能留下文件"
            );
            assert!(
                !super::jishu_backup_dir().unwrap().exists(),
                "被拦住时不能动备份目录"
            );
        }

        // 合法的值：落盘，读回来只有开着的开着
        super::write_config_patch(
            &json!({"notices": {"cacheMisses": true, "cacheWarming": false, "compactionCosts": true, "reasoningDrops": false}}),
            false,
        )
        .unwrap();
        assert_eq!(
            notice_switches_now(),
            NoticeSwitches {
                cache_misses: true,
                compaction_costs: true,
                ..NoticeSwitches::default()
            }
        );

        // null = 删键：回到全关
        super::write_config_patch(&json!({"notices": null}), false).unwrap();
        assert_eq!(notice_switches_now(), NoticeSwitches::default());

        // 真实的文件一字未动
        let real_after = (
            std::fs::read(&real_settings).ok(),
            std::fs::read(&real_mcp).ok(),
        );
        assert!(
            real_after == real_before,
            "真实的设置文件在测试期间变了：要么这条测试没隔离干净，要么恰好有别的进程在写它"
        );
    }

    /// v0.10.1 评审 B2-11：保温模式和 notices 的校验**整文件写入口也要过**——同一个标准。
    /// 修前只有键级补丁那条路（`write_config_patch`）拦；原始编辑保存、导入、恢复备份走
    /// `write_whole_jishu_config`（整文件写入的唯一落盘口），写进一个不认识的保温模式时
    /// 界面按 hub 默认显示、签名按默认算，引擎却按它自己的默认（空闲也保温）跑。
    /// 隔离、闸门、核对真实文件都和上面两条同一个做法。
    #[test]
    fn whole_file_writes_pass_the_same_cache_warming_and_notices_validation() {
        use serde_json::json;
        let real_settings = super::jishu_config_path().unwrap();
        let real_mcp = super::super::paths::standard_global_mcp_path().unwrap();
        let real_before = (
            std::fs::read(&real_settings).ok(),
            std::fs::read(&real_mcp).ok(),
        );
        let home = super::super::paths::use_temp_home_for_test();
        super::super::paths::assert_writes_stay_in_temp_home(home.path());
        let on_disk = || -> serde_json::Value {
            std::fs::read_to_string(super::jishu_config_path().unwrap())
                .expect("设置文件这时已经落盘")
                .parse()
                .unwrap()
        };

        // 原始编辑保存：不合法的保温模式 / 开关都拦住，文件一字不落
        for bad in [
            json!({"cacheWarming": "sometimes", "theme": "dark"}),
            json!({"notices": {"cacheMisses": "yes"}}),
            json!({"notices": "yes"}),
        ] {
            let err = super::save_raw_jishu_config(&bad.to_string())
                .expect_err("整文件写入也要拦不合法的值");
            let text = err.to_string();
            assert!(
                text.contains("保温模式") || text.contains("notices"),
                "错误要说清是哪一组：{text}"
            );
            assert!(
                !super::jishu_config_path().unwrap().exists(),
                "被拦住时不能留下文件：{bad}"
            );
        }

        // 合法的整文件：照常落盘
        super::save_raw_jishu_config(&json!({"cacheWarming": "off", "theme": "dark"}).to_string())
            .unwrap();
        assert_eq!(on_disk()["cacheWarming"], json!("off"));

        // 导入：带不合法值的导出文件拦在落盘前
        let import_path = home.path().join("export-with-bad-warming.json");
        std::fs::write(
            &import_path,
            json!({"cacheWarming": "sometimes"}).to_string(),
        )
        .unwrap();
        super::import_jishu_config(import_path.to_str().unwrap())
            .expect_err("导入也要拦不合法的保温模式");
        assert_eq!(
            on_disk()["cacheWarming"],
            json!("off"),
            "导入被拦时磁盘上还是上一次合法的内容"
        );

        // 恢复备份：备份文件里带不合法值拦住；合法的照常恢复
        let backup_path = super::jishu_backup_dir()
            .unwrap()
            .join("settings_20990101_000000.json");
        std::fs::create_dir_all(super::jishu_backup_dir().unwrap()).unwrap();
        std::fs::write(&backup_path, json!({"cacheWarming": "idle"}).to_string()).unwrap();
        super::restore_jishu_backup(backup_path.to_str().unwrap()).unwrap();
        assert_eq!(on_disk()["cacheWarming"], json!("idle"));
        std::fs::write(
            &backup_path,
            json!({"notices": {"reasoningDrops": 1}}).to_string(),
        )
        .unwrap();
        super::restore_jishu_backup(backup_path.to_str().unwrap())
            .expect_err("恢复备份也要拦不合法的开关");
        assert_eq!(
            on_disk()["cacheWarming"],
            json!("idle"),
            "被拦的恢复不得动磁盘"
        );

        // 真实的文件一字未动
        let real_after = (
            std::fs::read(&real_settings).ok(),
            std::fs::read(&real_mcp).ok(),
        );
        assert!(
            real_after == real_before,
            "真实的设置文件在测试期间变了：要么这条测试没隔离干净，要么恰好有别的进程在写它"
        );
    }

    #[test]
    fn pi_project_settings_round_trip_preserves_unknown_keys() {
        let dir = std::env::temp_dir().join(format!("pi-proj-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let proj = dir.to_string_lossy().to_string();

        assert_eq!(
            load_pi_project_settings_raw(&proj).unwrap(),
            serde_json::json!({})
        );
        save_pi_project_settings_fields(
            &proj,
            Some("zhipu/glm-5.3"),
            Some("high"),
            Some(&crate::project_config::ProjectCompaction {
                enabled: Some(false),
                threshold_percent: Some(90),
                keep_recent_tokens: None,
            }),
        )
        .unwrap();
        let raw = load_pi_project_settings_raw(&proj).unwrap();
        // 二元组拆分写入
        assert_eq!(raw["defaultProvider"], serde_json::json!("zhipu"));
        assert_eq!(raw["defaultModel"], serde_json::json!("glm-5.3"));
        assert_eq!(raw["defaultThinkingLevel"], serde_json::json!("high"));
        assert_eq!(raw["compaction"]["enabled"], serde_json::json!(false));
        assert_eq!(raw["compaction"]["thresholdPercent"], serde_json::json!(90));
        assert!(
            raw["compaction"].get("keepRecentTokens").is_none(),
            "None 字段不落盘"
        );

        let path = pi_project_settings_path(&proj).unwrap();
        let mut with_extra: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        with_extra["theme"] = serde_json::json!("dark");
        std::fs::write(&path, serde_json::to_string(&with_extra).unwrap()).unwrap();
        save_pi_project_settings_fields(&proj, None, None, None).unwrap();
        let raw = load_pi_project_settings_raw(&proj).unwrap();
        assert!(raw.get("defaultModel").is_none(), "None removes the pair");
        assert!(raw.get("defaultProvider").is_none());
        assert!(raw.get("defaultThinkingLevel").is_none());
        assert!(raw.get("compaction").is_none());
        assert_eq!(raw["theme"], serde_json::json!("dark"));

        let _ = std::fs::remove_dir_all(&dir);
    }

    use super::*;

    #[test]
    fn jishu_config_round_trip() {
        // R15 死字段整改 + v0.7.5 补全/清理后：真实字段 = compaction /
        // defaultTools / retry / mcpServers / theme（env/systemInstructions/
        // globalMemory/contextCompaction 均已核实为死字段删除；全局的
        // defaultThinkingLevel v0.10.0 需求6 退役——按模型设）。
        let cfg = JishuConfig {
            compaction: Some(crate::project_config::ProjectCompaction {
                enabled: Some(false),
                threshold_percent: Some(90),
                keep_recent_tokens: Some(20000),
            }),
            default_tools: Some(vec![
                "read".to_string(),
                "bash".to_string(),
                "edit".to_string(),
                "write".to_string(),
                "grep".to_string(),
            ]),
            retry: Some(PiRetrySettings {
                enabled: Some(true),
                max_retries: Some(5),
                base_delay_ms: Some(2000),
            }),
            mcp_servers: Some(HashMap::new()),
            theme: Some("dark".to_string()),
        };
        let value = serde_json::to_value(cfg.clone()).unwrap();
        let restored: JishuConfig = serde_json::from_value(value).unwrap();
        assert_eq!(restored.compaction, cfg.compaction);
        assert_eq!(restored.default_tools, cfg.default_tools);
        assert_eq!(
            restored.retry.unwrap().enabled,
            cfg.retry.as_ref().unwrap().enabled
        );
        assert_eq!(restored.theme, cfg.theme);
    }

    #[test]
    fn jishu_config_camel_case_field_names() {
        let value = serde_json::to_value(JishuConfig {
            default_tools: Some(vec!["read".to_string()]),
            compaction: Some(crate::project_config::ProjectCompaction {
                enabled: Some(true),
                threshold_percent: Some(85),
                keep_recent_tokens: None,
            }),
            retry: Some(PiRetrySettings {
                enabled: None,
                max_retries: Some(3),
                base_delay_ms: None,
            }),
            ..Default::default()
        })
        .unwrap();
        let obj = value.as_object().unwrap();
        assert!(obj.contains_key("defaultTools"));
        assert!(obj.contains_key("compaction"));
        assert!(obj.contains_key("retry"));
        assert!(obj.contains_key("theme"));
        assert!(!obj.contains_key("contextCompaction"));
        assert!(!obj.contains_key("systemInstructions"));
        assert!(!obj.contains_key("globalMemory"));
        assert!(!obj.contains_key("env"));
    }

    #[test]
    fn merge_config_patch_null_deletes_and_unmentioned_preserved() {
        // v0.7.5「恢复默认无法保存」回归锁定：null 必须删除键，而非从
        // existing 恢复；未提及键原样保留（含 Pi/用户手写的未知键）；
        // 已知死键（v0.7.4 旧 UI 写入的 permissions 等）无论来自 existing
        // 还是 patch 一律剔除。
        let existing = serde_json::json!({
            "compaction": { "enabled": false },
            "extensions": ["extensions/jishu-tool-approval.ts"],
            "theme": "dark",
            "permissions": { "defaultMode": "bypassPermissions" },
            "temperature": 0.7
        });
        let merged = merge_config_patch(
            existing.as_object().cloned(),
            serde_json::json!({ "theme": null, "compaction": { "enabled": true, "reserveTokens": 16384 }, "env": { "FOO": "bar" } })
                .as_object()
                .unwrap(),
            false,
        );
        let merged = serde_json::Value::Object(merged);
        assert!(merged.get("theme").is_none(), "null deletes");
        assert_eq!(merged["compaction"]["enabled"], serde_json::json!(true));
        assert_eq!(
            merged["compaction"]["reserveTokens"],
            serde_json::json!(16384)
        );
        assert_eq!(
            merged["extensions"],
            serde_json::json!(["extensions/jishu-tool-approval.ts"])
        );
        assert!(
            merged.get("permissions").is_none(),
            "dead key purged from existing"
        );
        assert!(merged.get("temperature").is_none());
        assert!(
            merged.get("env").is_none(),
            "dead key in patch never written"
        );
    }

    #[test]
    fn strip_dead_keys_builds_effective_view() {
        // load_config 的「有效配置视图」：死键（含历史残留）不出现在 UI/
        // 模版快照中；活键（Pi schema 字段与用户手写键）原样保留。
        let mut value = serde_json::json!({
            "permissions": { "defaultMode": "bypassPermissions" },
            "temperature": 0.7,
            "extensions": ["extensions/session-context.ts"],
            "theme": "dark"
        });
        strip_dead_keys(&mut value);
        assert!(value.get("permissions").is_none());
        assert!(value.get("temperature").is_none());
        assert_eq!(
            value["extensions"],
            serde_json::json!(["extensions/session-context.ts"])
        );
        assert_eq!(value["theme"], serde_json::json!("dark"));
    }

    #[test]
    fn retired_global_thinking_default_is_dropped_from_the_view_and_from_merged_patches() {
        // v0.10.0 需求6 装包后反馈第 4 条：全局默认思考档位退役——落盘里的旧值、
        // 旧模版经 patch 带进来的值都不留（留着它会继续对所有没单独设的模型生效，
        // 界面上却看不到也改不了）。
        let mut view = serde_json::json!({
            "defaultThinkingLevel": "medium",
            "theme": "dark"
        });
        strip_dead_keys(&mut view);
        assert!(view.get("defaultThinkingLevel").is_none());
        assert_eq!(view["theme"], serde_json::json!("dark"));

        let existing =
            serde_json::json!({ "defaultThinkingLevel": "low", "retry": { "maxRetries": 10 } });
        let merged = merge_config_patch(
            existing.as_object().cloned(),
            serde_json::json!({ "defaultThinkingLevel": "max", "compaction": { "enabled": false } })
                .as_object()
                .unwrap(),
            false,
        );
        let merged = serde_json::Value::Object(merged);
        assert!(
            merged.get("defaultThinkingLevel").is_none(),
            "existing 和 patch 里的都剔除"
        );
        assert_eq!(merged["retry"]["maxRetries"], serde_json::json!(10));
        assert_eq!(merged["compaction"]["enabled"], serde_json::json!(false));
    }

    /// 按模型的默认思考档位是模型的配置：通用配置视图（预设快照、模版从它取）不带它，通用保存通道也不
    /// 理补丁里的它——旧版本存的预设快照里带着一张旧表，应用预设不能把各模型的档位整表回滚。
    #[test]
    fn per_model_thinking_levels_stay_out_of_the_generic_view_and_the_generic_save() {
        let raw = serde_json::json!({
            "modelThinkingLevels": { "zhipu/glm-5.3": "high" },
            "retry": { "maxRetries": 10 },
            "defaultThinkingLevel": "max"
        });
        let view = config_view(&raw);
        assert!(
            view.get("modelThinkingLevels").is_none(),
            "视图里没有这张表"
        );
        assert!(view.get("defaultThinkingLevel").is_none());
        assert_eq!(view["retry"]["maxRetries"], serde_json::json!(10));
        assert_eq!(
            model_thinking_levels_in(&raw)
                .get("zhipu/glm-5.3")
                .map(String::as_str),
            Some("high"),
            "专用读法照旧读得到"
        );

        let existing = serde_json::json!({ "modelThinkingLevels": { "zhipu/glm-5.3": "high", "zhipu/glm-5.4": "low" } });
        // 通用通道：预设带着旧快照里的表（没有 glm-5.4）——不理，文件里的表原样。
        let preset = serde_json::json!({ "modelThinkingLevels": { "zhipu/glm-5.3": "high" }, "theme": "dark" });
        let merged = merge_config_patch(
            existing.as_object().cloned(),
            preset.as_object().unwrap(),
            false,
        );
        let merged = serde_json::Value::Object(merged);
        assert_eq!(
            merged["modelThinkingLevels"],
            serde_json::json!({ "zhipu/glm-5.3": "high", "zhipu/glm-5.4": "low" }),
            "应用预设不回滚各模型的档位"
        );
        assert_eq!(
            merged["theme"],
            serde_json::json!("dark"),
            "预设里别的键照常应用"
        );
        // 专用通道：整表替换。
        let set = model_thinking_level_patch(
            &model_thinking_levels_in(&existing),
            "zhipu",
            "glm-5.4",
            None,
        )
        .unwrap();
        let merged = merge_config_patch(
            existing.as_object().cloned(),
            set.as_object().unwrap(),
            true,
        );
        assert_eq!(
            serde_json::Value::Object(merged)["modelThinkingLevels"],
            serde_json::json!({ "zhipu/glm-5.3": "high" })
        );
    }

    /// 整文件写入（恢复备份 / 导入 / 原始编辑 / 启动清理）落盘前剔掉退役键；别的键、没动过的排版都原样。
    #[test]
    fn whole_file_content_loses_the_retired_key_and_keeps_everything_else() {
        let untouched = "{\n  \"theme\": \"dark\",\n  \"retry\": { \"maxRetries\": 10 }\n}";
        assert_eq!(
            retire_in_raw(untouched).unwrap(),
            untouched,
            "没有退役键：一个字节都不动"
        );
        let restored = retire_in_raw(
            "{\n  \"defaultThinkingLevel\": \"max\",\n  \"modelThinkingLevels\": { \"zhipu/glm-5.3\": \"high\" },\n  \"theme\": \"dark\"\n}",
        )
        .unwrap();
        let value: serde_json::Value = serde_json::from_str(&restored).unwrap();
        assert!(
            value.get("defaultThinkingLevel").is_none(),
            "升级前备份里的全局档位不回到磁盘"
        );
        assert_eq!(
            value["modelThinkingLevels"],
            serde_json::json!({ "zhipu/glm-5.3": "high" }),
            "按模型的那张表随备份恢复"
        );
        assert_eq!(value["theme"], serde_json::json!("dark"));
        assert!(
            retire_in_raw("{ not json").is_err(),
            "坏文件照旧报错，不会被改写"
        );
        assert_eq!(retire_in_raw("[1, 2]").unwrap(), "[1, 2]");
        // 同一个规则对整文件内容和键级补丁是一回事：两边剔掉的是同一个键。
        let retired = RETIRED_KEYS;
        assert!(is_dropped_key(retired[0]));
    }

    #[test]
    fn model_entry_trims_both_sides() {
        assert_eq!(model_thinking_level_entry(" p ", "m ").unwrap(), "p/m");
        assert!(model_thinking_level_entry("   ", "m").is_err());
        assert!(model_thinking_level_entry("p", "\t").is_err());
    }

    #[test]
    fn model_thinking_level_patch_sets_and_removes_one_entry() {
        // 「渠道/模型 id」→ 档位；只动这一个模型的条目，别的模型原样。
        let mut current = HashMap::new();
        current.insert("zhipu/glm-5.3".to_string(), "high".to_string());
        let patch = model_thinking_level_patch(&current, "zhipu", "glm-5.4", Some("low")).unwrap();
        assert_eq!(
            patch,
            serde_json::json!({ "modelThinkingLevels": { "zhipu/glm-5.3": "high", "zhipu/glm-5.4": "low" } })
        );
        // 覆盖同一个模型。
        let mut two = current.clone();
        two.insert("zhipu/glm-5.4".to_string(), "low".to_string());
        let patch = model_thinking_level_patch(&two, "zhipu", "glm-5.4", Some("max")).unwrap();
        assert_eq!(
            patch["modelThinkingLevels"]["zhipu/glm-5.4"],
            serde_json::json!("max")
        );
        assert_eq!(
            patch["modelThinkingLevels"]["zhipu/glm-5.3"],
            serde_json::json!("high")
        );
        // 删掉一个：别的还在；删到最后一个：连键一起删（null = 删键）。
        let patch = model_thinking_level_patch(&two, "zhipu", "glm-5.4", None).unwrap();
        assert_eq!(
            patch,
            serde_json::json!({ "modelThinkingLevels": { "zhipu/glm-5.3": "high" } })
        );
        let patch = model_thinking_level_patch(&current, "zhipu", "glm-5.3", None).unwrap();
        assert_eq!(patch, serde_json::json!({ "modelThinkingLevels": null }));
        // 渠道名里带斜杠以外的字符照原样拼；渠道或模型为空 → 报错，不写。
        let patch =
            model_thinking_level_patch(&HashMap::new(), "my-channel", "m:1", Some("off")).unwrap();
        assert_eq!(
            patch["modelThinkingLevels"]["my-channel/m:1"],
            serde_json::json!("off")
        );
        assert!(model_thinking_level_patch(&HashMap::new(), "", "m", Some("high")).is_err());
        assert!(model_thinking_level_patch(&HashMap::new(), "p", "  ", Some("high")).is_err());
    }

    #[test]
    fn model_thinking_levels_in_reads_only_well_formed_entries() {
        let value = serde_json::json!({
            "modelThinkingLevels": { "a/b": "high", "c/d": 3, "e/f": null }
        });
        let map = model_thinking_levels_in(&value);
        assert_eq!(map.get("a/b").map(String::as_str), Some("high"));
        assert_eq!(map.len(), 1);
        assert!(model_thinking_levels_in(&serde_json::json!({ "theme": "dark" })).is_empty());
        assert!(
            model_thinking_levels_in(&serde_json::json!({ "modelThinkingLevels": "oops" }))
                .is_empty()
        );
    }
}

#[cfg(test)]
mod mcp_global_tests {
    use super::upsert_hub_entry_in_root;
    use serde_json::json;

    fn hub_entry() -> serde_json::Value {
        json!({"command": "C:/x/jishu-cli.exe", "args": ["mcp", "serve"]})
    }

    #[test]
    fn upsert_then_remove_manages_only_own_entry() {
        let mut root = json!({"mcpServers": {"user-tool": {"url": "http://x"}}});
        upsert_hub_entry_in_root(&mut root, Some(&hub_entry())).unwrap();
        assert!(root["mcpServers"]["jishu-hub"].is_object());
        assert!(root["mcpServers"]["user-tool"].is_object(), "其余键保留");
        // 覆盖更新自家旧条目（路径变化）。
        upsert_hub_entry_in_root(
            &mut root,
            Some(&json!({"command": "new", "args": ["mcp", "serve"]})),
        )
        .unwrap();
        assert_eq!(root["mcpServers"]["jishu-hub"]["command"], json!("new"));
        // 回收自家，用户键不动。
        upsert_hub_entry_in_root(&mut root, None).unwrap();
        assert!(root["mcpServers"].get("jishu-hub").is_none());
        assert!(root["mcpServers"]["user-tool"].is_object());
    }

    #[test]
    fn user_owned_same_name_entry_is_protected() {
        // 用户自建同名条目（args 形态不符）→ upsert 不覆盖，remove 不回收。
        let mut root =
            json!({"mcpServers": {"jishu-hub": {"url": "http://x", "args": ["--stdio"]}}});
        upsert_hub_entry_in_root(&mut root, Some(&hub_entry())).unwrap();
        assert_eq!(root["mcpServers"]["jishu-hub"]["url"], json!("http://x"));
        upsert_hub_entry_in_root(&mut root, None).unwrap();
        assert!(root["mcpServers"]["jishu-hub"].is_object());
        // 空根也能 upsert。
        let mut fresh = json!({});
        upsert_hub_entry_in_root(&mut fresh, Some(&hub_entry())).unwrap();
        assert!(fresh["mcpServers"]["jishu-hub"].is_object());
    }
}
