//! v0.10.3 需求33：内置扩展的**宿主×预检探针**与**两条断言**（装着 == 意图版本、
//! 宿主 exports × 子代理预检）及其收尾（回退 / 记录 / 清副本）与横幅数据源。
//!
//! 从 [`super::integrity`] 按超线登记表（守卫 C-43）的拆分方案整段搬来，只搬位置
//! 不改逻辑：修复链（指纹 / 试装载 / 修一次）仍留 [`super::integrity`]，两边只经
//! [`IntegrityRecord`] 与 `verify_after_install_locked` / `startup_check` 相接。

use std::collections::BTreeMap;
use std::path::Path;

use super::builtin_extensions;
use super::integrity::{
    discard_last_good, fingerprint_of, host_root, host_version_of, load_record, now_ms,
    record_builtin_fingerprints, restore_last_good, Fingerprint, IntegrityRecord, LAST_GOOD_SUFFIX,
};

/// v0.10.3 需求33：一条断言的结果。`kind` = `version`（装着 == 意图版本）或
/// `host_compat`（宿主 exports × 子代理预检）。
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub(crate) struct AssertionItem {
    pub(crate) dir: String,
    pub(crate) kind: AssertionKind,
    /// 给人看的一句（横幅文案的正文）。
    pub(crate) detail: String,
    /// `host_compat`：预检缺的别名。
    #[serde(default)]
    pub(crate) missing: Vec<String>,
    /// `version`：该装的版本（意图）。
    #[serde(default)]
    pub(crate) intent: Option<String>,
    /// `version`：此刻装着的版本（没装 = None）。
    #[serde(default)]
    pub(crate) installed: Option<String>,
    /// `version`：意图来自手动更新记录（false = 清单钉版）——横幅据它说「你换过的版本」。
    #[serde(default)]
    pub(crate) manual: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum AssertionKind {
    Version,
    HostCompat,
}

/// v0.10.3 需求33：最近一次核对的结果（横幅的数据源）。
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub(crate) struct AssertionSnapshot {
    /// 核对时刻（毫秒时间戳）。
    pub(crate) checked_at_ms: i64,
    /// 核对了几条（过的 + 没过的）。
    pub(crate) checked: usize,
    /// 没过的那些；全过 = 空表。
    pub(crate) failed: Vec<AssertionItem>,
}

/// v0.10.3 需求33：某个内置包被判「与宿主不兼容」——同一宿主版本、同一意图版本
/// 不再重装（装了也一样）；宿主升级后自动重试。
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub(crate) struct IncompatibleVerdict {
    /// 判为不兼容的那一版（当时的意图版本）。
    pub(crate) version: String,
    /// 预检缺的别名。
    pub(crate) missing: Vec<String>,
    /// 判定时宿主（pi coding-agent）的版本。
    pub(crate) host_version: String,
    /// 判定时刻（毫秒时间戳）。
    pub(crate) since_ms: i64,
    /// 不兼容后放回了哪一版（`.last-good` 回退）；None = 没有能放回的。
    #[serde(default)]
    pub(crate) fell_back_to: Option<String>,
}

/// v0.10.3 需求33：按意图装过一次仍对不上（装着 ≠ 意图）——指纹没变不再装。
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub(crate) struct InstallMiss {
    pub(crate) spec: String,
    #[serde(default)]
    pub(crate) fingerprint: Option<Fingerprint>,
    pub(crate) at_ms: i64,
}
// ── v0.10.3 需求33：宿主 exports × 子代理预检 ──

/// 预检探针脚本（用引擎自带的 node 跑；落成临时 `.mjs` 文件再起——Windows 下子进程经
/// `cmd /C` 起多行参数会被截在第一个换行，`-e` 传不进去；参数走环境变量）。只读：import
/// pi-subagents 的 `runner-aliases.js`，对宿主根调它自己的 `resolveHostPeerAliases`，把
/// 解析数与 missing 清单打成 JSON。和 D5 排查报告附录 A 的探针是同一段逻辑。
const HOST_PROBE_SCRIPT: &str = r#"
import { pathToFileURL } from "node:url";
const m = await import(pathToFileURL(process.env.JISHU_HOST_PROBE_ALIASES).href);
const r = m.resolveHostPeerAliases(process.env.JISHU_HOST_PROBE_ROOT);
process.stdout.write(JSON.stringify({ resolved: Object.keys(r.aliases || {}).length, missing: r.missing || [] }));
"#;

/// 探针结果：`error` 非空 = **无法核对**（脚本不在 / node 起不来 / 输出认不出）——
/// 不是「不兼容」，不断言、只告警；`error` 空且 `missing` 非空 = 不兼容。
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct HostCompat {
    pub(crate) resolved: usize,
    pub(crate) missing: Vec<String>,
    pub(crate) error: Option<String>,
}

impl HostCompat {
    fn unable(reason: impl Into<String>) -> Self {
        Self {
            resolved: 0,
            missing: Vec::new(),
            error: Some(reason.into()),
        }
    }

    /// 能判且没缺。
    pub(crate) fn is_ok(&self) -> bool {
        self.error.is_none() && self.missing.is_empty()
    }
}

#[cfg(test)]
type HostProbeFn = std::sync::Arc<dyn Fn(&Path, &Path) -> HostCompat + Send + Sync>;
#[cfg(test)]
pub(crate) static HOST_PROBE_HOOK: std::sync::Mutex<Option<HostProbeFn>> =
    std::sync::Mutex::new(None);

/// 对 `package_dir`（pi-subagents 的包目录——正式的或 `.last-good` 副本）跑一次预检
/// 探针，宿主根 = [`host_root`]。用引擎自带的 node（`resolve_pi_runtime` 的程序）、
/// 带期限（[`HOST_PROBE_TIMEOUT`]）；脚本落成临时文件（见 [`HOST_PROBE_SCRIPT`]）。
pub(crate) async fn probe_host_compat(package_dir: &Path, host_root: &Path) -> HostCompat {
    #[cfg(test)]
    {
        let hook = HOST_PROBE_HOOK
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        if let Some(hook) = hook {
            return hook(package_dir, host_root);
        }
    }
    let started = std::time::Instant::now();
    let result = run_host_probe(package_dir, host_root).await;
    log::info!(
        "[pi-integrity] 宿主×预检探针（{}，宿主 {}，耗时 {}ms）：{}",
        package_dir.display(),
        host_root.display(),
        started.elapsed().as_millis(),
        match &result.error {
            Some(e) => format!("无法核对——{e}"),
            None => format!(
                "解析 {} 条，缺 {}",
                result.resolved,
                if result.missing.is_empty() {
                    "(无)".to_string()
                } else {
                    result.missing.join(" | ")
                }
            ),
        }
    );
    result
}

/// 探针期限：import 一个模块 + 读十几个 package.json，正常 1～2 秒；30 秒覆盖慢盘冷启。
const HOST_PROBE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(30);

async fn run_host_probe(package_dir: &Path, host_root: &Path) -> HostCompat {
    let aliases = package_dir
        .join("src")
        .join("runs")
        .join("background")
        .join("runner-aliases.js");
    if !aliases.is_file() {
        return HostCompat::unable(format!("预检脚本不在：{}", aliases.display()));
    }
    if !host_root.join("package.json").is_file() {
        return HostCompat::unable(format!(
            "宿主根读不到 package.json：{}",
            host_root.display()
        ));
    }
    let Ok(runtime) = super::pi_runtime::resolve_pi_runtime() else {
        return HostCompat::unable("无法定位引擎（node）");
    };
    let script = std::env::temp_dir().join("jishu-host-probe.mjs");
    let body = format!("{}\n", HOST_PROBE_SCRIPT.trim());
    let needs_write = std::fs::read_to_string(&script)
        .map(|c| c != body)
        .unwrap_or(true);
    if needs_write {
        if let Err(e) = std::fs::write(&script, &body) {
            return HostCompat::unable(format!("探针脚本写不到 {}：{e}", script.display()));
        }
    }
    let mut cmd = crate::os_adapter::shell::shell_command(
        &runtime.program.to_string_lossy(),
        vec![script.to_string_lossy().to_string()],
    );
    cmd.env("JISHU_HOST_PROBE_ALIASES", &aliases);
    cmd.env("JISHU_HOST_PROBE_ROOT", host_root);
    cmd.env_remove("NODE_OPTIONS");
    #[cfg(target_os = "windows")]
    crate::process_command::tokio_no_window(&mut cmd);
    let out = match crate::process_command::run_bounded_command(
        cmd,
        "宿主×预检探针",
        |e| format!("探针起不来：{e}"),
        HOST_PROBE_TIMEOUT,
    )
    .await
    {
        Ok(out) => out,
        Err(e) => return HostCompat::unable(e),
    };
    if !out.status.success() {
        return HostCompat::unable(format!(
            "探针进程退出码 {:?}：{}",
            out.status.code(),
            String::from_utf8_lossy(&out.stderr).trim()
        ));
    }
    let stdout = String::from_utf8_lossy(&out.stdout);
    match serde_json::from_str::<serde_json::Value>(stdout.trim()) {
        Ok(v) => HostCompat {
            resolved: v.get("resolved").and_then(|x| x.as_u64()).unwrap_or(0) as usize,
            missing: v
                .get("missing")
                .and_then(|x| x.as_array())
                .map(|a| {
                    a.iter()
                        .filter_map(|s| s.as_str().map(str::to_string))
                        .collect()
                })
                .unwrap_or_default(),
            error: None,
        },
        Err(e) => HostCompat::unable(format!("探针输出认不出（{e}）：{}", stdout.trim())),
    }
}
// ── v0.10.3 需求33：两条断言 ──

/// 宿主×预检那条断言的结论（[`settle_assertions`] 据此决定清不清「不兼容」判定）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum HostCheckOutcome {
    /// 池里有 pi-subagents、探针跑成了、没缺。
    Passed,
    /// 没过（已列进 failed）。
    Failed,
    /// 探针无法核对 / 池里没装 / 定位不到宿主根——不下结论。
    Unable,
}

