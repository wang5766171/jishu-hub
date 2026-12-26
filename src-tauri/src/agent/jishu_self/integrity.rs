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

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use super::install_gate::InstallGuard;
use super::pi_health;
use super::{builtin_extensions, parse_npm_source, pi_config_dir, JishuSelfAgent, ProbeFailure};

/// 记录文件名（落在 hub_home() 下）。
const RECORD_FILE: &str = "pi-ext-fingerprints.json";

/// 一个包目录的指纹：递归一遍的文件数与总字节数。
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize, Default)]
pub(crate) struct Fingerprint {
    pub(crate) files: u64,
    pub(crate) bytes: u64,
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

/// 取证日志的正文（纯函数，字段由测试钉住）。记：包与版本、试装载的报错
/// 原文、包目录的文件数与总大小、npm 的 package.json / package-lock.json
/// 里这个包的条目（版本、来源、校验值）。**不留口令**：lock 条目只取
/// version / resolved / integrity 三个键，其余（`_authToken` 之类）根本
/// 不读；`.npmrc` 不碰。
pub(crate) fn evidence_message(
    dir: &str,
    version: Option<&str>,
    failure_text: &str,
    fp: Option<Fingerprint>,
    npm_dir: &Path,
) -> String {
    let fp_text = match fp {
        Some(fp) => format!("包目录文件数 {}，总大小 {} 字节", fp.files, fp.bytes),
        None => "包目录不在，读不出指纹".to_string(),
    };
    // package.json 里这个包的条目（dependencies 的值，如 "^1.2.3"）。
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
    [
        format!("包 {dir}，版本 {}", version.unwrap_or("（读不出）")),
        format!("试装载报错原文：{failure_text}"),
        fp_text,
        format!("package.json 条目：{dep_entry}"),
        format!("package-lock.json 条目：{lock_entry}"),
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

/// 判「修一次」装回哪个版本：它自己的 package.json（坏之前的实装版本——
/// 手动升级过的包按它自己的版本装回，不按清单降级）→ 内置清单钉定版 →
/// 注册串里的版本。
fn previous_version_of(dir: &str) -> Option<String> {
    if let Some(v) = super::install::installed_package_version(dir) {
        return Some(v);
    }
    if let Some((_, ver)) = builtin_extensions()
        .iter()
        .find(|(_, d, _)| d.as_str() == dir)
        .map(|(source, _, _)| parse_npm_source(source))
    {
        if !ver.is_empty() {
            return Some(ver);
        }
    }
    super::pi_registry::registered_source_of(dir)
        .map(|s| parse_npm_source(&s).1)
        .filter(|v| !v.is_empty())
}

/// npm 共享池的 node_modules 根。
fn npm_root() -> Option<PathBuf> {
    pi_config_dir().map(|base| Path::new(&base).join("npm").join("node_modules"))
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
/// 调用方按那条路原来的失败处理走。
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
    let result = verify_and_repair(&mut record, &root).await;
    save_record(&record);
    result.map_err(|f| f.reason)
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
pub(crate) async fn startup_check() {
    let Some(root) = npm_root() else {
        return;
    };
    let mut record = load_record();
    let mut mismatch = false;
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
            HookGuard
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

    /// 把 5 个内置包此刻的指纹直接记进记录（「上次核对通过」的形状）。
    fn record_now(root: &Path) {
        let mut record = load_record();
        record_builtin_fingerprints(&mut record, root);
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

    /// 装完核对（四条路共用）通过时刷新指纹。
    #[tokio::test]
    async fn verify_after_install_records_fingerprints() {
        let iso = Isolation::new();
        let root = iso.npm_root();
        lay_package(&root, "pi-subagents", "0.72.0");
        Scripts::install(&root, vec![], false);
        verify_after_install().await.expect("探针替身 Ok 应通过");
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
}
