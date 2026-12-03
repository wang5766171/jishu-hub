//! v0.9.7 需求1 T3：pi 运行时按需初始化（zip 解压 + 版本记录 + 启动钩子）。
//!
//! 设计要点（01-设计方案 T3，P0-2 收口）：
//! - **触发点唯一**：`lib.rs .setup` 末尾无条件 spawn `ensure_agent_runtime`；
//!   引导页（需求4）与环境检测页手动安装只消费状态/进度，不承担触发职责。
//! - 版本记录 `~/.jishu-agent/agent-runtime.json`：`{"version": "<PI_AGENT_VERSION>"}`
//!   ——记录 == 编译期 `PI_AGENT_VERSION` → Ready（零动作，hub 升级 pi 不变则秒进）；
//!   否则（首次/老版本升级/pi 变更）解压 resource zip → `install_pi_bundle_from`
//!   （备份/回滚复用）→ MCP/扩展确保 → 写记录。
//! - 过程事件 `agent-runtime-progress`：`{"stage": "extract"|"install"|"extensions", "detail"}`。
//! - 老版本体验已裁决不考虑：无记录或记录版本不符一律重装一次。

use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};

use serde::{Deserialize, Serialize};
use tauri::Emitter;

/// 初始化进行中标志（IPC `agent_runtime_status` 报 init-running / 并发幂等）。
static INIT_IN_PROGRESS: AtomicBool = AtomicBool::new(false);

// ── v0.10.0 需求8 装包后反馈（一直提示更新 / 自动更新没装上）──
//
// 根因：pi 版本变更后的首次启动，安装钩子还在解压（268 MB，十几秒），前端
// 已经把预热池填满（3 个常驻 pi 进程）——它们和它们拉起的 MCP 子进程全跑在
// `~/.jishu-agent/bin/node.exe` 上。Windows 不许覆盖运行中的 exe 映像，钩子
// 复制到 `bin\node.exe` 必败（os error 32）→ 回滚 → 一次性放弃；「一键更新」
// 走同一条路，同样必败。预热池是 v0.9.7 需求12（2026-11-11）加的，上一次升
// pi（2026-11-08）时还没有它，所以这次才暴露。
//
// 修法：① 闸门——启动期安装钩子在跑（或任何安装在跑）时不许起 pi 进程，
// 预热池补池与新会话首连都等闸门开；② 安装前清空预热池（保留焦点记忆），
// 安装期间插池复查再拦一道；③ 旧 `bin/node.exe` 改名挪开再放新文件
// （`commands::agent_install`）；④ 复制步骤带重试；⑤ 失败原因记下来给横幅。

/// 启动期安装钩子在跑（含重试）——此时起 pi 进程会占住 `bin\node.exe`。
static STARTUP_HOOK_RUNNING: AtomicBool = AtomicBool::new(false);
/// 运行时文件替换窗口（备份 → 复制 → 回滚）——探活不得在此时起 node
/// （半装的目录上探活必败，还会反过来占住文件挡安装）。
static RUNTIME_SWAPPING: AtomicBool = AtomicBool::new(false);
/// 闸门打开时唤醒等闸门的任务（预热补池 / 新会话首连）。
static SPAWN_GATE: tokio::sync::Notify = tokio::sync::Notify::const_new();
/// 最近一次安装失败的原因（`agent_runtime_status` 带给横幅；成功即清）。
static LAST_ERROR: std::sync::Mutex<Option<String>> = std::sync::Mutex::new(None);

/// 复制运行时的尝试次数与间隔：解压只做一次，只重试复制（杀毒/索引器扫
/// 新解压出来的文件造成的瞬时占用，等一下再复制就过）。
const INSTALL_ATTEMPTS: u32 = 3;
const INSTALL_RETRY_DELAY: std::time::Duration = std::time::Duration::from_millis(1500);

/// pi 进程此刻能不能起：启动期钩子或任何安装序列在跑都不能。
pub(crate) fn pi_spawn_blocked() -> bool {
    STARTUP_HOOK_RUNNING.load(Ordering::SeqCst) || INIT_IN_PROGRESS.load(Ordering::SeqCst)
}

/// 等到可以起 pi 进程为止。`notified()` 先建后查标志：开闸发生在「查标志」与
/// 「挂起等待」之间时，建好的等待任务在首次轮询时直接完成，不丢唤醒。
pub(crate) async fn wait_pi_spawn_allowed() {
    loop {
        let notified = SPAWN_GATE.notified();
        if !pi_spawn_blocked() {
            return;
        }
        notified.await;
    }
}

fn open_spawn_gate() {
    SPAWN_GATE.notify_waiters();
}