/// 逐内置包核两条断言，只返回没过的：
/// - `version`：装着 == 意图版本（[`super::install::intent_version_of`]）——**只核装着的**；
///   「没装」不归断言管（补装走自愈那条路，与本模块「没有不在修复路径里」同一口径）；
/// - `host_compat`：pi-subagents 在池里时，对它的包目录跑一次预检探针（宿主根 =
///   [`host_root`]）；探针无法核对不算没过（只告警）。
/// 没过的条目带横幅要用的字段（意图 / 缺的别名）。返回的第二个值是宿主×预检的结论。
pub(super) async fn check_builtin_assertions(
    root: &Path,
) -> (Vec<AssertionItem>, HostCheckOutcome, usize) {
    let mut failed = Vec::new();
    let mut checked = 0;
    for (_source, dir, _) in builtin_extensions() {
        let installed = super::install::package_version_in(root, dir);
        let Some(v) = installed else {
            continue;
        };
        checked += 1;
        let intent = super::install::intent_version_of(dir, Some(v.as_str()));
        if v != intent.version {
            failed.push(AssertionItem {
                dir: dir.clone(),
                kind: AssertionKind::Version,
                detail: format!(
                    "装着 {v}，该装 {}（{}）",
                    intent.version,
                    if intent.manual {
                        "手动更新记录"
                    } else {
                        "清单钉版"
                    }
                ),
                missing: Vec::new(),
                intent: Some(intent.version.clone()),
                installed: Some(v.clone()),
                manual: intent.manual,
            });
        }
    }
    let mut host_outcome = HostCheckOutcome::Unable;
    let subagents = root.join("pi-subagents");
    checked += 1;
    if let (true, Some(host)) = (subagents.is_dir(), host_root()) {
        let compat = probe_host_compat(&subagents, &host).await;
        match compat.error {
            Some(e) => log::warn!("[pi-ext-assert] 宿主×预检无法核对（不断言）：{e}"),
            None if !compat.missing.is_empty() => {
                failed.push(AssertionItem {
                    dir: "pi-subagents".to_string(),
                    kind: AssertionKind::HostCompat,
                    detail: format!(
                        "与当前引擎不兼容：后台派单预检缺 {}",
                        compat.missing.join(", ")
                    ),
                    missing: compat.missing,
                    intent: None,
                    installed: super::install::package_version_in(root, "pi-subagents"),
                    manual: false,
                });
                host_outcome = HostCheckOutcome::Failed;
            }
            None => host_outcome = HostCheckOutcome::Passed,
        }
    } else {
        log::info!("[pi-ext-assert] 池里没有 pi-subagents 或定位不到宿主根，宿主×预检跳过");
    }
    if failed.is_empty() {
        log::info!(
            "[pi-ext-assert] 两条断言全过（核了 {checked} 条：装着 == 意图；宿主×预检无缺）"
        );
    } else {
        for item in &failed {
            log::warn!(
                "[pi-ext-assert] {} 没过：{}",
                match item.kind {
                    AssertionKind::Version => "装着 == 意图版本",
                    AssertionKind::HostCompat => "宿主 exports × 子代理预检",
                },
                item.detail
            );
        }
    }
    (failed, host_outcome, checked)
}

