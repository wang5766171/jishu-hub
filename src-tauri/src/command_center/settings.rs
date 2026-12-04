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
//! 越界的值**不是钳回范围**，是按没设置处理——用户填错了就回到默认值，不替他猜想要哪个边。

use std::collections::HashMap;
use std::path::Path;
use std::time::SystemTime;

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
/// 不记日志；要记日志的调用方走 [`load_reported`]（巡检每 2 秒读一次，同一个问题不能每次都记）。
pub fn load() -> CcSettings {
    load_reported().settings
}

/// 读出来的一份：设置 + 「哪里不对」的一句话（没问题 = `None`）+ 配置文件的修改时刻（没读到文件 = `None`）。
pub(crate) struct Loaded {
    pub settings: CcSettings,
    pub problem: Option<String>,
    pub stamp: Option<SystemTime>,
}

/// 记下的一个配置问题：那句话 + 那时配置文件的修改时刻。
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct NotedProblem {
    pub text: String,
    pub stamp: Option<SystemTime>,
}

/// 「同一个问题只记一次」的判定（纯函数）。`noted` 是上一次记下的。这次要记 = 有问题，并且
/// （和上次记的不是同一句，或者虽然是同一句、但文件在那之后动过——中间修好过又坏成同一句，是新出现的）。
/// 没问题就把记下的清空。返回这次要不要记。
pub(crate) fn note_problem(
    noted: &mut Option<NotedProblem>,
    problem: Option<&str>,
    stamp: Option<SystemTime>,
) -> bool {
    let Some(text) = problem else {
        *noted = None;
        return false;
    };
    let fresh = noted
        .as_ref()
        .map_or(true, |n| n.text != text || n.stamp != stamp);
    *noted = Some(NotedProblem {
        text: text.to_string(),
        stamp,
    });
    fresh
}

/// 同 [`load`]，把读到的问题带出来给调用方记日志。
pub(crate) fn load_reported() -> Loaded {
    read_reported(&crate::agent::plugin_options::config_path())
}

/// 文件的修改时刻（读不到 = `None`）。
fn stamp_of(path: &Path) -> Option<SystemTime> {
    std::fs::metadata(path)
        .and_then(|meta| meta.modified())
        .ok()
}

