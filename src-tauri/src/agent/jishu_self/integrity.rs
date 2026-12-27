//! v0.10.2 需求3：内置扩展包的完整性核对与修一次。
//!
//! 「齐不齐」以**引擎能不能装载**为准：真起一次引擎试装载（复用
//! [`JishuSelfAgent::verify_engine_boot`]），从 stderr 认坏包（复用
//! [`super::pi_health`] 的诊断行解析；静态规则会在健康包上误报）。
//!
//! 指纹（文件数 + 总大小，只读一遍目录）挡住「每次启动都真起引擎」：装完或
//! 核对通过时记下，之后每次启动先比——**一样就过**；不一样、没记录、或有
//! 「待修」才真查。指纹只抓得住少了/多了文件；个别文件内容变了而数与大小
//! 不变抓不住——那种引擎起不来时由 pi_health 的立刻停用兜住。
//!
//! 修复（一次为限）：拿安装锁（[`super::install_gate`] 那一把，四条安装路
//! 共用）→ 取证 → 把坏包目录整个
//! 改名挪开 → **装回它自己的 package.json 写着的版本**（读不出来才用清单
//! 钉定版；不降级手动升级过的包）→ 再试装载。好了删挪走的那份、刷新指纹；
//! 没好留着，记下修时的指纹——**指纹不变不再修**。装回走 npm 直装文件、
//! 不写注册（pi install 会补注册 = 替你启用）；停用着的包修好还是停用着。
//!
//! 记录落机枢数据目录的小 JSON（`hub_home()/pi-ext-fingerprints.json`，
//! 原子写；缺失/损坏按空处理——丢了顶多下次启动真查一遍重建，不值得为它
//! 挡启动）。「待修」由 pi_health 停用坏件时记（[`mark_pending_repair`]），
//! 下次启动核对时修。
//!
//! v0.10.3 需求33：装载之外再加**两条断言**（[`check_builtin_assertions`]）——
//! (a)「装着 == 意图版本」（意图 = 手动更新记录否则清单钉版，见
//! [`super::install::intent_version_of`]）；(b)「宿主 exports × 子代理预检」——对宿主根
//! 跑一次 pi-subagents 自己的 `resolveHostPeerAliases`（起 node 跑 [`HOST_PROBE_SCRIPT`]），
//! missing 非空即不兼容（D5：0.72.0 × fork 1.1.0-13 起就是这个形状，装得齐、起得来、
//! 后台派单静默全灭）。没过的记进记录的 `assertions`（横幅数据源，[`health_snapshot`]）；
//! 不兼容的另记 `incompatible`（同一宿主版本、同一意图不再重装），换版本前挪开的
//! `.last-good` 副本（[`stash_last_good`]）能过预检就放回去。取证日志记五账快照
//! （[`evidence_message`]）。

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use super::install_gate::InstallGuard;
use super::pi_health;
use super::{builtin_extensions, parse_npm_source, pi_config_dir, JishuSelfAgent, ProbeFailure};

/// 记录文件名（落在 hub_home() 下）。
const RECORD_FILE: &str = "pi-ext-fingerprints.json";

/// `.last-good` 副本的后缀（换版本前挪开的上一份能装载的包目录）。
pub(crate) const LAST_GOOD_SUFFIX: &str = ".last-good";

/// 一个包目录的指纹：递归一遍的文件数与总字节数。
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize, Default)]
pub(crate) struct Fingerprint {
    pub(crate) files: u64,
    pub(crate) bytes: u64,
}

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