/// 断言没收尾：
/// - 宿主×预检**过了** → 清「不兼容」判定；
/// - 宿主×预检**没过** → 有能过预检的 `.last-good` 就放回去（带一句日志），记 `incompatible`
///   （同一宿主版本、同一意图不再重装）；
/// - 装着 ≠ 意图 → 记 `install_missed`（指纹没变不再装）；全过 → 清它、删 `.last-good`。
/// 不管哪种都写一份 `assertions` 快照（横幅数据源）。
pub(super) async fn settle_assertions(
    record: &mut IntegrityRecord,
    root: &Path,
    failed: Vec<AssertionItem>,
    host_outcome: HostCheckOutcome,
    checked: usize,
) {
    record.assertions = Some(AssertionSnapshot {
        checked_at_ms: now_ms(),
        checked,
        failed: failed.clone(),
    });

    match host_outcome {
        HostCheckOutcome::Passed => {
            record.incompatible.clear();
        }
        HostCheckOutcome::Failed => {
            let item = failed
                .iter()
                .find(|i| i.kind == AssertionKind::HostCompat)
                .cloned()
                .expect("宿主×预检没过时 failed 里必有它");
            let dir = item.dir.clone();
            let host_ver = host_root()
                .map(|h| host_version_of(&h))
                .unwrap_or_else(|| "?".to_string());
            let mut verdict = IncompatibleVerdict {
                version: super::install::package_version_in(root, &dir).unwrap_or_default(),
                missing: item.missing.clone(),
                host_version: host_ver.clone(),
                since_ms: now_ms(),
                fell_back_to: None,
            };
            let last_good = root.join(format!("{dir}{LAST_GOOD_SUFFIX}"));
            if let (true, Some(host)) = (last_good.is_dir(), host_root()) {
                let lg_version =
                    super::install::package_version_in(root, &format!("{dir}{LAST_GOOD_SUFFIX}"));
                if probe_host_compat(&last_good, &host).await.is_ok() {
                    // 放回去：不兼容的那份不配留着占正式目录。
                    if restore_last_good(&dir) {
                        verdict.fell_back_to = lg_version.clone();
                        record_builtin_fingerprints(record, root);
                        log::warn!(
                            "[pi-integrity] {dir} {} 与当前引擎（{host_ver}）不兼容（预检缺 {}），已放回上一份能装载的 {}",
                            verdict.version,
                            item.missing.join(", "),
                            lg_version.unwrap_or_default()
                        );
                    }
                } else {
                    log::warn!(
                        "[pi-integrity] {dir} 的 .last-good 副本（{}）也过不了预检，不放回",
                        lg_version.unwrap_or_default()
                    );
                }
            }
            if verdict.fell_back_to.is_none() {
                discard_last_good(&dir);
            }
            record.incompatible.insert(dir, verdict);
        }
        HostCheckOutcome::Unable => {}
    }

    // 装着 ≠ 意图：只有这一轮**有意**按这个 spec 装过的才记 install_missed（装了仍不对）；
    // 没装过的（启动核对发现的旧账）不记——否则自愈还没装就被「装过仍不对」拦住。
    for item in failed.iter().filter(|i| i.kind == AssertionKind::Version) {
        let dir = &item.dir;
        let intent = item.intent.clone().unwrap_or_default();
        let spec = format!("npm:{dir}@{intent}");
        if record.install_attempted.get(dir).map(String::as_str) == Some(spec.as_str()) {
            record.install_missed.insert(
                dir.clone(),
                InstallMiss {
                    spec,
                    fingerprint: fingerprint_of(&root.join(dir.as_str())),
                    at_ms: now_ms(),
                },
            );
        }
    }
    record.install_attempted.clear();

    // 全过（含宿主×预检**判过**）才清副本与「装过仍不对」；宿主×预检无法核对时副本留着
    //——下次核对了再说，宁可多留一份能回退的。
    if failed.is_empty() && host_outcome == HostCheckOutcome::Passed {
        for (_, dir, _) in builtin_extensions() {
            discard_last_good(dir.as_str());
        }
        record.install_missed.clear();
    }
}

