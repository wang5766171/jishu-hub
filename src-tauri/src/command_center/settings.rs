//! 指挥台设置的来源（v0.10.0 一页纸批注第 5 条）。
//!
//! 设置只有一处真源：**插件配置面**。用户在插件中心「核心引擎」的「任务指挥台」卡上改，
//! 前端经 `plugin_config_set` 写进 `~/.jishu-hub/plugins-config.json` 的 `session.command-center`
//! 一组（只存与默认值不同的键）；引擎这里读同一份。档案库里原来的 `settings` 表（键
//! `cc_settings`）不再读写——v0.10.0 没有发过版、没有存量用户，不做迁移。
//!
//! 键名与前端描述符 `src/features/session-kernel/plugins/builtin/command-center-plugin.ts` 的
//! configSchema 逐字对应，两边对不上由本文件末尾的守卫测试拦住：改一边必须改另一边。
//!
//! 引擎不信任配置文件：缺的、类型不对的、越界的项一律回落默认值，只记一条日志，
//! **不写回文件**（「读不出来」不等于「没设置」，不得替用户覆盖，DEVELOP_READ §13）。

use std::collections::HashMap;
use std::path::Path;

use serde_json::Value;

use super::model::{CcSettings, Tier};

/// 「任务指挥台」在插件中心的 id（前端描述符同 id）。
pub const PLUGIN_ID: &str = "session.command-center";

// configSchema 的键（与前端描述符逐字对应）。
pub const KEY_STUCK_MINUTES: &str = "stuckThresholdMinutes";
pub const KEY_MAX_AUTO_HANDLES: &str = "maxAutoHandles";
pub const KEY_AUTO_RUN_DEFAULT: &str = "autoRunDefault";
pub const KEY_DEFAULT_TIER: &str = "defaultTier";
pub const KEY_AUTO_RETRY_AFTER_RESTART: &str = "autoRetryAfterRestart";
pub const KEY_MAX_PARALLEL: &str = "maxParallelSteps";
pub const KEY_DISPATCH_TIMEOUT: &str = "dispatchTimeoutSecs";

/// 全部键（守卫用：前端描述符里的键必须恰好是这些）。
#[cfg(test)]
pub const ALL_KEYS: [&str; 7] = [
    KEY_STUCK_MINUTES,
    KEY_MAX_AUTO_HANDLES,
    KEY_AUTO_RUN_DEFAULT,
    KEY_DEFAULT_TIER,
    KEY_AUTO_RETRY_AFTER_RESTART,
    KEY_MAX_PARALLEL,
    KEY_DISPATCH_TIMEOUT,
];

/// 卡住时间在配置里按「分钟」记（界面上是 1 ~ 60 分钟），读出来换成秒。
const STUCK_MINUTES_RANGE: (u64, u64) = (1, 60);

/// 此刻生效的设置：读插件配置面。读不到文件、文件损坏、这一组不存在 → 全部默认值。
pub fn load() -> CcSettings {
    read_from(&crate::agent::plugin_options::config_path())
}

/// 从指定文件读（测试用临时目录；生产走 [`load`]）。文件不存在或损坏按没有配置处理。
pub(super) fn read_from(path: &Path) -> CcSettings {
    let Ok(content) = std::fs::read_to_string(path) else {
        return CcSettings::default();
    };
    let Ok(all) = serde_json::from_str::<HashMap<String, HashMap<String, Value>>>(&content) else {
        log::warn!("[command-center] plugins-config.json 读不出来，指挥台设置按默认值");
        return CcSettings::default();
    };
    let (settings, rejected) = from_values(all.get(PLUGIN_ID));
    if !rejected.is_empty() {
        log::warn!(
            "[command-center] 插件配置里这几项取值不对，按默认值：{}",
            rejected.join("、")
        );
    }
    settings
}

/// 配置里的一个非负整数：没有 → `None`；有但不是整数或不在范围里 → `None` 并记下键名。
fn number(
    values: &HashMap<String, Value>,
    key: &str,
    lo: u64,
    hi: u64,
    rejected: &mut Vec<String>,
) -> Option<u64> {
    match values.get(key) {
        None => None,
        Some(Value::Number(n)) => match n.as_u64() {
            Some(v) if v >= lo && v <= hi => Some(v),
            _ => {
                rejected.push(key.to_string());
                None
            }
        },
        Some(_) => {
            rejected.push(key.to_string());
            None
        }
    }
}