/// 从指定文件读（测试用临时目录；生产走 [`load`] / [`load_reported`]）。
/// 文件不存在 = 从没设置过，不是问题；读不出来、不是合法的 JSON、最外层不是对象、这一组里有坏值，
/// 各自回落默认值并说明是哪里不对。
pub(super) fn read_reported(path: &Path) -> Loaded {
    let defaults_with = |problem: Option<String>| Loaded {
        settings: CcSettings::default(),
        problem,
        stamp: stamp_of(path),
    };
    let content = match std::fs::read_to_string(path) {
        Ok(content) => content,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return defaults_with(None),
        Err(e) => {
            return defaults_with(Some(format!(
                "plugins-config.json 读不出来，指挥台设置按默认值（{e}）"
            )))
        }
    };
    // 最外层必须是「插件 id → 设置项」这样一个对象：语法坏了和形状不对分开说，排查时不会被带偏。
    let shape = match serde_json::from_str::<serde_json::Map<String, Value>>(&content) {
        Ok(map) => map,
        Err(e) if e.classify() == serde_json::error::Category::Data => {
            return defaults_with(Some(
                "plugins-config.json 的最外层不是一个对象（应为「插件 id → 设置项」），指挥台设置按默认值"
                    .to_string(),
            ))
        }
        Err(_) => {
            return defaults_with(Some(
                "plugins-config.json 不是合法的 JSON，指挥台设置按默认值".to_string(),
            ))
        }
    };
    // 每个插件的组各是一个对象；不是对象的组（不该有）当没有。
    let all: HashMap<String, HashMap<String, Value>> =
        serde_json::from_value(Value::Object(shape)).unwrap_or_default();
    let (settings, rejected) = from_values(all.get(PLUGIN_ID));
    let problem = (!rejected.is_empty()).then(|| {
        format!(
            "插件配置里这几项取值不对，按默认值：{}",
            rejected.join("、")
        )
    });
    Loaded {
        settings,
        problem,
        stamp: stamp_of(path),
    }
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
    use std::time::Duration;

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
        let missing = read_reported(&path);
        assert_eq!(missing.settings, CcSettings::default(), "文件不存在");
        assert_eq!(missing.problem, None, "从没设置过不是问题，不记日志");

        std::fs::write(&path, "{invalid").unwrap();
        let broken = read_reported(&path);
        assert_eq!(broken.settings, CcSettings::default(), "文件损坏");
        assert!(broken
            .problem
            .as_deref()
            .is_some_and(|p| p.contains("不是合法的 JSON")));

        // 最外层不是对象（比如整个文件是一个数组）：语法是好的，问题是形状——分开说，排查时不被带偏。
        std::fs::write(&path, "[]").unwrap();
        let shaped = read_reported(&path);
        assert_eq!(shaped.settings, CcSettings::default());
        let problem = shaped.problem.as_deref().expect("形状不对要说明");
        assert!(problem.contains("最外层不是一个对象"), "{problem}");
        assert!(!problem.contains("不是合法的 JSON"), "{problem}");
        assert_eq!(shaped.stamp, stamp_of(&path), "带上文件的修改时刻");
        assert!(shaped.stamp.is_some());

        // 别的插件的配置不影响指挥台。
        std::fs::write(&path, r#"{"session.artifacts": {"maxAutoHandles": 99}}"#).unwrap();
        let other = read_reported(&path);
        assert_eq!(other.settings, CcSettings::default());
        assert_eq!(other.problem, None, "别的插件组里的值不归指挥台管");

        let content = format!(
            r#"{{"{}": {{"{}": 2, "{}": true}}, "session.artifacts": {{"x": 1}}}}"#,
            PLUGIN_ID, KEY_STUCK_MINUTES, KEY_AUTO_RUN_DEFAULT
        );
        std::fs::write(&path, content).unwrap();
        let settings = read_reported(&path);
        assert_eq!(settings.settings.stuck_threshold_secs, 120);
        assert!(settings.settings.auto_run_default);
        assert_eq!(settings.problem, None);

        // 这一组里有坏值：别的项照常生效，问题里点名是哪几项。
        let content = format!(
            r#"{{"{}": {{"{}": 2, "{}": 0.5}}}}"#,
            PLUGIN_ID, KEY_STUCK_MINUTES, KEY_MAX_PARALLEL
        );
        std::fs::write(&path, content).unwrap();
        let bad = read_reported(&path);
        assert_eq!(bad.settings.stuck_threshold_secs, 120, "好的一项照常生效");
        assert_eq!(
            bad.settings.max_parallel_steps, 3,
            "坏的一项回落默认值（不是钳到边）"
        );
        assert_eq!(
            bad.problem.as_deref(),
            Some("插件配置里这几项取值不对，按默认值：maxParallelSteps")
        );
    }

    /// 文件被别的进程独占着打不开：按默认值 + 说「读不出来」（不是「不是合法的 JSON」）；占用解除后照常读。
    #[test]
    #[cfg(windows)]
    fn a_file_that_cannot_be_opened_is_reported_as_unreadable() {
        use std::os::windows::fs::OpenOptionsExt;

        let dir = tempfile::tempdir().expect("临时目录");
        let path = dir.path().join("plugins-config.json");
        std::fs::write(&path, "{}").unwrap();
        {
            // 独占打开（不共享读、写、删）：期间别的读取一律失败，相当于「被占用 / 没权限」。
            let _held = std::fs::OpenOptions::new()
                .read(true)
                .share_mode(0)
                .open(&path)
                .expect("独占打开");
            let unreadable = read_reported(&path);
            assert_eq!(unreadable.settings, CcSettings::default());
            let problem = unreadable.problem.as_deref().expect("要说明读不出来");
            assert!(problem.contains("读不出来"), "{problem}");
        }
        let readable = read_reported(&path);
        assert_eq!(readable.problem, None);
    }

    /// 「同一个问题只记一次」：同一句话 + 文件没动过 = 旧问题，不记；换了一句、或者文件动过 = 新问题，记；
    /// 问题消失后把记下的清空，下次再出现重新记。
    #[test]
    fn the_same_problem_is_noted_once_until_the_file_changes() {
        let t0 = SystemTime::UNIX_EPOCH;
        let t1 = t0 + Duration::from_secs(1);
        let mut noted = None;
        assert!(
            note_problem(&mut noted, Some("坏值"), Some(t0)),
            "第一次：记"
        );
        assert!(
            !note_problem(&mut noted, Some("坏值"), Some(t0)),
            "同一句、文件没动：不记"
        );
        assert!(
            note_problem(&mut noted, Some("读不出来"), Some(t0)),
            "换了一句：记"
        );
        assert!(
            note_problem(&mut noted, Some("读不出来"), Some(t1)),
            "同一句、文件动过（中间修好又坏成同一句）：记"
        );
        assert!(
            !note_problem(&mut noted, None, Some(t1)),
            "问题解决了：不记"
        );
        assert_eq!(noted, None, "记下的清空");
        assert!(
            note_problem(&mut noted, Some("读不出来"), Some(t1)),
            "解决后同样的再出现：记"
        );
        // 读不到文件的修改时刻也是一种状态：一直读不到、一直是同一句，就不重复记。
        assert!(note_problem(&mut noted, Some("坏值"), None));
        assert!(!note_problem(&mut noted, Some("坏值"), None));
    }

    /// 守卫：前端描述符里的配置键恰好是 [`ALL_KEYS`] 这七个（两边逐字对得上），默认值与范围也一致——
    /// 配置文件只存和默认值不同的键，默认值前后端各写一份，一边改了另一边不跟就悄悄错位。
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

        // 默认值与范围：逐项和 Rust 这边的对。
        let defaults = CcSettings::default();
        let stuck_minutes = defaults.stuck_threshold_secs / 60;
        let (stuck_lo, stuck_hi) = STUCK_MINUTES_RANGE;
        let (par_lo, par_hi) = CcSettings::PARALLEL_RANGE;
        let (dis_lo, dis_hi) = CcSettings::DISPATCH_RANGE;
        let (han_lo, han_hi) = CcSettings::AUTO_HANDLES_RANGE;
        for (key, field, want) in [
            (KEY_STUCK_MINUTES, "default", stuck_minutes.to_string()),
            (KEY_STUCK_MINUTES, "min", stuck_lo.to_string()),
            (KEY_STUCK_MINUTES, "max", stuck_hi.to_string()),
            (
                KEY_MAX_AUTO_HANDLES,
                "default",
                defaults.max_auto_handles.to_string(),
            ),
            (KEY_MAX_AUTO_HANDLES, "min", han_lo.to_string()),
            (KEY_MAX_AUTO_HANDLES, "max", han_hi.to_string()),
            (
                KEY_MAX_PARALLEL,
                "default",
                defaults.max_parallel_steps.to_string(),
            ),
            (KEY_MAX_PARALLEL, "min", par_lo.to_string()),
            (KEY_MAX_PARALLEL, "max", par_hi.to_string()),
            (
                KEY_AUTO_RUN_DEFAULT,
                "default",
                defaults.auto_run_default.to_string(),
            ),
            (
                KEY_AUTO_RETRY_AFTER_RESTART,
                "default",
                defaults.auto_retry_after_restart.to_string(),
            ),
            (KEY_DEFAULT_TIER, "default", "\"full_auto\"".to_string()),
            (
                KEY_DISPATCH_TIMEOUT,
                "default",
                defaults.dispatch_timeout_secs.to_string(),
            ),
            (KEY_DISPATCH_TIMEOUT, "min", dis_lo.to_string()),
            (KEY_DISPATCH_TIMEOUT, "max", dis_hi.to_string()),
        ] {
            assert_eq!(
                field_literal(&text, key, field).as_deref(),
                Some(want.as_str()),
                "前端描述符里 {key} 的 {field} 与 Rust 这边对不上"
            );
        }
        // 默认审批方式的落库名与 `Tier::parse` 认的一致。
        assert_eq!(Tier::parse("full_auto"), Some(defaults.default_tier));
    }

    /// 描述符里某个字段（按 `key: "<key>"` 找到那一项）的某个属性的字面量（去掉行尾逗号）。
    fn field_literal<'a>(text: &'a str, key: &str, field: &str) -> Option<&'a str> {
        let head = format!("key: \"{key}\",");
        let start = text.find(&head)? + head.len();
        let rest = &text[start..];
        let end = rest.find("key: \"").unwrap_or(rest.len());
        let line = rest[..end]
            .lines()
            .find(|l| l.trim().starts_with(&format!("{field}:")))?;
        Some(line.trim()[field.len() + 1..].trim().trim_end_matches(','))
    }
}