/// 横幅数据（Tauri 命令 `pi_builtin_extensions_health` 的返回体）：最近一次核对的
/// 没过断言 + 不兼容判定；全过 = 两张空表。
#[derive(Debug, Clone, serde::Serialize, PartialEq, Eq)]
pub(crate) struct BuiltinExtensionsHealth {
    /// 最近一次核对时刻（毫秒时间戳）；None = 还没核过。
    pub(crate) checked_at_ms: Option<i64>,
    pub(crate) failed: Vec<AssertionItem>,
    /// 目录名 → 判定。
    pub(crate) incompatible: Vec<(String, IncompatibleVerdict)>,
    /// 内置包目录名 → 显示名（builtin.json 的 display），横幅用。
    pub(crate) names: BTreeMap<String, String>,
}

pub(crate) fn health_snapshot() -> BuiltinExtensionsHealth {
    let record = load_record();
    BuiltinExtensionsHealth {
        checked_at_ms: record.assertions.as_ref().map(|a| a.checked_at_ms),
        failed: record.assertions.map(|a| a.failed).unwrap_or_default(),
        incompatible: record.incompatible.into_iter().collect(),
        names: builtin_extensions()
            .iter()
            .map(|(_, dir, display)| (dir.clone(), display.clone()))
            .collect(),
    }
}