/// 运行时文件替换窗口内（探活据此不起进程）。
pub(crate) fn runtime_swapping() -> bool {
    RUNTIME_SWAPPING.load(Ordering::SeqCst)
}

/// 进入替换窗口；返回的守卫 drop 时退出（panic 也不把标志卡死）。
pub(crate) fn enter_runtime_swap() -> impl Drop {
    struct Guard;
    impl Drop for Guard {
        fn drop(&mut self) {
            RUNTIME_SWAPPING.store(false, Ordering::SeqCst);
        }
    }
    RUNTIME_SWAPPING.store(true, Ordering::SeqCst);
    Guard
}

pub(crate) fn last_error() -> Option<String> {
    LAST_ERROR
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone()
}

fn set_last_error(error: Option<String>) {
    *LAST_ERROR.lock().unwrap_or_else(|e| e.into_inner()) = error;
}

/// 启动钩子专用入口：关闸 → 安装（失败自动重试）→ 开闸。闸门由守岗对象在
/// drop 时打开——安装任务 panic 被运行时吞掉时也不会把闸门关死。
struct StartupGateGuard;

impl StartupGateGuard {
    fn arm() -> Self {
        STARTUP_HOOK_RUNNING.store(true, Ordering::SeqCst);
        StartupGateGuard
    }
}

impl Drop for StartupGateGuard {
    fn drop(&mut self) {
        STARTUP_HOOK_RUNNING.store(false, Ordering::SeqCst);
        open_spawn_gate();
    }
}

/// 启动钩子调用（`lib.rs .setup`）：与手动入口共用 `ensure_agent_runtime`，
/// 外面多一层闸门——装完之前预热池和新会话都不起 pi 进程。
pub(crate) async fn ensure_agent_runtime_at_startup(
    app: &tauri::AppHandle,
) -> Result<AgentRuntimeState, String> {
    let _gate = StartupGateGuard::arm();
    ensure_agent_runtime(app).await
}

/// 复制运行时的重试壳：每次尝试前先做一次 `before`（清预热池），失败按
/// `delay` 等一下再试，`attempts` 次全败返回最后一次的错误。
async fn with_install_retries<F, B>(
    attempts: u32,
    delay: std::time::Duration,
    mut before: B,
    mut op: F,
) -> Result<String, String>
where
    F: FnMut() -> Result<String, String>,
    B: FnMut(),
{
    let mut last_error = None;
    for attempt in 1..=attempts {
        before();
        match op() {
            Ok(msg) => return Ok(msg),
            Err(e) => {
                log::warn!("[agent-runtime] install attempt {attempt}/{attempts} failed: {e}");
                last_error = Some(e);
                if attempt < attempts {
                    tokio::time::sleep(delay).await;
                }
            }
        }
    }
    Err(last_error.unwrap_or_else(|| "install failed".to_string()))
}

/// 单测钩：直接拨动全局闸门标志（CF-5 / CF-6 / CF-8 / CF-10 用）。
#[cfg(test)]
pub(crate) mod test_hooks {
    pub(crate) fn set_startup_hook_running(running: bool) {
        super::STARTUP_HOOK_RUNNING.store(running, super::Ordering::SeqCst);
        super::open_spawn_gate();
    }

    pub(crate) fn set_runtime_swapping(swapping: bool) {
        super::RUNTIME_SWAPPING.store(swapping, super::Ordering::SeqCst);
    }

    pub(crate) fn set_last_error(error: Option<String>) {
        super::set_last_error(error);
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "snake_case", tag = "state")]
pub enum AgentRuntimeState {
    /// 记录与编译期版本一致——零动作。
    Ready,
    /// 初始化进行中（另一触发点已在跑）。
    InitRunning { recorded: Option<String> },
    /// 记录缺失/版本不符——需要（或即将）安装。
    Mismatch { recorded: Option<String> },
}

#[derive(Debug, Serialize, Deserialize, Default)]
struct RuntimeRecord {
    version: String,
    /// 需求8 修复A：workspace 链接 heal 已完成标志（旧记录缺省 = 未 heal，
    /// 触发一次性自愈——zip 链路曾把 npm workspace junction 写坏成「内容为
    /// 路径文本的文件」，subagent import 即 Cannot find package）。
    #[serde(default)]
    healed: bool,
    /// 需求8 装包后反馈（第二个，2026-12-03 晚）：运行时包的内容指纹。同一个
    /// pi 版本重新打包（例如 zip 白名单补文件）时版本号不变、内容变了——只比
    /// 版本号的话已装了坏包的机器永远修不好。指纹对不上就重装一次。
    /// 旧记录没有这一项：视为「内容未知」→ 重装一次（资源 zip 找得到时）。
    #[serde(default)]
    fingerprint: Option<u64>,
}