/// 配置里的一个开关：没有 → `None`；有但不是布尔 → `None` 并记下键名。
fn flag(values: &HashMap<String, Value>, key: &str, rejected: &mut Vec<String>) -> Option<bool> {
    match values.get(key) {
        None => None,
        Some(Value::Bool(b)) => Some(*b),
        Some(_) => {
            rejected.push(key.to_string());
            None
        }
    }
}

/// 把「任务指挥台」那一组配置变成设置。返回 (设置, 被拒的键)：缺的、类型不对的、越界的
/// 项各自回落默认值并记下键名。不认识的键不理。
pub(super) fn from_values(values: Option<&HashMap<String, Value>>) -> (CcSettings, Vec<String>) {
    let empty = HashMap::new();
    let values = values.unwrap_or(&empty);
    let mut settings = CcSettings::default();
    let mut rejected = Vec::new();

    let (lo, hi) = STUCK_MINUTES_RANGE;
    if let Some(minutes) = number(values, KEY_STUCK_MINUTES, lo, hi, &mut rejected) {
        settings.stuck_threshold_secs = minutes * 60;
    }
    let (lo, hi) = CcSettings::PARALLEL_RANGE;
    if let Some(v) = number(
        values,
        KEY_MAX_PARALLEL,
        lo as u64,
        hi as u64,
        &mut rejected,
    ) {
        settings.max_parallel_steps = v as u32;
    }
    let (lo, hi) = CcSettings::DISPATCH_RANGE;
    if let Some(v) = number(values, KEY_DISPATCH_TIMEOUT, lo, hi, &mut rejected) {
        settings.dispatch_timeout_secs = v;
    }
    let (lo, hi) = CcSettings::AUTO_HANDLES_RANGE;
    if let Some(v) = number(
        values,
        KEY_MAX_AUTO_HANDLES,
        lo as u64,
        hi as u64,
        &mut rejected,
    ) {
        settings.max_auto_handles = v as u32;
    }
    if let Some(v) = flag(values, KEY_AUTO_RUN_DEFAULT, &mut rejected) {
        settings.auto_run_default = v;
    }
    match values.get(KEY_DEFAULT_TIER) {
        None => {}
        Some(Value::String(s)) => match Tier::parse(s) {
            Some(tier) => settings.default_tier = tier,
            None => rejected.push(KEY_DEFAULT_TIER.to_string()),
        },
        Some(_) => rejected.push(KEY_DEFAULT_TIER.to_string()),
    }
    if let Some(v) = flag(values, KEY_AUTO_RETRY_AFTER_RESTART, &mut rejected) {
        settings.auto_retry_after_restart = v;
    }
    (settings, rejected)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn values(pairs: &[(&str, Value)]) -> HashMap<String, Value> {
        pairs
            .iter()
            .map(|(k, v)| (k.to_string(), v.clone()))
            .collect()
    }

    #[test]
    fn nothing_configured_means_defaults() {
        let (settings, rejected) = from_values(None);
        assert_eq!(settings, CcSettings::default());
        assert!(rejected.is_empty());
        let (settings, rejected) = from_values(Some(&HashMap::new()));
        assert_eq!(settings, CcSettings::default());
        assert!(rejected.is_empty());
    }

    /// 用户点名的三项 + agent 补充的四项，逐键读出来。
    #[test]
    fn every_key_is_read() {
        let all = values(&[
            (KEY_STUCK_MINUTES, serde_json::json!(5)),
            (KEY_MAX_AUTO_HANDLES, serde_json::json!(3)),
            (KEY_AUTO_RUN_DEFAULT, serde_json::json!(true)),
            (KEY_DEFAULT_TIER, serde_json::json!("manual_review")),
            (KEY_AUTO_RETRY_AFTER_RESTART, serde_json::json!(false)),
            (KEY_MAX_PARALLEL, serde_json::json!(6)),
            (KEY_DISPATCH_TIMEOUT, serde_json::json!(120)),
            ("somethingElse", serde_json::json!(1)),
        ]);
        let (settings, rejected) = from_values(Some(&all));
        assert!(rejected.is_empty(), "不认识的键不理：{rejected:?}");
        assert_eq!(settings.stuck_threshold_secs, 300);
        assert_eq!(settings.max_auto_handles, 3);
        assert!(settings.auto_run_default);
        assert_eq!(settings.default_tier, Tier::ManualReview);
        assert!(!settings.auto_retry_after_restart);
        assert_eq!(settings.max_parallel_steps, 6);
        assert_eq!(settings.dispatch_timeout_secs, 120);
    }

    /// 缺的、类型不对的、越界的、不认识的档位：各自回落默认值，别的项照常生效。
    #[test]
    fn bad_values_fall_back_to_defaults_one_by_one() {
        let all = values(&[
            (KEY_STUCK_MINUTES, serde_json::json!(0)),
            (KEY_MAX_AUTO_HANDLES, serde_json::json!(101)),
            (KEY_AUTO_RUN_DEFAULT, serde_json::json!("yes")),
            (KEY_DEFAULT_TIER, serde_json::json!("no_such_tier")),
            (KEY_AUTO_RETRY_AFTER_RESTART, serde_json::json!(1)),
            (KEY_MAX_PARALLEL, serde_json::json!(2.5)),
            (KEY_DISPATCH_TIMEOUT, serde_json::json!("600")),
        ]);
        let (settings, rejected) = from_values(Some(&all));
        assert_eq!(settings, CcSettings::default());
        let mut sorted = rejected;
        sorted.sort();
        let mut expected = ALL_KEYS.map(str::to_string).to_vec();
        expected.sort();
        assert_eq!(sorted, expected);
    }

    /// 自动处置次数默认 10；0 合法（不自动处置）。
    #[test]
    fn auto_handles_default_is_ten_and_zero_is_allowed() {
        assert_eq!(CcSettings::default().max_auto_handles, 10);
        let all = values(&[(KEY_MAX_AUTO_HANDLES, serde_json::json!(0))]);
        let (settings, rejected) = from_values(Some(&all));
        assert!(rejected.is_empty());
        assert_eq!(settings.max_auto_handles, 0);
        assert!(settings.auto_retry_after_restart, "重启后自动重试默认开");
        assert!(!settings.auto_run_default, "「自动执行」默认不勾");
        assert_eq!(settings.default_tier, Tier::FullAuto);
    }

    #[test]
    fn reading_a_file_tolerates_missing_and_broken_files() {
        let dir = tempfile::tempdir().expect("临时目录");
        let path = dir.path().join("plugins-config.json");
        assert_eq!(read_from(&path), CcSettings::default(), "文件不存在");

        std::fs::write(&path, "{invalid").unwrap();
        assert_eq!(read_from(&path), CcSettings::default(), "文件损坏");

        // 别的插件的配置不影响指挥台。
        std::fs::write(&path, r#"{"session.artifacts": {"maxAutoHandles": 99}}"#).unwrap();
        assert_eq!(read_from(&path), CcSettings::default());

        let content = format!(
            r#"{{"{}": {{"{}": 2, "{}": true}}, "session.artifacts": {{"x": 1}}}}"#,
            PLUGIN_ID, KEY_STUCK_MINUTES, KEY_AUTO_RUN_DEFAULT
        );
        std::fs::write(&path, content).unwrap();
        let settings = read_from(&path);
        assert_eq!(settings.stuck_threshold_secs, 120);
        assert!(settings.auto_run_default);
    }

    /// 守卫：前端描述符里的配置键恰好是 [`ALL_KEYS`] 这七个（两边逐字对得上）。
    #[test]
    fn frontend_descriptor_declares_exactly_these_keys() {
        let source = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../src/features/session-kernel/plugins/builtin/command-center-plugin.ts");
        let text =
            std::fs::read_to_string(&source).expect("读得到前端描述符 command-center-plugin.ts");
        let mut found: Vec<&str> = text
            .lines()
            .filter_map(|line| line.trim().strip_prefix("key: \""))
            // 表单分组（section）自己的 key 只是分组用，不是设置项。
            .filter(|key| !key.starts_with("section."))
            .map(|rest| rest.split('"').next().unwrap_or_default())
            .collect();
        found.sort_unstable();
        let mut expected = ALL_KEYS;
        expected.sort_unstable();
        assert_eq!(
            found, expected,
            "configSchema 的键与 settings.rs 的 ALL_KEYS 对不上"
        );
        // id 的两处：描述符用的常量，常量的定义。
        assert!(
            text.contains(&format!(
                "export const COMMAND_CENTER_PLUGIN_ID = \"{PLUGIN_ID}\";"
            )),
            "描述符的 id 常量与 PLUGIN_ID 对不上"
        );
        // 卡住时间在前端按分钟、范围 1~60：换算后正好落在 STUCK_RANGE 里。
        assert!(text.contains("min: 1") && text.contains("max: 60"));
    }
}