/// 核对记录（小 JSON；字段语义见模块注释）。
#[derive(Debug, Default, serde::Serialize, serde::Deserialize)]
struct IntegrityRecord {
    /// 内置包目录名 → 指纹。目录不在了条目随之移除（「没有」不归核对管，
    /// 补装走原来自愈那条路）。
    #[serde(default)]
    fingerprints: BTreeMap<String, Fingerprint>,
    /// 待修：pi_health 停用坏件时记下的包目录名，下次启动核对时修。
    #[serde(default)]
    pending_repair: Vec<String>,
    /// 修过一次没修好：包目录名 → 修的那次的指纹。指纹不变不再修——同一个
    /// 样子修第二次不会有别的结果。None = 修的时候目录已经不在。
    #[serde(default)]
    repair_failed: BTreeMap<String, Option<Fingerprint>>,
    /// v0.10.3 需求33：最近一次核对的结果（横幅数据源）。None = 还没核过。
    #[serde(default)]
    assertions: Option<AssertionSnapshot>,
    /// v0.10.3 需求33：判为「与宿主不兼容」的内置包（目录名 → 判定）。
    #[serde(default)]
    incompatible: BTreeMap<String, IncompatibleVerdict>,
    /// v0.10.3 需求33：按意图装过一次仍对不上（目录名 → 那一次）。
    #[serde(default)]
    install_missed: BTreeMap<String, InstallMiss>,
    /// v0.10.3 需求33：这一轮**有意**装了哪个 spec（目录名 → spec）——装完核对据此
    /// 决定「装着 ≠ 意图」要不要记成 install_missed（只有真装过才谈得上「装过仍不对」）。
    /// 核对收尾时消费掉。
    #[serde(default)]
    install_attempted: BTreeMap<String, String>,
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn record_path() -> PathBuf {
    crate::agent::manifest::hub_home().join(RECORD_FILE)
}

fn load_record() -> IntegrityRecord {
    std::fs::read_to_string(record_path())
        .ok()
        .and_then(|c| serde_json::from_str(&c).ok())
        .unwrap_or_default()
}

fn save_record(record: &IntegrityRecord) {
    let path = record_path();
    let body = match serde_json::to_string_pretty(record) {
        Ok(b) => b,
        Err(e) => {
            log::warn!("[pi-integrity] 序列化核对记录失败: {e}");
            return;
        }
    };
    if let Some(dir) = path.parent() {
        if let Err(e) = std::fs::create_dir_all(dir) {
            log::warn!("[pi-integrity] 建核对记录目录失败: {e}");
            return;
        }
    }
    if let Err(e) = crate::util::atomic_write(&path, body.as_bytes()) {
        log::warn!("[pi-integrity] 写核对记录失败: {e}");
    }
}

/// 待修清单（pi_health 的用例读出来核「停用的同时记了待修」）。正式代码只往里记、
/// 启动核对时整份取走，不从外面读。
#[cfg(test)]
pub(crate) fn pending_repair_dirs() -> Vec<String> {
    load_record().pending_repair
}

/// 记一笔「待修」：pi_health 立刻停用了装载失败的坏件之后调——修放到下次
/// 启动的核对里，不放在「你正等回答」的那条路上。
pub(crate) fn mark_pending_repair(dir: &str) {
    let mut record = load_record();
    if record.pending_repair.iter().any(|d| d == dir) {
        return;
    }
    record.pending_repair.push(dir.to_string());
    save_record(&record);
}

// ── 指纹 ──

/// 目录指纹：递归一遍的文件数与总字节数（目录不在 → None）。
pub(crate) fn fingerprint_of(dir: &Path) -> Option<Fingerprint> {
    fn walk(dir: &Path, fp: &mut Fingerprint) -> std::io::Result<()> {
        for entry in std::fs::read_dir(dir)? {
            let entry = entry?;
            let meta = entry.metadata()?;
            if meta.is_dir() {
                walk(&entry.path(), fp)?;
            } else {
                fp.files += 1;
                fp.bytes += meta.len();
            }
        }
        Ok(())
    }
    let mut fp = Fingerprint::default();
    walk(dir, &mut fp).ok()?;
    Some(fp)
}

/// 把 5 个内置包此刻的指纹记进记录（目录不在的移除条目）。
fn record_builtin_fingerprints(record: &mut IntegrityRecord, root: &Path) {
    for (_, dir, _) in builtin_extensions() {
        match fingerprint_of(&root.join(dir.as_str())) {
            Some(fp) => {
                record.fingerprints.insert(dir.clone(), fp);
            }
            None => {
                record.fingerprints.remove(dir.as_str());
            }
        }
    }
}

// ── 取证那一条 ──

/// 取证日志的正文（纯函数，字段由测试钉住）。v0.10.3 需求33 起记**五账快照**：
/// A 清单（钉版 + 允许上界 + 手动更新记录）/ B 池 package.json 的条目 /
/// C package-lock.json 的条目（只取 version / resolved / integrity 三个键）/ D 目录
/// package.json 的版本与包目录指纹 / E 注册表（pi settings.json 的注册串）——下次
/// 再出事一眼能定位是哪本账错。另记试装载的报错原文。**不留口令**：lock 条目只取
/// version / resolved / integrity 三个键，其余（`_authToken` 之类）根本不读；
/// `.npmrc` 不碰。
pub(crate) fn evidence_message(
    dir: &str,
    version: Option<&str>,
    failure_text: &str,
    fp: Option<Fingerprint>,
    npm_dir: &Path,
) -> String {
    // A 清单：钉版、允许上界、手动更新记录。
    let pinned = super::JishuSelfAgent::pinned_source_for_package(dir)
        .map(|s| parse_npm_source(&s).1)
        .filter(|v| !v.is_empty());
    let max = super::builtin_max_version_of(dir);
    let manual = crate::agent::extensions_db::manual_version_of(&format!("npm:{dir}"));
    let ledger_a = match &pinned {
        Some(pin) => format!(
            "A 清单：npm:{dir}@{pin}（允许范围 [{pin}, {})），手动更新记录：{}",
            max.as_deref().unwrap_or("无上界"),
            manual.as_deref().unwrap_or("无")
        ),
        None => format!(
            "A 清单：非内置包，手动更新记录：{}",
            manual.as_deref().unwrap_or("无")
        ),
    };
    // D 目录 package.json 的版本 + 指纹。
    let fp_text = match fp {
        Some(fp) => format!(
            "D 目录 package.json 版本 {}，包目录文件数 {}，总大小 {} 字节",
            version.unwrap_or("（读不出）"),
            fp.files,
            fp.bytes
        ),
        None => "D 目录 package.json：包目录不在，读不出指纹".to_string(),
    };
    // B 池 package.json 里这个包的条目（dependencies 的值，如 "^1.2.3"）。
    let dep_entry = std::fs::read_to_string(npm_dir.join("package.json"))
        .ok()
        .and_then(|c| serde_json::from_str::<serde_json::Value>(&c).ok())
        .and_then(|pj| {
            pj.get("dependencies")
                .and_then(|d| d.get(dir))
                .map(|v| v.to_string())
        })
        .unwrap_or_else(|| "（无）".to_string());
    // package-lock.json 里这个包的条目：lock v3 的 packages 键优先，legacy 的
    // dependencies 键兜底；只取 version / resolved / integrity 三个键。
    let lock_entry = std::fs::read_to_string(npm_dir.join("package-lock.json"))
        .ok()
        .and_then(|c| serde_json::from_str::<serde_json::Value>(&c).ok())
        .and_then(|lock| {
            let entry = lock
                .get("packages")
                .and_then(|p| p.get(format!("node_modules/{dir}")))
                .or_else(|| lock.get("dependencies").and_then(|d| d.get(dir)));
            entry.map(|e| {
                ["version", "resolved", "integrity"]
                    .iter()
                    .filter_map(|k| {
                        e.get(k)
                            .and_then(|v| v.as_str())
                            .map(|v| format!("{k}={v}"))
                    })
                    .collect::<Vec<_>>()
                    .join(", ")
            })
        })
        .unwrap_or_else(|| "（无）".to_string());
    // E 注册表：pi settings.json 里这个包的注册串。
    let registered =
        super::pi_registry::registered_source_of(dir).unwrap_or_else(|| "（无）".to_string());
    [
        ledger_a,
        format!("试装载报错原文：{failure_text}"),
        format!("B 池 package.json 条目：{dep_entry}"),
        format!("C package-lock.json 条目：{lock_entry}"),
        fp_text,
        format!("E 注册表（settings.json）：{registered}"),
    ]
    .join("\n")
}

// ── 从试装载的报错认坏包 ──

/// stderr 里认坏包：复用 [`pi_health::failed_extension_paths`] 的诊断行解析 +
/// npm 目录抽取；**工具名冲突行不算**（`conflicts with`——冲突不是坏包，
/// 重装修不好，走冲突确认流）。认错会重装错的包，两种形状都验过（见测试）。
pub(crate) fn broken_dirs(stderr: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for path in pi_health::failed_extension_paths(stderr) {
        // 该行是冲突诊断（装得起来、只是撞名）→ 不是坏包。
        let is_conflict = stderr
            .lines()
            .any(|l| l.contains(&path) && l.contains("conflicts with"));
        if is_conflict {
            continue;
        }
        if let Some(dir) = pi_health::npm_package_dir_of(&path) {
            if !out.iter().any(|d| d == &dir) {
                out.push(dir);
            }
        }
    }
    out
}

// ── 探针与装回（测试可换替身）──

#[cfg(test)]
type ProbeFuture =
    std::pin::Pin<Box<dyn std::future::Future<Output = Result<(), ProbeFailure>> + Send>>;
#[cfg(test)]
static PROBE_HOOK: std::sync::Mutex<Option<std::sync::Arc<dyn Fn() -> ProbeFuture + Send + Sync>>> =
    std::sync::Mutex::new(None);
#[cfg(test)]
type ReinstallFuture =
    std::pin::Pin<Box<dyn std::future::Future<Output = Result<(), String>> + Send>>;
#[cfg(test)]
static REINSTALL_HOOK: std::sync::Mutex<
    Option<std::sync::Arc<dyn Fn(String) -> ReinstallFuture + Send + Sync>>,
> = std::sync::Mutex::new(None);

/// 试装载探针（核对用的那一次真起引擎）。
async fn probe() -> Result<(), ProbeFailure> {
    #[cfg(test)]
    {
        let hook = PROBE_HOOK.lock().unwrap_or_else(|e| e.into_inner()).clone();
        if let Some(hook) = hook {
            return hook().await;
        }
    }
    JishuSelfAgent::verify_engine_boot().await
}

/// 修一轮里的「装回」：npm 直装文件进池（不写注册，不替你启用）。
async fn reinstall_files(spec: &str) -> Result<(), String> {
    #[cfg(test)]
    {
        let hook = REINSTALL_HOOK
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        if let Some(hook) = hook {
            return hook(spec.to_string()).await;
        }
    }
    super::npm_install_to_pool(spec).await
}

// ── 修一轮 ──

/// 一轮修复的产物：坏包目录名 + 挪到哪去了（复核后决定删还是留）。
struct RepairAttempt {
    dir: String,
    moved_to: PathBuf,
}

/// 修一步（持锁方调用）：取证日志 → 判「还修不修」→ 挪走 → 装回它自己的版本。
/// 返回 None = 没动手（没目录 / 这个指纹修过了 / 定不出版本 / 挪不动），只记日志。
async fn repair_step(
    dir: &str,
    record: &mut IntegrityRecord,
    failure_text: &str,
) -> Option<RepairAttempt> {
    let root = npm_root()?;
    let pkg_path = root.join(dir);
    if !pkg_path.is_dir() {
        log::info!("[pi-integrity] {dir} 目录已不在——「没有」不在修复路径里，新装走原来自愈");
        record.pending_repair.retain(|d| d != dir);
        return None;
    }
    let fp_before = fingerprint_of(&pkg_path);
    // 修一次不好就停：这个样子修过了，指纹变了才再修。
    if record.repair_failed.get(dir).copied().flatten() == fp_before {
        log::info!("[pi-integrity] {dir} 这个状态修过一次没修好，指纹没变不再修");
        record.pending_repair.retain(|d| d != dir);
        return None;
    }
    let version = previous_version_of(dir);
    // 取证：重装会把现场冲掉，先记那一条（时间在日志行上）。
    let npm_dir = root
        .parent()
        .map(Path::to_path_buf)
        .unwrap_or_else(|| root.to_path_buf());
    log::warn!(
        "[pi-integrity] 装载失败取证（重装之前）：\n{}",
        evidence_message(dir, version.as_deref(), failure_text, fp_before, &npm_dir)
    );
    let Some(version) = version else {
        log::warn!(
            "[pi-integrity] {dir} 定不出要装回的版本（自己的 package.json、清单、注册串都读不出），不修"
        );
        record.pending_repair.retain(|d| d != dir);
        return None;
    };
    // 挪走（改名，不是删——修不好要留着现场）。
    let ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let moved_to = root.join(format!("{dir}.broken-{ts}"));
    if moved_to.exists() {
        // 挪走前的旧现场清掉：hub 自己的运行时包，永久删（显式 opt-in，根 = 包根，运行时级阈值）
        let _ = crate::safe_delete::remove_under_permanently(
            &moved_to,
            std::slice::from_ref(&root.to_path_buf()),
            crate::agent_runtime_init::RUNTIME_LIMITS,
            crate::safe_delete::DeleteOrigin::system("pi 完整性修复现场清理"),
        );
    }
    if let Err(e) = std::fs::rename(&pkg_path, &moved_to) {
        log::warn!("[pi-integrity] 挪走坏包 {dir} 失败（有进程占着？）: {e}");
        return None;
    }
    // 装回它自己的版本。npm 直装不写注册：pi install 会补注册（= 替你启用），
    // 停用着的包修好必须还是停用着。
    let spec = format!("{dir}@{version}");
    if let Err(e) = reinstall_files(&spec).await {
        log::warn!("[pi-integrity] 装回 {spec} 失败: {e}");
        record.repair_failed.insert(dir.to_string(), fp_before);
        record.pending_repair.retain(|d| d != dir);
        return None; // 挪走的那份留着（现场），下次启动按新指纹再判。
    }
    log::info!("[pi-integrity] 已装回 {spec}，待复核");
    Some(RepairAttempt {
        dir: dir.to_string(),
        moved_to,
    })
}

/// 复核通过：删挪走的那份、清「修没好」记号、刷新指纹。
fn settle_repaired(record: &mut IntegrityRecord, root: &Path, attempts: &[RepairAttempt]) {
    for attempt in attempts {
        let _ = crate::safe_delete::remove_under_permanently(
            &attempt.moved_to,
            std::slice::from_ref(&root.to_path_buf()),
            crate::agent_runtime_init::RUNTIME_LIMITS,
            crate::safe_delete::DeleteOrigin::system("pi 完整性修复现场清理"),
        );
        record.repair_failed.remove(attempt.dir.as_str());
        record.pending_repair.retain(|d| d != &attempt.dir);
        log::info!("[pi-integrity] {} 修好（重装后试装载通过）", attempt.dir);
    }
    record_builtin_fingerprints(record, root);
}

/// 复核没过：挪走的那份留着（现场）、记「这个指纹修过一次没修好」。
fn settle_unrepaired(record: &mut IntegrityRecord, root: &Path, attempts: &[RepairAttempt]) {
    for attempt in attempts {
        let fp = fingerprint_of(&root.join(attempt.dir.as_str()));
        record.repair_failed.insert(attempt.dir.clone(), fp);
        record.pending_repair.retain(|d| d != &attempt.dir);
        log::warn!(
            "[pi-integrity] {} 重装后仍装载失败——现场留在 {}，指纹不变不再自动修",
            attempt.dir,
            attempt.moved_to.display()
        );
    }
}

/// 判「修一次」装回哪个版本（v0.10.3 需求33 改顺序）：**手动更新记录 → 目录
/// 自己的 package.json（坏之前的实装版本）→ 内置清单钉定版 → 注册串**。手动记录
/// 优先于目录：目录账可能已经被 npm 结算拖错（D5 的 12-22 就是这样——目录还是
/// ≥0.90.0 的残片、池账本已是 0.72.0，修复按目录读不出才落到清单，装回了 0.72.0）；
/// 用户经 hub 换到哪一版是唯一记录在 hub 自己手里的意图。手动记录只在有效
/// （不低于钉版、不超允许上界）时才算，失效的当没有。
fn previous_version_of(dir: &str) -> Option<String> {
    let pin = super::JishuSelfAgent::pinned_source_for_package(dir)
        .map(|s| parse_npm_source(&s).1)
        .unwrap_or_default();
    let max = super::builtin_max_version_of(dir);
    if let Some(manual) = crate::agent::extensions_db::manual_version_of(&format!("npm:{dir}")) {
        if super::install::version_in_range(&manual, &pin, max.as_deref()) {
            return Some(manual);
        }
        log::warn!("[pi-integrity] {dir} 的手动更新记录 {manual} 已失效（钉版 {pin}），不按它装回");
    }
    if let Some(v) = super::install::installed_package_version(dir) {
        return Some(v);
    }
    if !pin.is_empty() {
        return Some(pin);
    }
    super::pi_registry::registered_source_of(dir)
        .map(|s| parse_npm_source(&s).1)
        .filter(|v| !v.is_empty())
}

/// npm 共享池的 node_modules 根。
fn npm_root() -> Option<PathBuf> {
    pi_config_dir().map(|base| Path::new(&base).join("npm").join("node_modules"))
}

/// 宿主根（pi coding-agent 的包目录）——预检 `resolveHostPeerAliases` 的入参；
/// 宿主的 node_modules 从它向上找（`~/.jishu-agent/node_modules`）。
fn host_root() -> Option<PathBuf> {
    super::paths::agent_root()
        .ok()
        .map(|root| root.join("packages").join("coding-agent"))
}

/// 宿主（pi coding-agent）的版本号；读不出 → "?"。
fn host_version_of(host_root: &Path) -> String {
    std::fs::read_to_string(host_root.join("package.json"))
        .ok()
        .and_then(|c| serde_json::from_str::<serde_json::Value>(&c).ok())
        .and_then(|p| {
            p.get("version")
                .and_then(|v| v.as_str())
                .map(str::to_string)
        })
        .unwrap_or_else(|| "?".to_string())
}

// ── v0.10.3 需求33：.last-good 副本 ──

/// hub 自己的运行时包的删除（显式 opt-in，根 = 包根，运行时级阈值）——与修复现场
/// 清理同一口径（[`crate::safe_delete::remove_under_permanently`]）。
fn discard_runtime_dir(path: &Path, root: &Path, why: &str) {
    let _ = crate::safe_delete::remove_under_permanently(
        path,
        std::slice::from_ref(&root.to_path_buf()),
        crate::agent_runtime_init::RUNTIME_LIMITS,
        crate::safe_delete::DeleteOrigin::system(why),
    );
}

/// 换版本之前，把此刻**能装载**的那份挪成 `<dir>.last-good`（复用 `.broken-<ts>`
/// 的改名思路）。「能装载」= 目录在且指纹与记录一致（上次核对通过）；指纹不一致的
/// 不配当副本。旧的 `.last-good` 先清掉。返回挪到哪了；没目录 / 指纹不一致 / 挪不动
/// → None（不动，照常装）。
pub(crate) fn stash_last_good(dir: &str) -> Option<PathBuf> {
    let root = npm_root()?;
    let pkg = root.join(dir);
    if !pkg.is_dir() {
        return None;
    }
    let fp = fingerprint_of(&pkg);
    let recorded = load_record().fingerprints.get(dir).copied();
    if fp.is_none() || recorded != fp {
        log::info!(
            "[pi-integrity] {dir} 此刻的指纹与记录不一致（实际 {fp:?}，记录 {recorded:?}）——不配当 .last-good，直接换"
        );
        return None;
    }
    let last_good = root.join(format!("{dir}{LAST_GOOD_SUFFIX}"));
    if last_good.exists() {
        discard_runtime_dir(&last_good, &root, "pi 旧 .last-good 副本清理");
    }
    match std::fs::rename(&pkg, &last_good) {
        Ok(()) => {
            log::info!(
                "[pi-integrity] {dir} 换版本前把能装载的那份挪成 .last-good（{}）",
                last_good.display()
            );
            Some(last_good)
        }
        Err(e) => {
            log::warn!("[pi-integrity] {dir} 挪成 .last-good 失败（有进程占着？）: {e}——照常换");
            None
        }
    }
}

/// 装不上 / 新的不兼容：把 `.last-good` 放回去当正式目录（半装的目录先清掉）。
/// 没有副本 / 挪不动 → false（什么都没动）。
pub(crate) fn restore_last_good(dir: &str) -> bool {
    let Some(root) = npm_root() else {
        return false;
    };
    let last_good = root.join(format!("{dir}{LAST_GOOD_SUFFIX}"));
    if !last_good.is_dir() {
        return false;
    }
    let pkg = root.join(dir);
    if pkg.exists() {
        discard_runtime_dir(&pkg, &root, "pi 半装目录清理（放回 .last-good 之前）");
    }
    match std::fs::rename(&last_good, &pkg) {
        Ok(()) => {
            log::info!("[pi-integrity] {dir} 已放回上一份能装载的副本（.last-good → 正式目录）");
            true
        }
        Err(e) => {
            log::warn!("[pi-integrity] {dir} 放回 .last-good 失败: {e}");
            false
        }
    }
}

/// 核对全过：新的那份就是好的，`.last-good` 不留（省盘）。没有就什么都不做。
pub(crate) fn discard_last_good(dir: &str) {
    let Some(root) = npm_root() else {
        return;
    };
    let last_good = root.join(format!("{dir}{LAST_GOOD_SUFFIX}"));
    if last_good.exists() {
        discard_runtime_dir(&last_good, &root, "pi 核对通过后的 .last-good 清理");
    }
}

/// 记一笔「这一轮有意装了 `dir` 的 `spec`」（自愈 / 市场更新装成功后、装完核对之前调）。
pub(crate) fn note_install_attempted(dir: &str, spec: &str) {
    let mut record = load_record();
    record
        .install_attempted
        .insert(dir.to_string(), spec.to_string());
    save_record(&record);
}

/// 自愈判「不动」的两个理由（v0.10.3 需求33；[`super::install::builtin_package_plan`]
/// 消费）：这个意图版本已判与当前宿主不兼容（同一宿主版本不再装），或按这个 spec
/// 装过一次仍对不上且指纹没变（不再装）。都没有 → None。
pub(crate) fn skip_reason(dir: &str, intent: &str) -> Option<String> {
    let record = load_record();
    if let Some(v) = record.incompatible.get(dir) {
        if v.version == intent {
            let fell_back = v
                .fell_back_to
                .as_deref()
                .map(|v| format!("，已放回能用的 {v}"))
                .unwrap_or_default();
            return Some(format!(
                "已判定 {intent} 与当前引擎（{}）不兼容（预检缺 {}）{fell_back}——同一引擎不再重装，引擎升级后自动重试，或到插件市场手动处理",
                v.host_version,
                v.missing.join(", ")
            ));
        }
    }
    if let Some(miss) = record.install_missed.get(dir) {
        let spec = format!("npm:{dir}@{intent}");
        if miss.spec == spec {
            let fp = npm_root().and_then(|root| fingerprint_of(&root.join(dir)));
            if fp == miss.fingerprint {
                return Some(format!(
                    "按 {spec} 装过一次仍对不上（指纹没变）——不再装，到插件市场手动处理"
                ));
            }
        }
    }
    None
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
static HOST_PROBE_HOOK: std::sync::Mutex<Option<HostProbeFn>> = std::sync::Mutex::new(None);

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

// ── 核对主体 ──

/// 核对 + 修一轮（持锁方调用）。返回最终一次试装载的结果：
/// Ok = 健康（指纹已刷新）；Err = 仍有装载失败（该修的修过了一轮）。
async fn verify_and_repair(record: &mut IntegrityRecord, root: &Path) -> Result<(), ProbeFailure> {
    match probe().await {
        Ok(()) => {
            record_builtin_fingerprints(record, root);
            Ok(())
        }
        Err(failure) => {
            let dirs = broken_dirs(&failure.stderr_tail);
            if dirs.is_empty() {
                log::warn!(
                    "[pi-integrity] 试装载失败但报错里认不出坏包（指纹不一致，下次启动再查）: {}",
                    failure.reason
                );
                return Err(failure);
            }
            let mut attempts = Vec::new();
            for dir in &dirs {
                if let Some(a) = repair_step(dir, record, &failure.reason).await {
                    attempts.push(a);
                }
            }
            if attempts.is_empty() {
                // 一轮里什么都没装回去（断网 / 挪不动 / 修过了）：状态没变好，
                // 复核无意义，按仍失败返回（下次启动按新指纹再判）。
                return Err(failure);
            }
            match probe().await {
                Ok(()) => {
                    settle_repaired(record, root, &attempts);
                    Ok(())
                }
                Err(second) => {
                    settle_unrepaired(record, root, &attempts);
                    Err(second)
                }
            }
        }
    }
}

/// 装完核对（四条安装路共用）：真起一次引擎试装载；
/// 报装载失败 → 认包、取证、修一次。修好 → Ok 并刷新指纹；修不好 → Err，
/// 调用方按那条路原来的失败处理走。v0.10.3 需求33：装载之后再加两条断言
/// （装着 == 意图版本、宿主 × 预检）——没过的记进记录（横幅）、能回退的回退
/// （`.last-good`），返回 Err 带一句汇总（调用方只拿去记日志）。
pub(crate) async fn verify_after_install() -> Result<(), String> {
    let _guard = InstallGuard::acquire("装完核对").await?;
    verify_after_install_locked(&_guard).await
}

/// [`verify_after_install`] 的持锁形态（自愈整轮在锁内直接调）。
pub(crate) async fn verify_after_install_locked(_guard: &InstallGuard) -> Result<(), String> {
    let Some(root) = npm_root() else {
        return Err("无法定位 pi 运行数据目录".to_string());
    };
    let mut record = load_record();
    let boot = verify_and_repair(&mut record, &root).await;
    // v0.10.3 需求33：两条断言 + 收尾（回退 / 记录 / 清副本）。
    let (failed, host_outcome, checked) = check_builtin_assertions(&root).await;
    settle_assertions(&mut record, &root, failed, host_outcome, checked).await;
    save_record(&record);
    match (boot, assertion_summary(&record)) {
        (Err(f), _) => Err(f.reason),
        (Ok(()), Some(summary)) => Err(summary),
        (Ok(()), None) => Ok(()),
    }
}

// ── v0.10.3 需求33：两条断言 ──

/// 宿主×预检那条断言的结论（[`settle_assertions`] 据此决定清不清「不兼容」判定）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum HostCheckOutcome {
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
async fn check_builtin_assertions(root: &Path) -> (Vec<AssertionItem>, HostCheckOutcome, usize) {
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
async fn settle_assertions(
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

/// 当前快照里没过的断言汇总（给调用方一行日志）；全过 / 没快照 → None。
fn assertion_summary(record: &IntegrityRecord) -> Option<String> {
    let snapshot = record.assertions.as_ref()?;
    if snapshot.failed.is_empty() {
        return None;
    }
    Some(format!(
        "内置扩展断言 {} 条没过：{}",
        snapshot.failed.len(),
        snapshot
            .failed
            .iter()
            .map(|i| format!("{}（{}）", i.dir, i.detail))
            .collect::<Vec<_>>()
            .join("；")
    ))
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

/// 自检（试装载）失败后的修一次（手动安装 / 冲突确认两条命令用）：
/// 报的是哪个包装载失败就修哪个，修好并复核通过 → true，这条安装路算成功。
pub(crate) async fn repair_on_probe_failure(failure: &ProbeFailure) -> bool {
    let dirs = broken_dirs(&failure.stderr_tail);
    if dirs.is_empty() {
        return false;
    }
    let Ok(_guard) = InstallGuard::acquire("装载失败修复").await else {
        return false;
    };
    let Some(root) = npm_root() else {
        return false;
    };
    let mut record = load_record();
    let mut attempts = Vec::new();
    for dir in &dirs {
        if let Some(a) = repair_step(dir, &mut record, &failure.reason).await {
            attempts.push(a);
        }
    }
    let ok = probe().await.is_ok();
    if ok {
        settle_repaired(&mut record, &root, &attempts);
    } else {
        settle_unrepaired(&mut record, &root, &attempts);
    }
    save_record(&record);
    ok
}

/// 启动核对（后台跑，不挡启动、不挡会话）：先比 5 个内置包的指纹——全一致
/// 且无「待修」就过（不起引擎、不装）；否则拿锁真查、该修的修一次。
/// 运行时「已是这一版」的那条路也走这里（公司电脑的坏包就是这么漏掉的）。
/// v0.10.3 需求33：还没核过断言的（老记录）也算「不一致」，真查一遍把基线建起来；
/// 真查时顺带跑两条断言（横幅数据源）。
pub(crate) async fn startup_check() {
    let Some(root) = npm_root() else {
        return;
    };
    let mut record = load_record();
    let mut mismatch = record.assertions.is_none();
    for (_, dir, _) in builtin_extensions() {
        let fp = fingerprint_of(&root.join(dir.as_str()));
        if record.fingerprints.get(dir.as_str()).copied() != fp {
            log::info!(
                "[pi-integrity] 内置包 {dir} 指纹与记录不一致（实际 {fp:?}）——真起一次引擎核对"
            );
            mismatch = true;
        }
    }
    let pending: Vec<String> = record.pending_repair.clone();
    if !mismatch && pending.is_empty() {
        return; // 一样就过：不起引擎、不装。
    }
    let _guard = match InstallGuard::acquire("内置包启动核对").await {
        Ok(guard) => guard,
        Err(e) => {
            log::warn!("[pi-integrity] 启动核对拿不到安装锁，本次跳过: {e}");
            return;
        }
    };
    // 先修「待修」的：它们被停用了，引擎装载不到、报错里认不出（修好也不替
    // 你启用）。装回成功即算修好——停用着的包复核无从谈起。
    let mut attempts = Vec::new();
    for dir in &pending {
        record.pending_repair.retain(|d| d != dir);
        if let Some(a) = repair_step(dir, &mut record, "上次运行时装载失败（已停用，待修）").await
        {
            attempts.push(a);
        }
    }
    if !attempts.is_empty() {
        settle_repaired(&mut record, &root, &attempts);
    }
    if mismatch {
        if let Err(failure) = verify_and_repair(&mut record, &root).await {
            log::warn!(
                "[pi-integrity] 启动核对未通过（该修的已修一轮）: {}",
                failure.reason
            );
        }
        // v0.10.3 需求33：真查过了就把两条断言也跑一遍（横幅数据源；能回退的回退）。
        let (failed, host_outcome, checked) = check_builtin_assertions(&root).await;
        settle_assertions(&mut record, &root, failed, host_outcome, checked).await;
    }
    save_record(&record);
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 这些用例共用进程级锁串行：探针/装回替身是全局的，JISHU_HUB_HOME 是
    /// 进程级环境变量；并行的 preconnect / 闸门用例也在碰同一批全局态。
    struct Isolation {
        _env_lock: std::sync::MutexGuard<'static, ()>,
        _home: crate::agent::jishu_self::paths::TestHome,
        _hooks: HookGuard,
        _hub_home: tempfile::TempDir,
    }

    impl Isolation {
        fn new() -> Self {
            let _env_lock = crate::agent::manifest::env_test_lock()
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            let _home = crate::agent::jishu_self::paths::use_temp_home_for_test();
            let _hooks = HookGuard::reset();
            let _hub_home = tempfile::tempdir().unwrap();
            std::env::set_var("JISHU_HUB_HOME", _hub_home.path());
            Isolation {
                _env_lock,
                _home,
                _hooks,
                _hub_home,
            }
        }

        /// 布出来的 npm 池根（跟着临时 home 走）。
        fn npm_root(&self) -> PathBuf {
            self._home
                .path()
                .join(".jishu-agent")
                .join("agent")
                .join("npm")
                .join("node_modules")
        }
    }

    /// 替身的装/卸：进入用例时清空，离开时还原（生产代码不受影响）。
    struct HookGuard;

    impl HookGuard {
        fn reset() -> Self {
            *PROBE_HOOK.lock().unwrap_or_else(|e| e.into_inner()) = None;
            *REINSTALL_HOOK.lock().unwrap_or_else(|e| e.into_inner()) = None;
            *HOST_PROBE_HOOK.lock().unwrap_or_else(|e| e.into_inner()) = None;
            HookGuard
        }
    }

    /// 宿主×预检探针替身（v0.10.3 需求33）：按包目录路径判——`.last-good` 副本用
    /// `last_good` 的结论，正式目录用 `installed` 的结论。
    struct HostProbeScript;

    impl HostProbeScript {
        fn install(installed: HostCompat, last_good: HostCompat) {
            *HOST_PROBE_HOOK.lock().unwrap_or_else(|e| e.into_inner()) =
                Some(std::sync::Arc::new(move |pkg: &Path, host: &Path| {
                    assert!(
                        host.ends_with("packages/coding-agent"),
                        "宿主根 {}",
                        host.display()
                    );
                    if pkg.to_string_lossy().contains(LAST_GOOD_SUFFIX) {
                        last_good.clone()
                    } else {
                        installed.clone()
                    }
                }));
        }
        fn pass() -> HostCompat {
            HostCompat {
                resolved: 13,
                missing: Vec::new(),
                error: None,
            }
        }
        fn missing_node() -> HostCompat {
            HostCompat {
                resolved: 12,
                missing: vec!["@earendil-works/pi-agent-core/node".to_string()],
                error: None,
            }
        }
    }

    /// 把五个内置包都按清单钉版布好（两条断言里「装着 == 意图」全过的形状）。
    fn lay_all_pinned(root: &Path) {
        for (source, dir, _) in builtin_extensions() {
            lay_package(root, dir, &parse_npm_source(source).1);
        }
    }

    impl Drop for Isolation {
        fn drop(&mut self) {
            // 清理必须发生在放锁**之前**：字段的自动 drop 按声明序先放
            // _env_lock，下一条用例会立刻拿到锁、装上自己的替身和环境——
            // 这里的字段清理（HookGuard 清替身）就会把人家的踩掉（并行跑时
            // 偶发互踩、真跑起 npm 的根因）。所以全部清理收进这里，字段里
            // 只留数据。
            *PROBE_HOOK.lock().unwrap_or_else(|e| e.into_inner()) = None;
            *REINSTALL_HOOK.lock().unwrap_or_else(|e| e.into_inner()) = None;
            *HOST_PROBE_HOOK.lock().unwrap_or_else(|e| e.into_inner()) = None;
            std::env::remove_var("JISHU_HUB_HOME");
        }
    }

    /// 探针剧本 + 装回替身（装回真落盘：按 spec 重建包目录，模拟 npm 装回）。
    struct Scripts {
        probe_calls: std::sync::Arc<std::sync::atomic::AtomicUsize>,
        reinstall_specs: std::sync::Arc<std::sync::Mutex<Vec<String>>>,
    }

    impl Scripts {
        /// 探针剧本：前 N 次按 `probe_failures` 的 stderr 失败，之后成功；
        /// `reinstall_fails` = 装回替身失败（断网的形状）。
        fn install(root: &Path, probe_failures: Vec<String>, reinstall_fails: bool) -> Self {
            let probe_calls = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
            let reinstall_specs = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
            let failures = std::sync::Arc::new(probe_failures);
            let calls = probe_calls.clone();
            *PROBE_HOOK.lock().unwrap_or_else(|e| e.into_inner()) =
                Some(std::sync::Arc::new(move || {
                    let idx = calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    let verdict = failures.get(idx).cloned();
                    Box::pin(async move {
                        match verdict {
                            Some(stderr) => Err(ProbeFailure::with_stderr(
                                "引擎启动即退出（扩展装载失败）",
                                stderr,
                            )),
                            None => Ok(()),
                        }
                    })
                }));
            let specs = reinstall_specs.clone();
            let root = root.to_path_buf();
            *REINSTALL_HOOK.lock().unwrap_or_else(|e| e.into_inner()) =
                Some(std::sync::Arc::new(move |spec| {
                    specs
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .push(spec.clone());
                    let root = root.clone();
                    Box::pin(async move {
                        if reinstall_fails {
                            return Err(format!("断网：{spec} 装不上"));
                        }
                        // 模拟 npm 装回：按 spec（pkg@ver）重建一个完整的包目录。
                        let (dir, ver) = spec.rsplit_once('@').unwrap_or((spec.as_str(), ""));
                        let pkg = root.join(dir);
                        std::fs::create_dir_all(pkg.join("src")).unwrap();
                        std::fs::write(
                            pkg.join("package.json"),
                            format!(r#"{{"name":"{dir}","version":"{ver}"}}"#),
                        )
                        .unwrap();
                        for i in 0..3 {
                            std::fs::write(pkg.join("src").join(format!("f{i}.js")), "x").unwrap();
                        }
                        Ok(())
                    })
                }));
            Scripts {
                probe_calls,
                reinstall_specs,
            }
        }

        fn probe_count(&self) -> usize {
            self.probe_calls.load(std::sync::atomic::Ordering::SeqCst)
        }

        fn specs(&self) -> Vec<String> {
            self.reinstall_specs
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .clone()
        }
    }

    /// 布一个内置包目录（package.json 版本 + 三个内容文件）。
    fn lay_package(root: &Path, dir: &str, version: &str) {
        let pkg = root.join(dir);
        std::fs::create_dir_all(pkg.join("src")).unwrap();
        std::fs::write(
            pkg.join("package.json"),
            format!(r#"{{"name":"{dir}","version":"{version}"}}"#),
        )
        .unwrap();
        for i in 0..3 {
            std::fs::write(pkg.join("src").join(format!("f{i}.js")), "x").unwrap();
        }
    }

    /// 把 5 个内置包此刻的指纹直接记进记录，并种一份全过的断言快照（「上次核对通过」
    /// 的形状——v0.10.3 需求33 起没快照也算「不一致」，老用例的「指纹一致不起引擎」
    /// 以此为前提）。
    fn record_now(root: &Path) {
        let mut record = load_record();
        record_builtin_fingerprints(&mut record, root);
        record.assertions = Some(AssertionSnapshot {
            checked_at_ms: now_ms(),
            checked: builtin_extensions().len(),
            failed: Vec::new(),
        });
        save_record(&record);
    }

    const SUBAGENTS_ERR: &str = "Error: Failed to load extension \"C:\\u\\.jishu-agent\\agent\\npm\\node_modules\\pi-subagents\\index.js\": Failed to load extension: Cannot find module '../../shared/atomic-json.js'";

    /// 核对-2（指纹一样不查）：指纹都在且一致——一次引擎都不起、一个包都不装。
    #[tokio::test]
    async fn matching_fingerprints_skip_the_probe() {
        let iso = Isolation::new();
        let root = iso.npm_root();
        lay_package(&root, "pi-subagents", "0.72.0");
        lay_package(&root, "pi-lens", "4.3.0");
        record_now(&root);

        let scripts = Scripts::install(&root, vec![], false);
        startup_check().await;
        assert_eq!(scripts.probe_count(), 0, "指纹一致：不起引擎");
        assert!(scripts.specs().is_empty(), "也不装任何包");
    }

    /// 核对-1（指纹不一致才查）：删一个文件 → 真查；报 pi-subagents 装载失败
    /// → 装回它自己的版本 → 复核通过 → 指纹刷新、现场删掉、下次启动不再查。
    #[tokio::test]
    async fn broken_builtin_is_detected_and_repaired() {
        let iso = Isolation::new();
        let root = iso.npm_root();
        lay_package(&root, "pi-subagents", "0.72.0");
        record_now(&root);
        // 弄坏：删一个文件（公司电脑那次的形状）。
        std::fs::remove_file(root.join("pi-subagents").join("src").join("f0.js")).unwrap();

        let scripts = Scripts::install(&root, vec![SUBAGENTS_ERR.to_string()], false);
        startup_check().await;
        assert_eq!(scripts.probe_count(), 2, "查一次 + 修完复核一次");
        assert_eq!(
            scripts.specs(),
            vec!["pi-subagents@0.72.0".to_string()],
            "装回它自己的版本"
        );
        assert!(
            root.join("pi-subagents").join("src").join("f0.js").exists(),
            "包目录重装完整"
        );
        let leftovers: Vec<_> = std::fs::read_dir(&root)
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().contains("broken-"))
            .collect();
        assert!(leftovers.is_empty(), "复核通过后现场应删除: {leftovers:?}");

        let scripts = Scripts::install(&root, vec![], false);
        startup_check().await;
        assert_eq!(scripts.probe_count(), 0, "修好后指纹一致，不再起引擎");
    }

    /// 核对-4（重装原版本）：坏包自己的 package.json 是 0.90.0、清单钉 0.72.0
    /// ——重装的是 0.90.0，不按清单降级。
    #[tokio::test]
    async fn repair_reinstalls_the_packages_own_version() {
        let iso = Isolation::new();
        let root = iso.npm_root();
        lay_package(&root, "pi-subagents", "0.90.0");
        record_now(&root);
        std::fs::remove_file(root.join("pi-subagents").join("src").join("f0.js")).unwrap();

        let scripts = Scripts::install(&root, vec![SUBAGENTS_ERR.to_string()], false);
        startup_check().await;
        assert_eq!(
            scripts.specs(),
            vec!["pi-subagents@0.90.0".to_string()],
            "装回它坏之前装着的版本，不是清单上的 0.72.0"
        );
    }

    /// 核对-5（只修一次）：装回失败（断网的形状）——只记指纹与告警、不挡启动；
    /// 指纹没变再启动不重复修。
    #[tokio::test]
    async fn failed_repair_is_not_repeated_while_fingerprint_stays() {
        let iso = Isolation::new();
        let root = iso.npm_root();
        lay_package(&root, "pi-subagents", "0.72.0");
        record_now(&root);
        std::fs::remove_file(root.join("pi-subagents").join("src").join("f0.js")).unwrap();

        let scripts = Scripts::install(&root, vec![SUBAGENTS_ERR.to_string()], true);
        startup_check().await;
        assert_eq!(scripts.probe_count(), 1, "装回没做成，不必复核");
        assert_eq!(scripts.specs().len(), 1, "修过一次");

        let scripts = Scripts::install(&root, vec![], false);
        startup_check().await;
        assert!(
            scripts.specs().is_empty(),
            "指纹没变（目录仍是被挪走后的状态）不重复修"
        );
    }

    /// 核对-3（目录删掉不新装）：待修的包整个目录没了——不为它重装。
    #[tokio::test]
    async fn missing_package_directory_is_not_reinstalled() {
        let iso = Isolation::new();
        let root = iso.npm_root();
        lay_package(&root, "pi-subagents", "0.72.0");
        record_now(&root);
        std::fs::remove_dir_all(root.join("pi-subagents")).unwrap();

        let scripts = Scripts::install(&root, vec![], false);
        let mut record = load_record();
        record.pending_repair.push("pi-subagents".to_string());
        assert!(
            repair_step("pi-subagents", &mut record, "装载失败")
                .await
                .is_none(),
            "目录没了就不修"
        );
        assert!(scripts.specs().is_empty(), "不为「没有」新装");
        assert!(!record.pending_repair.contains(&"pi-subagents".to_string()));
    }

    /// 核对-6（修完不替你启用）：修复只装文件不写注册——settings.json 不动。
    #[tokio::test]
    async fn repair_never_touches_the_registry() {
        let iso = Isolation::new();
        let root = iso.npm_root();
        lay_package(&root, "pi-subagents", "0.72.0");
        let settings = iso._home.path().join("pi-settings.json");
        std::fs::write(&settings, r#"{"packages": ["npm:pi-lens@4.3.0"]}"#).unwrap();
        std::env::set_var("JISHU_PI_SETTINGS", &settings);

        let scripts = Scripts::install(&root, vec![SUBAGENTS_ERR.to_string()], false);
        startup_check().await;
        assert_eq!(scripts.specs().len(), 1, "修了一轮");
        assert_eq!(
            std::fs::read_to_string(&settings).unwrap(),
            r#"{"packages": ["npm:pi-lens@4.3.0"]}"#,
            "注册面不动：停用着的修好还是停用着"
        );
        std::env::remove_var("JISHU_PI_SETTINGS");
    }

    /// 「待修」链路：pi_health 停用坏件时记入 → 下次启动核对修它、清掉记号。
    #[tokio::test]
    async fn pending_repair_is_repaired_on_next_startup() {
        let iso = Isolation::new();
        let root = iso.npm_root();
        lay_package(&root, "pi-subagents", "0.72.0");
        record_now(&root);
        mark_pending_repair("pi-subagents");

        let scripts = Scripts::install(&root, vec![], false);
        startup_check().await;
        assert_eq!(
            scripts.specs(),
            vec!["pi-subagents@0.72.0".to_string()],
            "待修的包被装回它自己的版本"
        );
        assert!(pending_repair_dirs().is_empty(), "修完清掉「待修」记号");
        assert_eq!(scripts.probe_count(), 0, "停用着的包复核无从谈起，不起引擎");
    }

    /// 装完核对（四条路共用）通过时刷新指纹（v0.10.3 需求33：探针替身 Ok 且两条断言
    /// 全过——五个内置包都按钉版布好、宿主×预检替身无缺——才算通过）。
    #[tokio::test]
    async fn verify_after_install_records_fingerprints() {
        let iso = Isolation::new();
        let root = iso.npm_root();
        lay_all_pinned(&root);
        HostProbeScript::install(HostProbeScript::pass(), HostProbeScript::pass());
        Scripts::install(&root, vec![], false);
        verify_after_install().await.expect("探针替身 Ok 应通过");
        assert_eq!(
            health_snapshot().checked_at_ms.is_some(),
            true,
            "装完核过断言，横幅有数据源"
        );
        let record = load_record();
        assert!(
            record.fingerprints.contains_key("pi-subagents"),
            "装完记指纹"
        );
    }

    /// 认包：冲突行（conflicts with）不是坏包，不认；多条 Error 去重；
    /// 非 npm 池路径不认。
    #[test]
    fn broken_dirs_skips_conflicts_and_non_pool_paths() {
        let stderr = format!(
            "{SUBAGENTS_ERR}\n\
             Error: Failed to load extension \"C:\\u\\.jishu-agent\\agent\\npm\\node_modules\\pi-web-access\\index.js\": Tool \"web_search\" conflicts with path C:\\u\\.jishu-agent\\agent\\npm\\node_modules\\rpiv-web-tools\\index.ts\n\
             Error: Failed to load extension \"C:\\u\\.jishu-agent\\agent\\extensions\\jishu-tool-approval.ts\": boom"
        );
        assert_eq!(
            broken_dirs(&stderr),
            vec!["pi-subagents".to_string()],
            "只认非冲突的 npm 池路径"
        );
        assert_eq!(broken_dirs(SUBAGENTS_ERR), vec!["pi-subagents".to_string()]);
        assert!(broken_dirs("Warning: something").is_empty());
    }

    /// 日志-1：取证那一条字段齐（包/版本/报错原文/文件数与总大小/
    /// package.json 与 lock 里的条目），口令类字段不进日志。
    #[test]
    fn evidence_message_carries_fields_and_no_secrets() {
        let tmp = tempfile::tempdir().unwrap();
        let npm_dir = tmp.path().join("npm");
        std::fs::create_dir_all(&npm_dir).unwrap();
        std::fs::write(
            npm_dir.join("package.json"),
            r#"{"dependencies": {"pi-subagents": "^0.72.0"}}"#,
        )
        .unwrap();
        // 假口令字面量放夹具文件（P1-1：带 sk- 的字面量不留进 .rs 源码，防泄密
        // 扫描不再被测试夹具绊倒）；断言用的口令值也从夹具里取。
        let lock_raw =
            include_str!("../../../tests/fixtures/integrity/package-lock-with-auth-token.json");
        std::fs::write(npm_dir.join("package-lock.json"), lock_raw).unwrap();
        let msg = evidence_message(
            "pi-subagents",
            Some("0.72.0"),
            "引擎启动即退出：Cannot find module '../../shared/atomic-json.js'",
            Some(Fingerprint {
                files: 1214,
                bytes: 1_234_567,
            }),
            &npm_dir,
        );
        for expected in [
            "pi-subagents",
            "0.72.0",
            "Cannot find module",
            "1214",
            "1234567",
            "^0.72.0",
            "sha512-K1indOfToken==",
            "registry.npmmirror.com/pi-subagents/-/pi-subagents-0.72.0.tgz",
        ] {
            assert!(msg.contains(expected), "取证里要有「{expected}」：\n{msg}");
        }
        let lock_json: serde_json::Value = serde_json::from_str(lock_raw).unwrap();
        let token = lock_json["packages"]["node_modules/pi-subagents"]["_authToken"]
            .as_str()
            .expect("夹具里要有 _authToken");
        assert!(
            !msg.contains(token) && !msg.contains("_authToken"),
            "口令类字段不进日志：\n{msg}"
        );

        // 缺文件时写「无」，不 panic
        let empty = evidence_message("pi-lens", None, "报错", None, &tmp.path().join("nope"));
        assert!(empty.contains("pi-lens") && empty.contains("报错"));
        assert!(empty.contains("读不出") || empty.contains("不在"));
    }

    // ── v0.10.3 需求33：两条断言 / .last-good / 五账 / 修复顺序 ─────────────

    /// 断言-1（钉版与宿主不兼容时断言红）：新装的 pi-subagents 0.90.0 过不了预检，而换版本前
    /// 挪开的 `.last-good`（0.72.0）能过——放回 0.72.0、不兼容的那份不占正式目录、记
    /// `incompatible`（含缺的别名 / 放回了哪版）、快照里 host_compat 一条没过、返回 Err。
    #[tokio::test]
    async fn host_incompatible_install_falls_back_to_last_good_and_records_it() {
        let iso = Isolation::new();
        let root = iso.npm_root();
        lay_all_pinned(&root);
        // 换版本前挪开的上一份（旧版，能过预检）。
        lay_package(&root, "pi-subagents.last-good", "0.72.0");
        HostProbeScript::install(HostProbeScript::missing_node(), HostProbeScript::pass());
        Scripts::install(&root, vec![], false);

        let err = verify_after_install()
            .await
            .expect_err("宿主×预检没过 → Err");
        assert!(
            err.contains("不兼容") && err.contains("pi-agent-core/node"),
            "{err}"
        );

        assert_eq!(
            super::super::install::package_version_in(&root, "pi-subagents").as_deref(),
            Some("0.72.0"),
            "放回上一份能装载的副本"
        );
        assert!(
            !root.join("pi-subagents.last-good").exists(),
            ".last-good 已改名回正式目录"
        );
        let health = health_snapshot();
        let host_item = health
            .failed
            .iter()
            .find(|i| i.kind == AssertionKind::HostCompat)
            .expect("快照里 host_compat 没过");
        assert_eq!(
            host_item.missing,
            vec!["@earendil-works/pi-agent-core/node"]
        );
        let (_, verdict) = health
            .incompatible
            .iter()
            .find(|(d, _)| d == "pi-subagents")
            .expect("记了不兼容判定");
        assert_eq!(verdict.version, "0.90.0");
        assert_eq!(verdict.fell_back_to.as_deref(), Some("0.72.0"));
        assert!(verdict.since_ms > 0);
        // 同一宿主版本、同一意图 → 自愈不再重装（不装、只提示）。
        let note = skip_reason("pi-subagents", "0.90.0").expect("不再重装的理由");
        assert!(
            note.contains("不兼容") && note.contains("已放回能用的 0.72.0"),
            "{note}"
        );
        assert!(
            skip_reason("pi-subagents", "0.95.0").is_none(),
            "意图变了就允许重试"
        );
    }

    /// 断言-2（没有能用的 .last-good）：新装的不兼容、没有副本可放回——装着的不动，照旧记
    /// `incompatible`（fell_back_to 空），同一意图不再重装。
    #[tokio::test]
    async fn incompatible_without_a_usable_last_good_keeps_the_install_but_stops_retrying() {
        let iso = Isolation::new();
        let root = iso.npm_root();
        lay_all_pinned(&root);
        HostProbeScript::install(HostProbeScript::missing_node(), HostProbeScript::pass());
        Scripts::install(&root, vec![], false);

        verify_after_install()
            .await
            .expect_err("宿主×预检没过 → Err");
        assert_eq!(
            super::super::install::package_version_in(&root, "pi-subagents").as_deref(),
            Some("0.90.0"),
            "没有副本可放回，装着的不动"
        );
        let health = health_snapshot();
        let (_, verdict) = &health.incompatible[0];
        assert_eq!(verdict.fell_back_to, None);
        assert!(verdict.host_version == "?" || !verdict.host_version.is_empty());
        let plan = super::super::install::plan_builtin_package(
            &root,
            "pi-subagents",
            "npm:pi-subagents@0.90.0",
        );
        assert!(
            matches!(&plan, super::super::install::BuiltinPlan::UpToDate { note, .. } if note.contains("不再重装")),
            "同一宿主版本同一意图 → 不装：{plan:?}"
        );
    }

    /// 断言-3（探针无法核对不算没过）：探针报「无法核对」时 host_compat 不列没过、不动
    /// .last-good、不下不兼容结论——只告警。
    #[tokio::test]
    async fn host_probe_unable_is_not_an_assertion_failure() {
        let iso = Isolation::new();
        let root = iso.npm_root();
        lay_all_pinned(&root);
        lay_package(&root, "pi-subagents.last-good", "0.72.0");
        HostProbeScript::install(
            HostCompat {
                resolved: 0,
                missing: vec![],
                error: Some("预检脚本不在".to_string()),
            },
            HostProbeScript::pass(),
        );
        Scripts::install(&root, vec![], false);

        verify_after_install().await.expect("无法核对 → 不断言、Ok");
        let health = health_snapshot();
        assert!(health.failed.is_empty(), "{:?}", health.failed);
        assert!(health.incompatible.is_empty());
        assert!(
            root.join("pi-subagents.last-good").exists(),
            "不下结论就不动副本"
        );
    }

    /// 断言-4（全过收尾）：两条断言全过——`.last-good` 删掉（新的就是好的）、旧的不兼容
    /// 判定清掉、「装过仍不对」清掉。
    #[tokio::test]
    async fn green_assertions_discard_last_good_and_clear_verdicts() {
        let iso = Isolation::new();
        let root = iso.npm_root();
        lay_all_pinned(&root);
        lay_package(&root, "pi-subagents.last-good", "0.72.0");
        {
            let mut record = load_record();
            record.incompatible.insert(
                "pi-subagents".to_string(),
                IncompatibleVerdict {
                    version: "0.90.0".to_string(),
                    missing: vec!["x".to_string()],
                    host_version: "1.0.0-1".to_string(),
                    since_ms: 1,
                    fell_back_to: None,
                },
            );
            record.install_missed.insert(
                "pi-lens".to_string(),
                InstallMiss {
                    spec: "npm:pi-lens@4.3.0".to_string(),
                    fingerprint: None,
                    at_ms: 1,
                },
            );
            save_record(&record);
        }
        HostProbeScript::install(HostProbeScript::pass(), HostProbeScript::pass());
        Scripts::install(&root, vec![], false);

        verify_after_install().await.expect("全过 → Ok");
        assert!(
            !root.join("pi-subagents.last-good").exists(),
            ".last-good 清掉"
        );
        let health = health_snapshot();
        assert!(health.failed.is_empty() && health.incompatible.is_empty());
        let record = load_record();
        assert!(record.install_missed.is_empty());
        assert_eq!(
            record.assertions.as_ref().map(|a| a.checked),
            Some(6),
            "5 个内置包 + 1 条宿主×预检"
        );
    }

    /// 断言-5（装着 ≠ 意图）：pi-lens 被结算拖回 4.3.0 而手动记录是 4.5.3——version 一条没过。
    /// 没有「这一轮有意装过」的记录时只报不记 install_missed（启动核对发现的旧账不能拦住
    /// 自愈去装）；有意装过仍不对才记（spec = 按意图的 spec）；指纹没变不再装，指纹变了允许重试。
    #[tokio::test]
    async fn version_mismatch_is_recorded_and_not_retried_while_fingerprint_stays() {
        let iso = Isolation::new();
        let root = iso.npm_root();
        lay_all_pinned(&root);
        crate::agent::extensions_db::ensure_schema().unwrap();
        crate::agent::extensions_db::record_manual_version("npm:pi-lens", "4.5.3").unwrap();
        HostProbeScript::install(HostProbeScript::pass(), HostProbeScript::pass());
        Scripts::install(&root, vec![], false);

        verify_after_install().await.expect_err("装着 ≠ 意图 → Err");
        assert!(
            load_record().install_missed.is_empty(),
            "没装过就不记「装过仍不对」——否则自愈还没装就被拦住"
        );

        note_install_attempted("pi-lens", "npm:pi-lens@4.5.3");
        let err = verify_after_install().await.expect_err("装着 ≠ 意图 → Err");
        assert!(err.contains("pi-lens") && err.contains("4.5.3"), "{err}");
        let health = health_snapshot();
        let item = health
            .failed
            .iter()
            .find(|i| i.kind == AssertionKind::Version)
            .expect("version 没过");
        assert_eq!(item.dir, "pi-lens");
        assert_eq!(item.intent.as_deref(), Some("4.5.3"));
        let record = load_record();
        assert_eq!(record.install_missed["pi-lens"].spec, "npm:pi-lens@4.5.3");
        assert!(
            skip_reason("pi-lens", "4.5.3").is_some(),
            "指纹没变 → 不再装"
        );
        // 目录变了（比如用户手动处理过）→ 允许再按意图装。
        std::fs::write(root.join("pi-lens").join("extra.js"), "x").unwrap();
        assert!(skip_reason("pi-lens", "4.5.3").is_none());
    }

    /// .last-good：只有指纹与记录一致（上次核对通过）的那份才配当副本；挪成副本后能放回；
    /// 放回时半装的目录先清掉。
    #[test]
    fn last_good_stash_requires_a_verified_fingerprint_and_restores() {
        let iso = Isolation::new();
        let root = iso.npm_root();
        lay_package(&root, "pi-subagents", "0.72.0");
        assert!(
            stash_last_good("pi-subagents").is_none(),
            "没记录过指纹 → 不配当副本，不动"
        );
        assert!(root.join("pi-subagents").is_dir());
        record_now(&root);
        assert!(stash_last_good("not-a-package").is_none());
        let stashed = stash_last_good("pi-subagents").expect("指纹一致 → 挪成副本");
        assert!(stashed.ends_with("pi-subagents.last-good") && stashed.is_dir());
        assert!(!root.join("pi-subagents").exists(), "正式目录挪走了");
        // 模拟半装的目录（装失败留下的残片），放回时先清掉。
        lay_package(&root, "pi-subagents", "0.90.0");
        assert!(restore_last_good("pi-subagents"));
        assert_eq!(
            super::super::install::package_version_in(&root, "pi-subagents").as_deref(),
            Some("0.72.0")
        );
        assert!(!stashed.exists());
        assert!(!restore_last_good("pi-subagents"), "没有副本 → 什么都没动");
        discard_last_good("pi-subagents");
    }

    /// 修复顺序（需求33）：手动更新记录 → 目录 version → 清单钉版 → 注册串；失效的手动记录跳过。
    #[test]
    fn previous_version_of_prefers_the_manual_record_then_directory() {
        let iso = Isolation::new();
        let root = iso.npm_root();
        crate::agent::extensions_db::ensure_schema().unwrap();
        std::env::set_var(
            "JISHU_PI_SETTINGS",
            iso._hub_home.path().join("pi-settings.json"),
        );
        std::fs::write(
            iso._hub_home.path().join("pi-settings.json"),
            r#"{"packages": ["npm:pi-subagents@0.89.0"]}"#,
        )
        .unwrap();
        lay_package(&root, "pi-subagents", "0.72.0");
        assert_eq!(
            previous_version_of("pi-subagents").as_deref(),
            Some("0.72.0"),
            "没手动记录 → 目录版本"
        );
        crate::agent::extensions_db::record_manual_version("npm:pi-subagents", "0.90.5").unwrap();
        assert_eq!(
            previous_version_of("pi-subagents").as_deref(),
            Some("0.90.5"),
            "有手动记录 → 它优先于目录（目录账可能已被结算拖错）"
        );
        crate::agent::extensions_db::record_manual_version("npm:pi-subagents", "0.91.0").unwrap();
        assert_eq!(
            previous_version_of("pi-subagents").as_deref(),
            Some("0.72.0"),
            "失效的手动记录跳过 → 目录版本"
        );
        std::fs::remove_dir_all(root.join("pi-subagents")).unwrap();
        assert_eq!(
            previous_version_of("pi-subagents").as_deref(),
            Some("0.90.0"),
            "目录没了 → 清单钉版"
        );
        assert_eq!(previous_version_of("some-user-pkg").as_deref(), None);
        std::env::remove_var("JISHU_PI_SETTINGS");
    }

    /// 日志-2（需求33 五账快照）：取证那一行记 A 清单（钉版 + 允许上界 + 手动更新记录）、
    /// B 池 package.json 条目、C lock 条目、D 目录 package.json 版本与指纹、E 注册串。
    #[test]
    fn evidence_message_carries_the_five_ledgers() {
        let iso = Isolation::new();
        crate::agent::extensions_db::ensure_schema().unwrap();
        crate::agent::extensions_db::record_manual_version("npm:pi-lens", "4.5.3").unwrap();
        let tmp = tempfile::tempdir().unwrap();
        let npm_dir = tmp.path().join("npm");
        std::fs::create_dir_all(&npm_dir).unwrap();
        std::fs::write(
            npm_dir.join("package.json"),
            r#"{"dependencies": {"pi-lens": "4.5.3", "pi-subagents": "^0.90.0"}}"#,
        )
        .unwrap();
        std::fs::write(
            npm_dir.join("package-lock.json"),
            r#"{"packages": {"node_modules/pi-lens": {"version": "4.5.3", "resolved": "https://registry.npmjs.org/pi-lens/-/pi-lens-4.5.3.tgz", "integrity": "sha512-abc=="}}}"#,
        )
        .unwrap();
        std::env::set_var("JISHU_PI_SETTINGS", tmp.path().join("pi-settings.json"));
        std::fs::write(
            tmp.path().join("pi-settings.json"),
            r#"{"packages": ["npm:pi-lens@4.3.0"]}"#,
        )
        .unwrap();
        let msg = evidence_message(
            "pi-lens",
            Some("4.5.3"),
            "引擎启动即退出",
            Some(Fingerprint {
                files: 1250,
                bytes: 27_808_541,
            }),
            &npm_dir,
        );
        for expected in [
            "A 清单：npm:pi-lens@4.3.0（允许范围 [4.3.0, 无上界)），手动更新记录：4.5.3",
            "B 池 package.json 条目：\"4.5.3\"",
            "C package-lock.json 条目：version=4.5.3, resolved=https://registry.npmjs.org/pi-lens/-/pi-lens-4.5.3.tgz, integrity=sha512-abc==",
            "D 目录 package.json 版本 4.5.3，包目录文件数 1250，总大小 27808541 字节",
            "E 注册表（settings.json）：npm:pi-lens@4.3.0",
            "试装载报错原文：引擎启动即退出",
        ] {
            assert!(msg.contains(expected), "取证里要有「{expected}」：\n{msg}");
        }
        let sub = evidence_message("pi-subagents", None, "x", None, &tmp.path().join("nope"));
        assert!(
            sub.contains("A 清单：npm:pi-subagents@0.90.0（允许范围 [0.90.0, 0.91.0)"),
            "{sub}"
        );
        assert!(sub.contains("手动更新记录：无") && sub.contains("（无）"));
        std::env::remove_var("JISHU_PI_SETTINGS");
    }

    /// 存量迁移（需求33 (g)，真 npm + 真引擎，手动跑）：在一个隔离的 agent-home 副本上走
    /// 「升包 → 自愈核对指纹 → 装到 0.90.0 → 装完核对两条断言绿」。前置：环境变量
    /// `JISHU_MIGRATION_AGENT_HOME` = 安装版 `~/.jishu-agent` 的**副本**目录（不是真实目录——
    /// 用例会拒绝真实目录）；`JISHU_MIGRATION_EVIDENCE` = 证据 JSON 的输出路径。
    /// 跑法：`cargo test --lib migration_from_072 -- --ignored --nocapture`。
    #[tokio::test]
    #[ignore = "需要隔离的 agent-home 副本与网络（真 npm + 真引擎），手动跑"]
    async fn migration_from_072_to_090_on_an_isolated_agent_home() {
        let _env_lock = crate::agent::manifest::env_test_lock()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        // 日志打到 stderr（测试二进制没有装 logger）：迁移过程的时间线要能看见。
        static STDERR_LOGGER: StderrLogger = StderrLogger;
        let _ =
            log::set_logger(&STDERR_LOGGER).map(|()| log::set_max_level(log::LevelFilter::Info));
        let copy = std::path::PathBuf::from(
            std::env::var("JISHU_MIGRATION_AGENT_HOME").expect("先设 JISHU_MIGRATION_AGENT_HOME"),
        );
        // canonicalize 会带 `\\?\` 前缀——cmd / node 都不认，去掉（真实 hub 从不用这种路径）。
        let plain = |p: std::path::PathBuf| {
            let s = p.to_string_lossy();
            let s = s.strip_prefix(r"\\?\").unwrap_or(&s).to_string();
            std::path::PathBuf::from(s)
        };
        let copy = plain(copy.canonicalize().expect("副本目录要在"));
        let real = plain(
            crate::agent::jishu_self::paths::agent_root_for_home(&dirs::home_dir().expect("home"))
                .canonicalize()
                .expect("真实目录要在"),
        );
        assert_ne!(
            copy,
            real,
            "拒绝在真实 agent-home 上跑迁移：{}",
            real.display()
        );
        let evidence_path = std::path::PathBuf::from(
            std::env::var("JISHU_MIGRATION_EVIDENCE").expect("先设 JISHU_MIGRATION_EVIDENCE"),
        );
        let hub_home = tempfile::tempdir().unwrap();
        // 注意：**不**换临时 home——`paths::agent_root()` 在测试换了临时 home 时不看
        // `JISHU_AGENT_DIR`（测试隔离优先）；这里要的正是「开发构建 + JISHU_AGENT_DIR 指向副本」
        // 这条真实路径（副本不是安装版的缺省目录，开发构建照用）。hub 数据目录换成一次性的。
        std::env::set_var("JISHU_AGENT_DIR", &copy);
        std::env::set_var("JISHU_HUB_HOME", hub_home.path());
        std::env::remove_var("JISHU_PI_SETTINGS");
        std::env::remove_var("JISHU_EXTENSIONS_DB");

        let root = std::path::Path::new(&pi_config_dir().unwrap())
            .join("npm")
            .join("node_modules");
        let npm_dir = root.parent().unwrap().to_path_buf();
        let before = five_ledgers(&root, &npm_dir, "pi-subagents");

        // ① 升包后第一次启动核对：没有指纹记录 → 真起引擎 → 0.72.0 装得起来 → 记指纹；
        //    两条断言：装着 ≠ 意图（0.72.0 vs 0.90.0）红、宿主×预检红（缺 ./node）。
        startup_check().await;
        let after_startup = health_snapshot();
        let after_startup_ledgers = five_ledgers(&root, &npm_dir, "pi-subagents");

        // ② 启动自愈：按意图装到 0.90.0（换版本前把能装载的 0.72.0 挪成 .last-good）→ pi install
        //    → 池 package.json 精确化 → 装完核对（引擎试装载 + 两条断言）。
        let outcome = JishuSelfAgent::ensure_pi_extensions_installed()
            .await
            .expect("自愈");
        // 不调 apply_install_outcome：它按插件启停态重算注册表（`~/.jishu-hub/agents/*.toml`
        // 在），临时 hub 数据目录里没有那几份 toml，会把五个内置包全部注销——那是真实环境
        // 启动时 extension_deploy 先部署好的，与这里验的「装到哪一版」无关。E 账看 pi install
        // 自己写的注册串。
        let after = five_ledgers(&root, &npm_dir, "pi-subagents");
        let health = health_snapshot();

        assert!(
            outcome
                .installed
                .iter()
                .any(|s| s == "npm:pi-subagents@0.90.0"),
            "要把 pi-subagents 装到 0.90.0：{:?}",
            outcome.installed
        );
        assert_eq!(
            after.get("D").map(|s| s.as_str()),
            Some("0.90.0"),
            "D 目录 = 0.90.0"
        );
        assert_eq!(
            after.get("B").map(|s| s.as_str()),
            Some("0.90.0"),
            "B 池 package.json 精确版本"
        );
        assert!(
            after
                .get("E")
                .map(|s| s.contains("0.90.0"))
                .unwrap_or(false),
            "E 注册表随 pi install 写成 0.90.0：{:?}",
            after
        );
        assert!(
            !root.join("pi-subagents.last-good").exists(),
            "核对通过 → .last-good 清掉"
        );
        assert!(
            health.failed.is_empty(),
            "装完两条断言应全过：{:?}",
            health.failed
        );
        assert!(health.incompatible.is_empty());

        let evidence = serde_json::json!({
            "agent_home_copy": copy,
            "before": before,
            "after_startup_check": {
                "ledgers": after_startup_ledgers,
                "failed": after_startup.failed,
            },
            "installed": outcome.installed,
            "failed_installs": outcome.failed,
            "after": after,
            "health_after": health,
        });
        if let Some(parent) = evidence_path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        std::fs::write(
            &evidence_path,
            serde_json::to_string_pretty(&evidence).unwrap(),
        )
        .unwrap();
        eprintln!("[migration] 证据写到 {}", evidence_path.display());

        std::env::remove_var("JISHU_AGENT_DIR");
        std::env::remove_var("JISHU_HUB_HOME");
    }

    /// 把日志打到 stderr 的最小 logger（只在手动跑的迁移用例里装）。
    struct StderrLogger;

    impl log::Log for StderrLogger {
        fn enabled(&self, _metadata: &log::Metadata) -> bool {
            true
        }
        fn log(&self, record: &log::Record) {
            eprintln!("[{}] {}", record.level(), record.args());
        }
        fn flush(&self) {}
    }

    /// 五账快照（纯读）：A 清单 / B 池 package.json / C lock / D 目录 package.json / E 注册表。
    fn five_ledgers(
        root: &Path,
        npm_dir: &Path,
        dir: &str,
    ) -> std::collections::BTreeMap<String, String> {
        let read_json = |p: PathBuf| {
            std::fs::read_to_string(p)
                .ok()
                .and_then(|c| serde_json::from_str::<serde_json::Value>(&c).ok())
        };
        let mut out = std::collections::BTreeMap::new();
        out.insert(
            "A".to_string(),
            format!(
                "{:?}",
                super::super::JishuSelfAgent::pinned_source_for_package(dir)
            ),
        );
        out.insert(
            "B".to_string(),
            read_json(npm_dir.join("package.json"))
                .and_then(|v| v["dependencies"][dir].as_str().map(str::to_string))
                .unwrap_or_default(),
        );
        out.insert(
            "C".to_string(),
            read_json(npm_dir.join("package-lock.json"))
                .and_then(|v| {
                    v["packages"][format!("node_modules/{dir}")]["version"]
                        .as_str()
                        .map(str::to_string)
                })
                .unwrap_or_default(),
        );
        out.insert(
            "D".to_string(),
            super::super::install::package_version_in(root, dir).unwrap_or_default(),
        );
        out.insert(
            "E".to_string(),
            super::super::pi_registry::registered_source_of(dir).unwrap_or_default(),
        );
        out
    }
}