/// 当前进程用到的资源 zip 的内容指纹（`None` = 还没算 / 找不到资源 zip）。
/// 只算一次：资源在进程生命周期内不会变。
static RUNTIME_FINGERPRINT: std::sync::OnceLock<Option<u64>> = std::sync::OnceLock::new();

/// 运行时包内容指纹：对 zip 中央目录每个条目的「名字 / 大小 / CRC32」做
/// FNV-1a 64。不读文件体（268 MB），毫秒级；内容变 → CRC 变 → 指纹变；同内容
/// 重压 → 指纹不变（pack-pi 每次构建都重压 zip，mtime / 整包哈希每次都不同，
/// 不能当指纹）。FNV 的参数写死，不依赖标准库哈希的内部实现。
pub(crate) fn runtime_fingerprint(zip_path: &Path) -> Option<u64> {
    let file = std::fs::File::open(zip_path).ok()?;
    let mut archive = zip::ZipArchive::new(file).ok()?;
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    let feed = |bytes: &[u8], hash: &mut u64| {
        for &byte in bytes {
            *hash ^= u64::from(byte);
            *hash = hash.wrapping_mul(0x0100_0000_01b3);
        }
    };
    for index in 0..archive.len() {
        let entry = archive.by_index(index).ok()?;
        feed(entry.name().as_bytes(), &mut hash);
        feed(&entry.size().to_le_bytes(), &mut hash);
        feed(&entry.crc32().to_le_bytes(), &mut hash);
    }
    Some(hash)
}

/// 把 zip 的指纹记进进程缓存（已算过就不重复）。
pub(crate) fn cache_fingerprint_for_zip(zip_path: &Path) {
    if RUNTIME_FINGERPRINT.get().is_some_and(Option::is_some) {
        return;
    }
    let _ = RUNTIME_FINGERPRINT.set(runtime_fingerprint(zip_path));
}

fn cache_fingerprint(app: &tauri::AppHandle) {
    use tauri::Manager;
    if let Ok(resource_dir) = app.path().resource_dir() {
        if let Ok(zip_path) = bundled_runtime_zip(&resource_dir) {
            cache_fingerprint_for_zip(&zip_path);
        }
    }
}

/// 记录与「当前这版运行时包」是否一致。指纹未知（资源 zip 找不到——开发态可能
/// 没有 resources）时退回只比版本；已知时必须版本与指纹都对（旧记录无指纹 →
/// 不一致，触发一次重装）。
fn runtime_up_to_date_with(record: &RuntimeRecord, current: Option<u64>) -> bool {
    if record.version != crate::agent::jishu_self::PI_AGENT_VERSION {
        return false;
    }
    match current {
        Some(current) => record.fingerprint == Some(current),
        None => true,
    }
}

fn runtime_up_to_date(record: &RuntimeRecord) -> bool {
    runtime_up_to_date_with(record, RUNTIME_FINGERPRINT.get().copied().flatten())
}

/// `~/.jishu-agent/agent-runtime.json`（记录文件在 agent 根，卸载器不碰——
/// T2 裁决：~/.jishu-agent 完全归 hub 运行时自管）。
pub(crate) fn runtime_record_path() -> Option<PathBuf> {
    crate::agent::jishu_self::paths::agent_root()
        .ok()
        .map(|dir| dir.join("agent-runtime.json"))
}

/// 读取记录版本；文件不存在/损坏一律视为「无记录」（触发重装）。
/// 读整条记录；文件不存在/损坏一律视为「无记录」（触发重装）。
fn read_record(record_path: &Path) -> Option<RuntimeRecord> {
    std::fs::read_to_string(record_path)
        .ok()
        .and_then(|c| serde_json::from_str::<RuntimeRecord>(&c).ok())
}

/// 需求8 修复A：一次性本地 heal——record 未标记 healed 时修复 zip 链路写坏的
/// workspace 链接（详见 `heal_workspace_links`）。成功或「无坏可修」都置
/// healed；失败不置（下次启动再试）、不阻塞（heal 不影响主对话的 bundle
/// 入口）。Ready「零动作」语义微调为「零网络动作 + 一次性本地 heal 例外」。
fn heal_once_if_needed(record_path: &Path) {
    let Ok(content) = std::fs::read_to_string(record_path) else {
        return;
    };
    let Ok(record) = serde_json::from_str::<RuntimeRecord>(&content) else {
        return;
    };
    if record.healed {
        return;
    }
    let Some(agent_dir) = record_path.parent().map(Path::to_path_buf) else {
        return;
    };
    match crate::commands::agent_install::heal_workspace_links(&agent_dir) {
        Ok(fixed) => {
            log::info!("[agent-runtime] workspace links healed: {fixed} fixed");
            let mut healed_record = record;
            healed_record.healed = true;
            if let Ok(body) = serde_json::to_string_pretty(&healed_record) {
                // 评审 P2-⑨：记录文件原子写（tempfile 替换）——崩溃窗口不落
                // 半截 JSON（半截记录会被 read_record 判损坏触发
                // 不必要的整包重装）。
                let _ = crate::util::atomic_write(record_path, body.as_bytes());
            }
        }
        Err(e) => log::warn!("[agent-runtime] workspace link heal deferred: {e}"),
    }
}

/// 需求8 修复A：写记录（含 healed 标志）——安装完成后 heal 过即置 true，
/// Ready 路径不再重复 heal。评审 P2-⑨：原子写（tempfile 替换）。
/// 写记录（含 healed 标志与运行时包指纹）。三条安装链路（启动钩子 / 手动
/// 入口 / `--install-agent` CLI）都经这里，免得某一条写出缺字段的记录、下次
/// 启动又因指纹缺失重装一遍。
pub(crate) fn write_record(record_path: &Path, healed: bool) -> Result<(), String> {
    if let Some(parent) = record_path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("create record dir: {e}"))?;
    }
    let body = serde_json::to_string_pretty(&RuntimeRecord {
        version: crate::agent::jishu_self::PI_AGENT_VERSION.to_string(),
        healed,
        fingerprint: RUNTIME_FINGERPRINT.get().copied().flatten(),
    })
    .map_err(|e| e.to_string())?;
    crate::util::atomic_write(record_path, body.as_bytes())
        .map_err(|e| format!("write runtime record: {e}"))
}

fn emit_progress(app: &tauri::AppHandle, stage: &str, detail: &str) {
    let _ = app.emit(
        "agent-runtime-progress",
        serde_json::json!({ "stage": stage, "detail": detail }),
    );
}

/// 解析 resource 目录内的 pi-runtime.zip（保留 macOS `_up_` 嵌套回退形态）。
fn bundled_runtime_zip(resource_dir: &Path) -> Result<PathBuf, String> {
    let candidates = [
        resource_dir.join("third_party").join("pi-runtime.zip"),
        resource_dir
            .join("_up_")
            .join("third_party")
            .join("pi-runtime.zip"),
    ];
    candidates
        .into_iter()
        .find(|p| p.exists())
        .ok_or_else(|| "pi-runtime.zip not found in resources".to_string())
}

/// 把 zip 解压到 `%TEMP%/jishu-agent-init-<uuid>/`（防穿越：拒绝绝对路径与
/// `..` 段；解压结果即 pi-bundle 根：packages/ bin/ node_modules/ …）。
/// 评审 P2-④：任何失败路径统一清理临时目录（显式双路径——闭包 Err 即清，
/// 成功时目录是返回值，由调用方安装完成后清理，见 `install_runtime_locked`
/// 的双路径兜底），不留半截解压产物占 %TEMP%。
pub(crate) fn extract_zip_to_temp(zip_path: &Path) -> Result<PathBuf, String> {
    let dest = std::env::temp_dir().join(format!("jishu-agent-init-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dest).map_err(|e| format!("create temp dir: {e}"))?;
    let extracted = extract_zip_entries(zip_path, &dest);
    if extracted.is_err() {
        let _ = std::fs::remove_dir_all(&dest);
    }
    extracted.map(|_| dest)
}

/// 逐条目解压（仅做 IO，不负责临时目录生命周期——清理归 [`extract_zip_to_temp`]）。
fn extract_zip_entries(zip_path: &Path, dest: &Path) -> Result<(), String> {
    let file =
        std::fs::File::open(zip_path).map_err(|e| format!("open {}: {e}", zip_path.display()))?;
    let mut archive = zip::ZipArchive::new(file).map_err(|e| format!("open zip: {e}"))?;
    for i in 0..archive.len() {
        let mut entry = archive
            .by_index(i)
            .map_err(|e| format!("zip entry {i}: {e}"))?;
        // mangled_name 是归档内原始名（不跟随符号链接/盘符变体），用它做穿越判定。
        let raw_name = entry.name().to_string();
        if raw_name.contains("..") || raw_name.starts_with('/') || raw_name.starts_with('\\') {
            return Err(format!("zip entry escapes destination: {raw_name}"));
        }
        let Some(enclosed) = entry.enclosed_name() else {
            continue; // 纯目录项或无法定位的条目跳过
        };
        let out_path = dest.join(enclosed);
        if entry.is_dir() {
            std::fs::create_dir_all(&out_path).map_err(|e| format!("mkdir {raw_name}: {e}"))?;
            continue;
        }
        if let Some(parent) = out_path.parent() {
            std::fs::create_dir_all(parent).map_err(|e| format!("mkdir parent {raw_name}: {e}"))?;
        }
        let mut out =
            std::fs::File::create(&out_path).map_err(|e| format!("create {raw_name}: {e}"))?;
        let mut buf = Vec::with_capacity(entry.size() as usize);
        entry
            .read_to_end(&mut buf)
            .map_err(|e| format!("read {raw_name}: {e}"))?;
        std::io::Write::write_all(&mut out, &buf).map_err(|e| format!("write {raw_name}: {e}"))?;
    }
    Ok(())
}

/// 幂等确保 agent 运行时就绪（唯一触发点在 `.setup`；IPC `agent_runtime_init`
/// 与环境检测页手动安装共用）。
pub(crate) async fn ensure_agent_runtime(
    app: &tauri::AppHandle,
) -> Result<AgentRuntimeState, String> {
    let record_path =
        runtime_record_path().ok_or_else(|| "cannot resolve ~/.jishu-agent".to_string())?;
    // 需求8 装包后反馈：先算这版运行时包的指纹（毫秒级，只算一次）——记录里
    // 的指纹对不上（含旧记录没有指纹）同样要走一遍安装。
    cache_fingerprint(app);
    let record = read_record(&record_path);
    let recorded = record.as_ref().map(|r| r.version.clone());
    if record.as_ref().is_some_and(runtime_up_to_date) {
        // 需求8 修复A：Ready 秒进不重装 → 存量机器的坏 workspace 链接只能
        // 在这里一次性自愈（详见 heal_once_if_needed）。
        heal_once_if_needed(&record_path);
        // 需求8 装包后反馈：上次安装挪开的旧 node.exe，用它的进程退了就删掉。
        if let Some(dir) = record_path.parent() {
            crate::commands::agent_install::sweep_parked_nodes(dir);
        }
        return Ok(AgentRuntimeState::Ready);
    }
    if INIT_IN_PROGRESS.swap(true, Ordering::SeqCst) {
        // 另一触发点已在初始化（如启动钩子在跑、用户同时点了「一键更新」）。
        return Ok(AgentRuntimeState::InitRunning { recorded });
    }
    let result = install_runtime_locked(app, &record_path).await;
    INIT_IN_PROGRESS.store(false, Ordering::SeqCst);
    // 等闸门的预热补池 / 新会话首连放行（启动期钩子的闸门另有守卫）。
    open_spawn_gate();
    // 需求8 装包后反馈：失败原因留给横幅——用户看得到为什么没装上。
    set_last_error(result.as_ref().err().cloned());
    result
}

/// 实际安装序列（持锁段）：解压 → 复制（备份/回滚）→ MCP/扩展确保 → 记录。
async fn install_runtime_locked(
    app: &tauri::AppHandle,
    record_path: &Path,
) -> Result<AgentRuntimeState, String> {
    use tauri::Manager;
    let resource_dir = app
        .path()
        .resource_dir()
        .map_err(|e| format!("resolve resource dir: {e}"))?;
    let zip_path = bundled_runtime_zip(&resource_dir)?;

    emit_progress(app, "extract", &zip_path.display().to_string());
    let temp_bundle = extract_zip_to_temp(&zip_path)?;

    // 需求8 装包后反馈：有会话在跑就不换运行时——它们占着运行时文件，且换
    // 完旧进程里的代码与新文件对不上。启动期有闸门保证没有；这里兜手动入口
    // 与「钩子关闸前刚好起了一个」的窄窗口。
    if let Some(reason) = crate::pi_rpc_runtime::live_pi_session_block_reason() {
        let _ = std::fs::remove_dir_all(&temp_bundle);
        return Err(reason);
    }

    emit_progress(app, "install", "copying pi runtime to ~/.jishu-agent");
    // 每次尝试前清空预热池（保留焦点记忆）：池里的 pi 进程跑在
    // `bin\node.exe` 上，不清就复制必败。
    let output = match with_install_retries(
        INSTALL_ATTEMPTS,
        INSTALL_RETRY_DELAY,
        || crate::preconnect::drain("agent-runtime-install"),
        || crate::commands::agent_install::install_pi_bundle_from(&temp_bundle),
    )
    .await
    {
        Ok(msg) => msg,
        Err(e) => {
            let _ = std::fs::remove_dir_all(&temp_bundle);
            return Err(e);
        }
    };
    // 安装期间在途 spawn、躲过插池复查的预热进程跑的是旧代码——清掉，下面
    // 按记忆的焦点用新运行时重建。
    crate::preconnect::drain("agent-runtime-installed");
    let _ = std::fs::remove_dir_all(&temp_bundle);
    log::info!("[agent-runtime] {output}");

    // v0.9.5 需求11/需求5 的确保逻辑收编进安装序列（Ready 路径零动作——
    // 按需初始化语义；用户侧误删运行时由 pi 版本变更或手动安装兜底）。
    emit_progress(app, "extensions", "ensuring mcp entry & pi extensions");
    match crate::agent::jishu_self::JishuSelfAgent::ensure_native_mcp_entry().await {
        Ok(msg) => log::info!("[agent-runtime] {msg}"),
        Err(e) => log::warn!("[agent-runtime] MCP native entry ensure deferred: {e}"),
    }
    match crate::agent::jishu_self::JishuSelfAgent::ensure_pi_extensions_installed().await {
        Ok(outcome) => {
            if !outcome.installed.is_empty() {
                log::info!("[agent-runtime] pi extensions installed: {:?}", outcome.installed);
            }
            // 评审修复轮 R2：只要装上了包就同步——部分包失败不再让装成了的
            // 那几个跳过注册同步。
            crate::agent::jishu_self::JishuSelfAgent::apply_install_outcome(&outcome);
        }
        Err(e) => log::warn!("[agent-runtime] pi extensions install deferred: {e}"),
    }

    // 需求8 修复A：安装完成后 heal 一次（老 zip 重装场景兜底；A1 修复后的
    // 新 zip 无坏链时 fixed=0），healed 随记录落盘（Ready 路径不再重复）。
    let healed = match record_path
        .parent()
        .ok_or_else(|| "record path has no parent".to_string())
        .and_then(|dir| crate::commands::agent_install::heal_workspace_links(dir))
    {
        Ok(fixed) => {
            log::info!("[agent-runtime] workspace links healed after install: {fixed} fixed");
            true
        }
        Err(e) => {
            log::warn!("[agent-runtime] workspace link heal deferred: {e}");
            false
        }
    };
    write_record(record_path, healed)?;
    // 需求9 #7：安装完成后立即重探 agent 健康——安装窗口内（packages 已
    // rename 进 backup、复制未完）前端 AgentProvider 的 probe 可能把
    // installed=false 写进缓存且此后无人刷新（0.9.6→0.9.7 卸载重装后恒显
    // 「未安装」、重启才恢复的竞态）。主动刷新消除缓存竞态。
    if let Some(state) = app.try_state::<std::sync::Mutex<crate::AppState>>() {
        if let Ok(registry) = crate::with_app_state(&state, |s| s.registry.clone()) {
            let registry_for_probe = registry.clone();
            let _ = tauri::async_runtime::spawn_blocking(move || {
                registry_for_probe.refresh_health_blocking()
            })
            .await;
            log::info!("[agent-runtime] post-install agent health refreshed");
            // 需求8 装包后反馈：预热池按记忆的焦点项目重建（安装期间清空了）。
            crate::preconnect::on_settings_changed(&registry);
        }
    }
    Ok(AgentRuntimeState::Mismatch {
        // 完成态经状态命令查询即 Ready；此处返回旧记录供调用方判断「刚装完」。
        recorded: None,
    })
}

/// 当前状态推导（T4 `agent_runtime_status` 与前端横幅共用口径）。
pub(crate) fn current_state() -> AgentRuntimeState {
    let record = runtime_record_path().and_then(|p| read_record(&p));
    let recorded = record.as_ref().map(|r| r.version.clone());
    if INIT_IN_PROGRESS.load(Ordering::SeqCst) {
        return AgentRuntimeState::InitRunning { recorded };
    }
    if record.as_ref().is_some_and(runtime_up_to_date) {
        AgentRuntimeState::Ready
    } else {
        AgentRuntimeState::Mismatch { recorded }
    }
}

/// 手动安装链路共用入口（环境检测页「高级检测」与 `--install-agent` CLI）：
/// zip 解压到临时目录后走同一 `install_pi_bundle_from`（P0-2 附带修复——
/// 原 `install_internal_jishu_agent` 硬编码散目录，resources 单 zip 化后必然
/// 报「bundled pi-bundle not found」）。
pub(crate) fn extract_bundled_runtime_for_manual_install(
    app: &tauri::AppHandle,
) -> Result<PathBuf, String> {
    use tauri::Manager;
    let resource_dir = app
        .path()
        .resource_dir()
        .map_err(|e| format!("resolve resource dir: {e}"))?;
    let zip_path = bundled_runtime_zip(&resource_dir)?;
    // 需求8 装包后反馈：这条链路装完也要写带指纹的记录，先把指纹算出来。
    cache_fingerprint_for_zip(&zip_path);
    extract_zip_to_temp(&zip_path)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn read_recorded_version(record_path: &Path) -> Option<String> {
        read_record(record_path).map(|r| r.version)
    }

    #[test]
    fn record_roundtrip_and_missing_file() {
        let dir =
            std::env::temp_dir().join(format!("jishu-runtime-record-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let record = dir.join("nested").join("agent-runtime.json");
        assert_eq!(read_recorded_version(&record), None);
        let expected = crate::agent::jishu_self::PI_AGENT_VERSION;
        write_record(&record, false).unwrap();
        assert_eq!(read_recorded_version(&record).as_deref(), Some(expected));
        // 需求8 修复A：healed 标志 round-trip + 旧格式（无 healed）兼容读取。
        write_record(&record, true).unwrap();
        let body = std::fs::read_to_string(&record).unwrap();
        assert!(body.contains("\"healed\": true"), "healed 应落盘: {body}");
        // 需求8 装包后反馈：指纹字段随记录落盘（测试进程没算过指纹 → null）。
        let parsed = read_record(&record).unwrap();
        assert!(body.contains("\"fingerprint\""), "fingerprint 键应落盘: {body}");
        assert!(parsed.fingerprint.is_none());
        let legacy =
            serde_json::to_string_pretty(&serde_json::json!({"version": expected})).unwrap();
        std::fs::write(&record, legacy).unwrap();
        assert_eq!(
            read_recorded_version(&record).as_deref(),
            Some(expected),
            "旧格式记录（无 healed 字段）应正常读出版本"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 需求8 装包后反馈：指纹只看内容（条目名 / 大小 / CRC），不看时间戳——
    /// pack-pi 每次构建都重压 zip，同内容的两份 zip 指纹必须相同；内容变了才变；
    /// 不是 zip 的文件算不出指纹。
    #[test]
    fn runtime_fingerprint_tracks_content_not_timestamps() {
        let dir = std::env::temp_dir().join(format!("jishu-fp-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let make = |name: &str, second: &[u8]| {
            let path = dir.join(name);
            let file = std::fs::File::create(&path).unwrap();
            let mut writer = zip::ZipWriter::new(file);
            let options: zip::write::SimpleFileOptions = Default::default();
            writer.start_file("packages/coding-agent/package.json", options).unwrap();
            std::io::Write::write_all(&mut writer, b"{}").unwrap();
            writer.start_file("bin/node.exe", options).unwrap();
            std::io::Write::write_all(&mut writer, second).unwrap();
            writer.finish().unwrap();
            path
        };
        let a = make("a.zip", b"node-a");
        let b = make("b.zip", b"node-a");
        let c = make("c.zip", b"node-b");
        let (fa, fb, fc) = (
            runtime_fingerprint(&a),
            runtime_fingerprint(&b),
            runtime_fingerprint(&c),
        );
        assert_eq!(fa, fb, "同内容的 zip 指纹应相同");
        assert_ne!(fa, fc, "内容变了指纹应变");
        let plain = dir.join("plain.txt");
        std::fs::write(&plain, b"not a zip").unwrap();
        assert_eq!(runtime_fingerprint(&plain), None);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 需求8 装包后反馈：记录与当前运行时包是否一致——版本与指纹都对才算一致；
    /// 旧记录没有指纹、而当前指纹已知 → 不一致（重装一次把坏包修好）；指纹
    /// 未知（开发态没有资源 zip）→ 只比版本。
    #[test]
    fn up_to_date_requires_version_and_fingerprint() {
        let version = || crate::agent::jishu_self::PI_AGENT_VERSION.to_string();
        let rec = |version: String, fingerprint: Option<u64>| RuntimeRecord {
            version,
            healed: true,
            fingerprint,
        };
        // 指纹未知：只比版本
        assert!(runtime_up_to_date_with(&rec(version(), None), None));
        assert!(!runtime_up_to_date_with(&rec("1.0.0".into(), None), None));
        // 指纹已知：旧记录无指纹 → 不一致；对上才一致
        assert!(!runtime_up_to_date_with(&rec(version(), None), Some(7)));
        assert!(runtime_up_to_date_with(&rec(version(), Some(7)), Some(7)));
        assert!(!runtime_up_to_date_with(&rec(version(), Some(8)), Some(7)));
        assert!(!runtime_up_to_date_with(&rec("1.0.0".into(), Some(7)), Some(7)));
    }

    #[test]
    fn corrupt_record_reads_as_none() {
        let dir =
            std::env::temp_dir().join(format!("jishu-runtime-record-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let record = dir.join("agent-runtime.json");
        std::fs::write(&record, "not json").unwrap();
        assert_eq!(read_recorded_version(&record), None);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 构造一个含穿越条目的 zip，extract 必须整体拒绝（zip-slip 防护）。
    #[test]
    fn extract_rejects_zip_slip() {
        let dir = std::env::temp_dir().join(format!("jishu-zipslip-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let zip_path = dir.join("evil.zip");
        {
            let file = std::fs::File::create(&zip_path).unwrap();
            let mut writer = zip::ZipWriter::new(file);
            let options: zip::write::SimpleFileOptions = Default::default();
            writer.start_file("../escape.txt", options).unwrap();
            std::io::Write::write_all(&mut writer, b"evil").unwrap();
            writer.finish().unwrap();
        }
        let err = extract_zip_to_temp(&zip_path).unwrap_err();
        assert!(err.contains("escapes"), "unexpected error: {err}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 正常 zip：解压出目录结构 + 文件内容正确。
    #[test]
    fn extract_writes_entries() {
        let dir = std::env::temp_dir().join(format!("jishu-zipok-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let zip_path = dir.join("good.zip");
        {
            let file = std::fs::File::create(&zip_path).unwrap();
            let mut writer = zip::ZipWriter::new(file);
            let options: zip::write::SimpleFileOptions = Default::default();
            writer
                .start_file("packages/coding-agent/dist/cli.js", options)
                .unwrap();
            std::io::Write::write_all(&mut writer, b"console.log(1)").unwrap();
            writer.start_file("bin/node.exe", options).unwrap();
            std::io::Write::write_all(&mut writer, b"bin").unwrap();
            writer.finish().unwrap();
        }
        let out = extract_zip_to_temp(&zip_path).unwrap();
        assert_eq!(
            std::fs::read(out.join("packages/coding-agent/dist/cli.js")).unwrap(),
            b"console.log(1)"
        );
        assert!(out.join("bin/node.exe").is_file());
        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_dir_all(&out);
    }

    // ── v0.10.0 需求8 装包后反馈（CF-4 / CF-5 / CF-10，见需求8 tests/06 §四）──

    /// 全局标志类用例串行（闸门标志是进程级的）。
    fn lock_globals() -> std::sync::MutexGuard<'static, ()> {
        crate::agent::manifest::env_test_lock()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
    }

    /// CF-4：复制重试——前两次失败、第三次成功，且每次尝试前都清一次预热池；
    /// 三次全败返回最后一次的错误。
    #[test]
    fn install_retries_until_success() {
        let mut calls = 0;
        let outcome = tauri::async_runtime::block_on(with_install_retries(
            3,
            std::time::Duration::ZERO,
            || {},
            || {
                calls += 1;
                if calls < 3 {
                    Err(format!("locked ({calls})"))
                } else {
                    Ok("installed".to_string())
                }
            },
        ));
        assert_eq!(outcome.as_deref(), Ok("installed"));
        assert_eq!(calls, 3);

        let mut calls = 0;
        let mut drains = 0;
        let outcome = tauri::async_runtime::block_on(with_install_retries(
            3,
            std::time::Duration::ZERO,
            || drains += 1,
            || {
                calls += 1;
                Err(format!("locked ({calls})"))
            },
        ));
        assert_eq!(outcome.unwrap_err(), "locked (3)");
        assert_eq!((calls, drains), (3, 3), "每次尝试前都清一次池");
    }

    /// CF-5：闸门——没关闸时等待立即返回；关闸后等待任务不返回；开闸后立刻返回。
    #[test]
    fn spawn_gate_blocks_then_releases() {
        let _globals = lock_globals();
        tauri::async_runtime::block_on(async {
            assert!(!pi_spawn_blocked());
            tokio::time::timeout(
                std::time::Duration::from_millis(500),
                wait_pi_spawn_allowed(),
            )
            .await
            .expect("闸门没关时等待应立即返回");

            let gate = StartupGateGuard::arm();
            assert!(pi_spawn_blocked());
            let mut waiter = tauri::async_runtime::spawn(async {
                wait_pi_spawn_allowed().await;
                "released"
            });
            assert!(
                tokio::time::timeout(std::time::Duration::from_millis(300), &mut waiter)
                    .await
                    .is_err(),
                "关闸期间等待任务不应返回"
            );

            drop(gate);
            assert!(!pi_spawn_blocked());
            let released = tokio::time::timeout(std::time::Duration::from_secs(2), waiter)
                .await
                .expect("开闸后等待任务应立刻返回")
                .unwrap();
            assert_eq!(released, "released");
        });
    }

    /// CF-10：状态查询带最近一次失败原因；清掉后为 null。
    #[test]
    fn status_reports_last_error() {
        let _globals = lock_globals();
        test_hooks::set_last_error(Some("disk full".to_string()));
        let status = crate::commands::agent_install::agent_runtime_status().unwrap();
        assert_eq!(status["last_error"], "disk full");
        assert!(status["expected"].is_string());

        test_hooks::set_last_error(None);
        let status = crate::commands::agent_install::agent_runtime_status().unwrap();
        assert!(status["last_error"].is_null());
    }
}
