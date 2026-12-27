//! 删除安全基线（v0.10.3 需求32）：**递归删除只走这一个入口**——范围 / 阈值 / 去向 / 审计。
//!
//! 用户原话（2026-12-26）：「两个根子要修，这没问题，但是你的结论不对，你不应该基于我现在目录情况去设计逻辑，
//! 你应该设计成通用的安全基线：1、比如删除阈值（删除文件到多少量级：数量、大小）拦截 2、比如删除权限范围，
//! 只能删除自己项目目录的内容，不能删除 链接 / junction 的内容 3、比如删除默认删除到回收站」。
//!
//! 事件经过：2026-12-26 22:16 任务完成时引擎清理工作树，`git worktree remove` 穿过了工作树里的 develop 目录联接，
//! 把仓库根 develop 链接的真身目录（用户的资料库，26,405 个文件）清空；此前每次任务完成后主检出 node_modules
//! 被清空也是同一机制（工作树里的 node_modules 联接）。这里的规矩不针对任何当前目录——任何删除都按同一套判。
//!
//! 四条：
//! - **范围**：每个路径 canonicalize（解析到真实路径）之后必须落在调用方**显式声明**的允许根里；根之外、`..`、
//!   相对路径、UNC / 跨盘、路径本身或根本身是链接，一律拒绝；遍历目录树用 symlink_metadata 识别链接（符号链接 /
//!   目录联接），**只删链接本身、绝不进入目标**；不允许「没给根」的调用。
//! - **阈值**：删前干算文件数 / 字节数 / 深度，超过阈值（设置里可改，默认 5000 个文件 / 512 MiB / 深 64，代定）
//!   转人工审核档：自动路径写时间线等你确认、不删；用户路径确认后再来（`review_confirmed`）。根之外的路径视为
//!   超限，直接拒绝。
//! - **去向**：默认删到回收站——Windows 用 IFileOperation（FOF_ALLOWUNDO | FOFX_RECYCLEONDELETE，跨卷可用；回收站
//!   收不了的一律拦下来改走 hub trash，绝不悄悄永久删）；回收站不可用时移到 hub 数据目录的 `trash/<日期>/`
//!   保留 14 天（启动时清理过期）；永久删除只允许显式 opt-in 且过了阈值检查。
//! - **审计**：每次删除记一行日志（路径、条目数、字节数、去向、发起方、耗时）；任务内发起的再经
//!   [`set_observer`] 登记的观察者记一条时间线事件（指挥台装的那座桥）。
//!
//! 测试里回收站一律关着（`cfg(test)` 下 [`recycle_bin_available`] 恒 false），所有用例走 trash 退化——
//! 不往用户的回收站里放东西；真回收站那条用例 `#[ignore]`，集中测试时手动跑。
//!
//! scripts 侧同一套规矩的封装在 `scripts/lib/safe-delete.mjs`；读源码守卫（`src-tauri/tests/safe_delete_guard.rs`
//! 与 `scripts/guard/checks/unsafe-delete.mjs`）钉住「除了这个文件没人直接递归删」。

use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Instant, SystemTime};

use serde::{Deserialize, Serialize};

pub(crate) const LOG_TAG: &str = "[safe-delete]";

/// 阈值默认值（代定：决策清单 E(需求32)-1）：单次超过 5000 个文件或 512 MiB 转人工审核。
pub const DEFAULT_MAX_FILES: u64 = 5000;
pub const DEFAULT_MAX_BYTES: u64 = 512 * 1024 * 1024;
/// 目录深度上限（防病态目录树；工作树里 node_modules 这种也远不到）。
pub const DEFAULT_MAX_DEPTH: u32 = 64;
/// hub trash 保留天数（代定 E(需求32)-2）。
pub const DEFAULT_TRASH_KEEP_DAYS: u32 = 14;
/// 干算最多数到这么多条就停（数字按「≥」报）：防删一棵病态大树卡在数数上。
const MEASURE_ENTRY_CAP: u64 = 200_000;
/// 阈值可调的上限：设置里写多大都不认超过这个（防把阈值设成「等于没有」）。
pub const MAX_ADJUSTABLE_FILES: u64 = 5_000_000;
pub const MAX_ADJUSTABLE_BYTES: u64 = 1024 * 1024 * 1024 * 1024;
pub const MAX_ADJUSTABLE_DEPTH: u32 = 256;
pub const MAX_ADJUSTABLE_KEEP_DAYS: u32 = 365;

// ─── 发起方 ─────────────────────────────────────────────────────────────────

/// 谁发起的删除——审计里「发起方」那一列。
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Who {
    /// 任务指挥台（收场清树这类）：带任务号 / 步骤号，审计再记一条时间线事件。
    Task,
    /// 用户在界面上点的（工作树「清理」「停用并清理」、卸载插件……）。
    User,
    /// 仓库脚本（`scripts/lib/safe-delete.mjs` 的调用方——脚本走 .mjs 封装，Rust 侧这个变体留给审计枚举完整）。
    #[cfg_attr(not(test), allow(dead_code))]
    Script,
    /// 系统自己的（启动清过期 trash、安装回滚）。
    System,
}

impl Who {
    pub fn as_str(self) -> &'static str {
        match self {
            Who::Task => "任务",
            Who::User => "用户",
            Who::Script => "脚本",
            Who::System => "系统",
        }
    }
}

/// 发起方：谁、叫什么（任务号 / 步骤号 / 命令名 / 脚本名），写进审计与时间线。
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct DeleteOrigin {
    pub who: Who,
    /// 一句话：做什么用的删除（「收场清树」「工作树清理」「e2e 清池」）。
    pub label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub task_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub step_id: Option<String>,
}

impl DeleteOrigin {
    pub fn task(task_id: &str, step_id: Option<&str>, label: &str) -> Self {
        Self {
            who: Who::Task,
            label: label.to_string(),
            task_id: Some(task_id.to_string()),
            step_id: step_id.map(str::to_string),
        }
    }
    pub fn user(label: &str) -> Self {
        Self {
            who: Who::User,
            label: label.to_string(),
            task_id: None,
            step_id: None,
        }
    }
    #[cfg_attr(not(test), allow(dead_code))]
    pub fn script(label: &str) -> Self {
        Self {
            who: Who::Script,
            label: label.to_string(),
            task_id: None,
            step_id: None,
        }
    }
    pub fn system(label: &str) -> Self {
        Self {
            who: Who::System,
            label: label.to_string(),
            task_id: None,
            step_id: None,
        }
    }
    /// 审计 / 时间线里的「发起方」：`任务 ab12（步骤 3）· 收场清树`。
    pub fn describe(&self) -> String {
        let mut text = self.who.as_str().to_string();
        if let Some(task) = &self.task_id {
            text.push(' ');
            text.push_str(task);
            if let Some(step) = &self.step_id {
                text.push_str(&format!("（步骤 {step}）"));
            }
        }
        text.push_str(" · ");
        text.push_str(&self.label);
        text
    }
}

// ─── 阈值与设置 ─────────────────────────────────────────────────────────────

/// 阈值：单次删除的文件数 / 字节数 / 深度上限，超过转人工审核。
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub struct DeleteLimits {
    pub max_files: u64,
    pub max_bytes: u64,
    pub max_depth: u32,
}

impl Default for DeleteLimits {
    fn default() -> Self {
        Self {
            max_files: DEFAULT_MAX_FILES,
            max_bytes: DEFAULT_MAX_BYTES,
            max_depth: DEFAULT_MAX_DEPTH,
        }
    }
}

impl DeleteLimits {
    /// 从 hub 设置读（`state.json` 的 `safe_delete` 一项；没写 / 读不出来都用默认值——删除是安全动作，
    /// 读不到设置时按最保守的默认值放行，不因为设置文件坏了就把删除整个卡死，但也不放宽）。
    pub fn from_settings() -> Self {
        let settings = load_settings().unwrap_or_default();
        settings.limits()
    }
    /// 超了哪一项（中文一句）；没超 → None。
    pub fn exceeded_by(&self, run: &DryRun) -> Option<String> {
        let mut over = Vec::new();
        // 没数完按超阈值处理（评审 D-33-1）：截断多半是文件早就爆表，但极端形状（20 万个
        // 目录 / 链接、文件没到阈值）会让截断的数字样样不超——「超阈值转人工」不能留这个口。
        if run.truncated {
            over.push(format!(
                "条目超过 {} 个没数完（按超阈值处理）",
                MEASURE_ENTRY_CAP
            ));
        }
        if run.files > self.max_files {
            over.push(format!("文件 {} > {}", run.files, self.max_files));
        }
        if run.bytes > self.max_bytes {
            over.push(format!("大小 {} > {}", format_bytes(run.bytes), format_bytes(self.max_bytes)));
        }
        if run.depth > self.max_depth {
            over.push(format!("深度 {} > {}", run.depth, self.max_depth));
        }
        if over.is_empty() {
            None
        } else {
            Some(over.join("、"))
        }
    }
}

/// 设置里的那一项（`state.json` → `safe_delete`）：每项 None = 默认值。
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SafeDeleteSettings {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_files: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_bytes: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_depth: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub trash_keep_days: Option<u32>,
}

impl SafeDeleteSettings {
    pub fn limits(&self) -> DeleteLimits {
        DeleteLimits {
            max_files: self.max_files.unwrap_or(DEFAULT_MAX_FILES),
            max_bytes: self.max_bytes.unwrap_or(DEFAULT_MAX_BYTES),
            max_depth: self.max_depth.unwrap_or(DEFAULT_MAX_DEPTH),
        }
    }
    pub fn keep_days(&self) -> u32 {
        self.trash_keep_days.unwrap_or(DEFAULT_TRASH_KEEP_DAYS)
    }
    /// 设置写盘前的校验：有值就得在可调范围内（0 和「等于没有」的天文数字都不认）。
    pub fn validate(&self) -> Result<(), String> {
        let pair = |name: &str, v: Option<u64>, max: u64| match v {
            Some(v) if v == 0 || v > max => Err(format!("{name} 要在 1 ~ {max} 之间")),
            _ => Ok(()),
        };
        pair("文件数阈值", self.max_files, MAX_ADJUSTABLE_FILES)?;
        pair("大小阈值（字节）", self.max_bytes, MAX_ADJUSTABLE_BYTES)?;
        if let Some(d) = self.max_depth {
            if d == 0 || d > MAX_ADJUSTABLE_DEPTH {
                return Err(format!("深度阈值要在 1 ~ {MAX_ADJUSTABLE_DEPTH} 之间"));
            }
        }
        if let Some(d) = self.trash_keep_days {
            if d == 0 || d > MAX_ADJUSTABLE_KEEP_DAYS {
                return Err(format!("保留天数要在 1 ~ {MAX_ADJUSTABLE_KEEP_DAYS} 之间"));
            }
        }
        Ok(())
    }
}

/// 读设置；`state.json` 读不出来（坏了 / 被占着）按默认值——这里只读不写，不替用户改文件。
pub fn load_settings() -> Result<SafeDeleteSettings, String> {
    #[cfg(test)]
    {
        // 测试不读用户真实的 state.json：要么用例设了，要么默认值
        static TEST_SETTINGS: Mutex<Option<SafeDeleteSettings>> = Mutex::new(None);
        return Ok(TEST_SETTINGS
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .unwrap_or_default());
    }
    #[cfg(not(test))]
    {
        crate::hub::load_state()
            .map(|state| state.safe_delete.unwrap_or_default())
            .map_err(|e| e.to_string())
    }
}

/// 写设置（经 hub 的读-改-写入口，和别的设置一样串行）。
pub fn save_settings(settings: SafeDeleteSettings) -> Result<(), String> {
    settings.validate()?;
    crate::hub::update_state(|state| state.safe_delete = Some(settings)).map_err(|e| e.to_string())
}

// ─── 选项 / 干算 / 结果 ─────────────────────────────────────────────────────

/// 去向：默认回收站；永久删除要显式 opt-in（且照样子阈值检查）。
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Destination {
    #[default]
    RecycleBin,
    Permanent,
}

/// 一次删除的选项。根必须给——没有「没给根」的调用。根自己持有（能原样带进阻塞线程池）。
#[derive(Clone, Debug)]
pub struct DeleteOptions {
    /// 允许根（绝对路径；每个都会 canonicalize）：路径解析后的真实位置必须落在其中一个里面。
    pub roots: Vec<PathBuf>,
    pub origin: DeleteOrigin,
    pub destination: Destination,
    /// None = 读设置（默认值）。
    pub limits: Option<DeleteLimits>,
    /// 超阈值但调用方已经拿到用户的确认（界面上的「仍然清理」）；自动路径永远是 false。
    pub review_confirmed: bool,
    /// 测试用：把 hub 回收目录指到别处（验「回收目录建不出来时原件不动」）；生产恒 None。
    #[cfg(test)]
    pub trash_root: Option<PathBuf>,
}

impl DeleteOptions {
    pub fn new(roots: &[PathBuf], origin: DeleteOrigin) -> Self {
        Self {
            roots: roots.to_vec(),
            origin,
            destination: Destination::RecycleBin,
            limits: None,
            review_confirmed: false,
            #[cfg(test)]
            trash_root: None,
        }
    }
    #[cfg(test)]
    pub fn trash_root(mut self, dir: PathBuf) -> Self {
        self.trash_root = Some(dir);
        self
    }
    pub fn permanent(mut self) -> Self {
        self.destination = Destination::Permanent;
        self
    }
    pub fn limits(mut self, limits: DeleteLimits) -> Self {
        self.limits = Some(limits);
        self
    }
    #[cfg_attr(not(test), allow(dead_code))]
    pub fn confirmed(mut self) -> Self {
        self.review_confirmed = true;
        self
    }
}

/// 干算结果：这棵树有多少东西。链接只计数、不计字节、不进入。
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
pub struct DryRun {
    pub path: PathBuf,
    pub files: u64,
    pub bytes: u64,
    pub dirs: u64,
    pub links: u64,
    pub depth: u32,
    /// 读不出来的条目数（> 0 时删除多半也会失败，如实带出去）。
    pub unreadable: u32,
    /// 数到上限停了：数字是下限（「≥」）。
    pub truncated: bool,
}

impl DryRun {
    pub fn summary(&self) -> String {
        let ge = if self.truncated { "≥" } else { "" };
        let mut text = format!(
            "{ge}{} 个文件 / {ge}{}",
            self.files,
            format_bytes(self.bytes)
        );
        if self.links > 0 {
            text.push_str(&format!("（链接 {}）", self.links));
        }
        text
    }
}

/// 实际去了哪。
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum WentTo {
    RecycleBin,
    Trash,
    Permanent,
}

impl WentTo {
    pub fn as_str(self) -> &'static str {
        match self {
            WentTo::RecycleBin => "回收站",
            WentTo::Trash => "hub 回收目录",
            WentTo::Permanent => "永久删除",
        }
    }
}

/// 删成了的回执。
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Receipt {
    pub run: DryRun,
    pub went_to: WentTo,
    /// 走 hub trash 时的落点（回收站 / 永久删除 → None）。
    pub trash_path: Option<PathBuf>,
    pub elapsed_ms: u128,
}

/// 超阈值：转人工审核，没删。
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Review {
    pub run: DryRun,
    pub limits: DeleteLimits,
    pub files: u64,
    pub bytes: u64,
}

impl Review {
    /// 一句话（时间线 / 界面都用它）。
    pub fn describe(&self) -> String {
        let over = self.limits.exceeded_by(&self.run).unwrap_or_default();
        format!(
            "{} 有 {}，超过删除阈值（{}）；没有自动删，要删请确认后手动清理",
            self.run.path.display(),
            self.run.summary(),
            over
        )
    }
}

/// 拒绝的原因（机器可读；说明文字另给）。
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Reason {
    /// 一个根都没给。
    NoRoots,
    RootNotAbsolute,
    /// 根目录此刻不存在。
    RootMissing,
    /// 根本身就是链接（目录联接 / 符号链接）。
    RootIsLink,
    /// 根太宽：盘符根、用户主目录。
    RootTooBroad,
    RelativePath,
    ParentDir,
    UncPath,
    /// 要删的路径本身是链接。
    IsLink,
    OutsideRoots,
    /// 读不了（干算或删除时报错）。
    Unreadable,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Rejection {
    pub path: PathBuf,
    pub reason: Reason,
    pub detail: String,
}

impl Rejection {
    pub fn new(path: &Path, reason: Reason, detail: impl Into<String>) -> Self {
        Self {
            path: path.to_path_buf(),
            reason,
            detail: detail.into(),
        }
    }
    pub fn describe(&self) -> String {
        format!("{}：{}", self.path.display(), self.detail)
    }
}

/// 一次调用的结果。
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Outcome {
    /// 本来就不在：不算错，也不记「删了」。
    NotFound,
    Deleted(Receipt),
    NeedsReview(Review),
    Rejected(Rejection),
}

impl Outcome {
    #[cfg_attr(not(test), allow(dead_code))]
    pub fn receipt(&self) -> Option<&Receipt> {
        match self {
            Outcome::Deleted(r) => Some(r),
            _ => None,
        }
    }
    pub fn describe(&self) -> String {
        match self {
            Outcome::NotFound => "本来就不在，不用删".to_string(),
            Outcome::Deleted(r) => format!(
                "已删 {}：{} → {}",
                r.run.path.display(),
                r.run.summary(),
                r.went_to.as_str()
            ),
            Outcome::NeedsReview(r) => r.describe(),
            Outcome::Rejected(r) => format!("拒绝删除 {}", r.describe()),
        }
    }
}

// ─── 审计 ───────────────────────────────────────────────────────────────────

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum AuditResult {
    Deleted,
    NeedsReview,
    Rejected,
    NotFound,
}

/// 每次调用一条（删没删成都记）：日志一行 + 观察者（任务内 → 时间线）。
#[derive(Clone, Debug, Serialize)]
pub struct AuditRecord {
    pub at_ms: i64,
    pub path: PathBuf,
    pub result: AuditResult,
    pub files: Option<u64>,
    pub bytes: Option<u64>,
    pub links: Option<u64>,
    pub depth: Option<u32>,
    pub went_to: Option<WentTo>,
    pub trash_path: Option<PathBuf>,
    pub who: Who,
    pub origin: String,
    pub task_id: Option<String>,
    pub step_id: Option<String>,
    pub elapsed_ms: u128,
    pub detail: String,
    /// 这一次按哪套阈值判的（显式声明过的和设置里的都记下来）。
    pub limits: DeleteLimits,
}

type Observer = Arc<dyn Fn(&AuditRecord) + Send + Sync>;

static OBSERVER: OnceLock<Mutex<Option<Observer>>> = OnceLock::new();

/// 登记审计观察者（指挥台启动时装：任务内发起的删除 → 时间线事件）。只有一座，后装的替换先装的。
pub fn set_observer(observer: Observer) {
    let _ = OBSERVER.set(Mutex::new(None));
    if let Some(slot) = OBSERVER.get() {
        *slot.lock().unwrap_or_else(|e| e.into_inner()) = Some(observer);
    }
}

fn notify(record: &AuditRecord) {
    let Some(slot) = OBSERVER.get() else { return };
    let observer = slot.lock().unwrap_or_else(|e| e.into_inner()).clone();
    if let Some(observer) = observer {
        observer(record);
    }
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

// ─── 入口 ───────────────────────────────────────────────────────────────────

/// 删一个路径：范围 → 干算 / 阈值 → 去向 → 审计。同步的 IO（回收站 / 移动都在本线程做），
/// 异步调用方放到阻塞线程池上跑（`tauri::async_runtime::spawn_blocking`）。
pub fn delete(path: &Path, opts: &DeleteOptions) -> Outcome {
    let started = Instant::now();
    let limits = opts.limits.unwrap_or_else(DeleteLimits::from_settings);
    let mut outcome = match check_scope(path, &opts.roots) {
        Err(rejection) => Outcome::Rejected(rejection),
        Ok(None) => Outcome::NotFound,
        Ok(Some(real)) => match measure(&real, limits) {
            Err(e) => Outcome::Rejected(Rejection::new(path, Reason::Unreadable, format!("数不出来：{e}"))),
            Ok(run) => match limits.exceeded_by(&run) {
                Some(_) if !opts.review_confirmed => Outcome::NeedsReview(Review {
                    files: run.files,
                    bytes: run.bytes,
                    limits,
                    run,
                }),
                _ => match perform(&real, opts.destination, path, trash_root_for(opts)) {
                    Ok((went_to, trash_path)) => Outcome::Deleted(Receipt {
                        run,
                        went_to,
                        trash_path,
                        elapsed_ms: 0,
                    }),
                    Err(e) => Outcome::Rejected(Rejection::new(path, Reason::Unreadable, format!("没删掉：{e}"))),
                },
            },
        },
    };
    if let Outcome::Deleted(receipt) = &mut outcome {
        receipt.elapsed_ms = started.elapsed().as_millis();
    }
    let record = AuditRecord::from_outcome(path, &outcome, &opts.origin, limits, started.elapsed().as_millis());
    match record.result {
        AuditResult::Deleted => log::info!(
            "{LOG_TAG} {}（{}，{} ms）",
            outcome.describe(),
            opts.origin.describe(),
            record.elapsed_ms
        ),
        AuditResult::NeedsReview => log::warn!(
            "{LOG_TAG} 超阈值没删：{}（{}）",
            outcome.describe(),
            opts.origin.describe()
        ),
        AuditResult::Rejected => log::warn!(
            "{LOG_TAG} 拒绝：{}（{}）",
            outcome.describe(),
            opts.origin.describe()
        ),
        AuditResult::NotFound => log::info!(
            "{LOG_TAG} {}（{}）",
            outcome.describe(),
            opts.origin.describe()
        ),
    }
    notify(&record);
    outcome
}

/// 「我自己根下的一个子目录（或文件），删掉」——最常见的一种：根给调用方自己的目录（agent 目录 / 插件根 /
/// 技能根……），去向回收站。`Ok(None)` = 本来就不在；`Err` = 超阈值 / 越界 / 没删掉的一句说明（拒绝原因原样带上）。
pub fn remove_under(path: &Path, roots: &[PathBuf], origin: DeleteOrigin) -> Result<Option<Receipt>, String> {
    match delete(path, &DeleteOptions::new(roots, origin)) {
        Outcome::NotFound => Ok(None),
        Outcome::Deleted(receipt) => Ok(Some(receipt)),
        Outcome::NeedsReview(review) => Err(review.describe()),
        Outcome::Rejected(rejection) => Err(rejection.describe()),
    }
}

/// 同上，但永久删除——**显式 opt-in，只给 hub 自己可再生的目录用**（安装器的临时暂存、运行时的 node_modules
/// 这种从随包 zip 整份重装的东西），且照样过阈值检查：调用方把阈值一并显式写出来（审计里记）。
pub fn remove_under_permanently(
    path: &Path,
    roots: &[PathBuf],
    limits: DeleteLimits,
    origin: DeleteOrigin,
) -> Result<Option<Receipt>, String> {
    match delete(path, &DeleteOptions::new(roots, origin).permanent().limits(limits)) {
        Outcome::NotFound => Ok(None),
        Outcome::Deleted(receipt) => Ok(Some(receipt)),
        Outcome::NeedsReview(review) => Err(review.describe()),
        Outcome::Rejected(rejection) => Err(rejection.describe()),
    }
}

impl AuditRecord {
    fn from_outcome(
        path: &Path,
        outcome: &Outcome,
        origin: &DeleteOrigin,
        limits: DeleteLimits,
        elapsed_ms: u128,
    ) -> Self {
        let (result, run, went_to, trash_path, detail) = match outcome {
            Outcome::NotFound => (AuditResult::NotFound, None, None, None, String::from("本来就不在")),
            Outcome::Deleted(r) => (
                AuditResult::Deleted,
                Some(&r.run),
                Some(r.went_to),
                r.trash_path.clone(),
                format!("→ {}", r.went_to.as_str()),
            ),
            Outcome::NeedsReview(r) => (AuditResult::NeedsReview, Some(&r.run), None, None, r.describe()),
            Outcome::Rejected(r) => (AuditResult::Rejected, None, None, None, r.describe()),
        };
        Self {
            at_ms: now_ms(),
            path: path.to_path_buf(),
            result,
            files: run.map(|r| r.files),
            bytes: run.map(|r| r.bytes),
            links: run.map(|r| r.links),
            depth: run.map(|r| r.depth),
            went_to,
            trash_path,
            who: origin.who,
            origin: origin.describe(),
            task_id: origin.task_id.clone(),
            step_id: origin.step_id.clone(),
            elapsed_ms,
            detail,
            limits,
        }
    }
}

// ─── 范围 ───────────────────────────────────────────────────────────────────

/// 范围检查：路径解析后的真实位置必须落在某个根里。Ok(None) = 本来就不在（不用删）。
fn check_scope(path: &Path, roots: &[PathBuf]) -> Result<Option<PathBuf>, Rejection> {
    if roots.is_empty() {
        return Err(Rejection::new(path, Reason::NoRoots, "没给允许根——删除必须声明只能删哪里的东西"));
    }
    for root in roots {
        if root.is_relative() {
            return Err(Rejection::new(path, Reason::RootNotAbsolute, format!("根 {} 不是绝对路径", root.display())));
        }
        if has_parent_dir(root) {
            return Err(Rejection::new(path, Reason::ParentDir, format!("根 {} 带 ..", root.display())));
        }
        if is_unc(root) {
            return Err(Rejection::new(path, Reason::UncPath, format!("根 {} 是 UNC 路径", root.display())));
        }
        // 根本身是链接：不认——根要指名真实位置（「链接根」一律拒绝）
        match std::fs::symlink_metadata(root) {
            Ok(meta) if meta.file_type().is_symlink() => {
                return Err(Rejection::new(path, Reason::RootIsLink, format!("根 {} 本身是链接", root.display())));
            }
            Ok(_) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                return Err(Rejection::new(path, Reason::RootMissing, format!("根 {} 不存在", root.display())));
            }
            Err(e) => {
                return Err(Rejection::new(path, Reason::Unreadable, format!("根 {} 读不出来：{e}", root.display())));
            }
        }
        let real_root = std::fs::canonicalize(root)
            .map_err(|e| Rejection::new(path, Reason::Unreadable, format!("根 {} 解析不出来：{e}", root.display())))?;
        if real_root.ancestors().count() == 1 {
            return Err(Rejection::new(path, Reason::RootTooBroad, format!("根 {} 是整个盘", root.display())));
        }
        if let Some(home) = dirs::home_dir() {
            if let Ok(home) = std::fs::canonicalize(home) {
                if same_path(&real_root, &home) {
                    return Err(Rejection::new(path, Reason::RootTooBroad, format!("根 {} 是用户主目录——要指名到子目录", root.display())));
                }
            }
        }
    }
    if path.is_relative() {
        return Err(Rejection::new(path, Reason::RelativePath, "要删的是相对路径"));
    }
    if has_parent_dir(path) {
        return Err(Rejection::new(path, Reason::ParentDir, "路径里带 .."));
    }
    if is_unc(path) {
        return Err(Rejection::new(path, Reason::UncPath, "UNC 路径不删"));
    }
    match std::fs::symlink_metadata(path) {
        Ok(meta) if meta.file_type().is_symlink() => {
            return Err(Rejection::new(path, Reason::IsLink, "要删的路径本身是链接——只允许删链接指向的真实目录之外的东西；要删链接本身用 remove_link"));
        }
        Ok(_) => {}
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(Rejection::new(path, Reason::Unreadable, format!("读不出来：{e}"))),
    }
    let real = std::fs::canonicalize(path)
        .map_err(|e| Rejection::new(path, Reason::Unreadable, format!("解析不出真实位置：{e}")))?;
    let real_roots: Vec<PathBuf> = roots
        .iter()
        .filter_map(|r| std::fs::canonicalize(r).ok())
        .collect();
    if real_roots.iter().any(|root| real.starts_with(root)) {
        return Ok(Some(real));
    }
    Err(Rejection::new(
        path,
        Reason::OutsideRoots,
        format!(
            "真实位置 {} 不在允许的根里（{}）",
            real.display(),
            roots.iter().map(|r| r.display().to_string()).collect::<Vec<_>>().join("、")
        ),
    ))
}

fn has_parent_dir(path: &Path) -> bool {
    path.components().any(|c| matches!(c, Component::ParentDir))
}

fn is_unc(path: &Path) -> bool {
    use std::path::Prefix;
    matches!(
        path.components().next(),
        Some(Component::Prefix(p)) if matches!(p.kind(), Prefix::UNC(..) | Prefix::VerbatimUNC(..))
    )
}

fn same_path(a: &Path, b: &Path) -> bool {
    // 两边都是 canonicalize 出来的，按组件比（Windows 上大小写不敏感由 canonicalize 保证一致的形式）
    let norm = |p: &Path| -> Vec<String> {
        p.components()
            .map(|c| c.as_os_str().to_string_lossy().to_lowercase())
            .collect()
    };
    norm(a) == norm(b)
}

// ─── 干算 ───────────────────────────────────────────────────────────────────

/// 数一棵树：文件数 / 字节数 / 深度 / 链接数。链接只计数不进入。
pub fn measure(top: &Path, limits: DeleteLimits) -> std::io::Result<DryRun> {
    let mut run = DryRun {
        path: top.to_path_buf(),
        ..Default::default()
    };
    let meta = std::fs::symlink_metadata(top)?;
    if meta.file_type().is_symlink() {
        run.links = 1;
        return Ok(run);
    }
    if !meta.is_dir() {
        run.files = 1;
        run.bytes = meta.len();
        return Ok(run);
    }
    run.dirs = 1;
    let mut stack: Vec<(PathBuf, u32)> = vec![(top.to_path_buf(), 0)];
    let mut counted: u64 = 0;
    while let Some((dir, depth)) = stack.pop() {
        run.depth = run.depth.max(depth);
        let entries = match std::fs::read_dir(&dir) {
            Ok(entries) => entries,
            Err(_) => {
                run.unreadable += 1;
                continue;
            }
        };
        for entry in entries.flatten() {
            counted += 1;
            if counted > MEASURE_ENTRY_CAP {
                run.truncated = true;
                return Ok(run);
            }
            let path = entry.path();
            let meta = match std::fs::symlink_metadata(&path) {
                Ok(meta) => meta,
                Err(_) => {
                    run.unreadable += 1;
                    continue;
                }
            };
            let ft = meta.file_type();
            if ft.is_symlink() {
                run.links += 1;
            } else if ft.is_dir() {
                run.dirs += 1;
                if depth + 1 <= limits.max_depth {
                    stack.push((path, depth + 1));
                } else {
                    run.depth = run.depth.max(depth + 1);
                }
            } else {
                run.files += 1;
                run.bytes += meta.len();
            }
        }
    }
    Ok(run)
}

// ─── 去向 ───────────────────────────────────────────────────────────────────

/// 这一次往哪个回收目录放：设置项（测试用）优先，否则 hub 数据目录下的 trash/。
#[cfg(test)]
fn trash_root_for(opts: &DeleteOptions) -> PathBuf {
    opts.trash_root.clone().unwrap_or_else(trash_root)
}
#[cfg(not(test))]
fn trash_root_for(_opts: &DeleteOptions) -> PathBuf {
    trash_root()
}

fn perform(real: &Path, destination: Destination, original: &Path, trash: PathBuf) -> Result<(WentTo, Option<PathBuf>), String> {
    match destination {
        Destination::Permanent => {
            remove_tree(real).map_err(|e| format!("永久删除失败：{e}"))?;
            Ok((WentTo::Permanent, None))
        }
        Destination::RecycleBin => {
            // 先把树里的链接摘掉（只删链接本身）：回收站 / hub 回收目录里都不留指向外面的链接——
            // 树是整体移走的，链接会原样跟着走；留在回收站里的联接对谁都是隐患。
            strip_links(real).map_err(|e| format!("摘不掉树里的链接：{e}"))?;
            if recycle_bin_available() {
                // 给 shell 的是调用方原路径：canonicalize 出来的 \\?\ 形式 SHCreateItemFromParsingName 不认
                match recycle(original) {
                    Ok(()) => return Ok((WentTo::RecycleBin, None)),
                    Err(e) => log::warn!(
                        "{LOG_TAG} 回收站收不了 {}（{e}），改走 hub 回收目录",
                        real.display()
                    ),
                }
            }
            // 清单里记调用方给的原路径（人看得懂的那种），不记 canonicalize 出来的 \\?\ 形式
            move_to_trash(real, original, &trash).map(|p| (WentTo::Trash, Some(p)))
        }
    }
}

/// 测试里恒 false（不往用户回收站放东西）；`RECYCLE_FOR_TEST` 那条真回收站用例手动打开。
#[cfg(test)]
pub(crate) fn recycle_bin_available() -> bool {
    TEST_RECYCLE.load(std::sync::atomic::Ordering::Relaxed)
}

#[cfg(all(test, windows))]
static TEST_RECYCLE: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

#[cfg(all(test, not(windows)))]
static TEST_RECYCLE: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

#[cfg(test)]
pub(crate) fn set_recycle_bin_for_test(on: bool) {
    TEST_RECYCLE.store(on, std::sync::atomic::Ordering::Relaxed);
}

#[cfg(all(not(test), windows))]
fn recycle_bin_available() -> bool {
    // 环境变量给脚本 / 排障留的退路：设了非空的 JISHU_SAFE_DELETE_NO_RECYCLE 就直接走 hub 回收目录
    !std::env::var("JISHU_SAFE_DELETE_NO_RECYCLE")
        .map(|v| !v.trim().is_empty())
        .unwrap_or(false)
}

#[cfg(all(not(test), not(windows)))]
fn recycle_bin_available() -> bool {
    false
}

#[cfg(windows)]
fn recycle(path: &Path) -> Result<(), String> {
    use std::ffi::c_void;
    use std::os::windows::ffi::OsStrExt;
    use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
    use windows::core::{GUID, HRESULT, Interface, IUnknown_Vtbl, PCWSTR};
    use windows::Win32::Foundation::{E_ABORT, E_NOINTERFACE, E_POINTER, S_OK};
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED,
        COINIT_DISABLE_OLE1DDE,
    };
    use windows::Win32::UI::Shell::{
        FileOperation, IFileOperation, IFileOperationProgressSink, IFileOperationProgressSink_Vtbl, IShellItem,
        FOF_ALLOWUNDO, FOF_NOCONFIRMATION, FOF_NOERRORUI, FOF_SILENT, FOFX_EARLYFAILURE, FOFX_RECYCLEONDELETE,
        SHCreateItemFromParsingName, TSF_DELETE_RECYCLE_IF_POSSIBLE,
    };

    /// COM 对象：`IFileOperationProgressSink` 的手写实现（不引 windows-implement——依赖图里有两份
    /// windows-core 时它解析不到）。只认「进回收站」这一种删除：系统要是打算永久删（回收站装不下、
    /// 卷不支持），在 PreDeleteItem 里返回失败把这一条拦下来，由调用方改走 hub 回收目录——绝不悄悄永久删。
    #[repr(C)]
    struct RecycleOnlySink {
        vtable: *const IFileOperationProgressSink_Vtbl,
        refs: AtomicU32,
        nuked: AtomicBool,
    }

    const IID_IUNKNOWN: GUID = GUID::from_u128(0x0000_0000_0000_c000_0000_0000_0046);
    const IID_SINK: GUID = GUID::from_u128(0x04b0f1a7_9490_44bc_96e1_4296a31252e2);

    unsafe extern "system" fn query_interface(this: *mut c_void, iid: *const GUID, out: *mut *mut c_void) -> HRESULT {
        if out.is_null() {
            return E_POINTER;
        }
        *out = std::ptr::null_mut();
        let Some(iid) = iid.as_ref() else { return E_POINTER };
        if *iid != IID_IUNKNOWN && *iid != IID_SINK {
            return E_NOINTERFACE;
        }
        *out = this;
        (*(this as *const RecycleOnlySink)).refs.fetch_add(1, Ordering::Relaxed);
        S_OK
    }
    unsafe extern "system" fn add_ref(this: *mut c_void) -> u32 {
        (*(this as *const RecycleOnlySink)).refs.fetch_add(1, Ordering::Relaxed) + 1
    }
    unsafe extern "system" fn release(this: *mut c_void) -> u32 {
        let left = (*(this as *const RecycleOnlySink)).refs.fetch_sub(1, Ordering::Release) - 1;
        if left == 0 {
            drop(Box::from_raw(this as *mut RecycleOnlySink));
        }
        left
    }
    // 其余回调都是「同意、不干预」：各签名写一个，凑齐 vtable 的十六个槽
    unsafe extern "system" fn ok(this: *mut c_void) -> HRESULT {
        let _ = this;
        S_OK
    }
    unsafe extern "system" fn ok_result(this: *mut c_void, _: HRESULT) -> HRESULT {
        let _ = this;
        S_OK
    }
    unsafe extern "system" fn ok_flags_item_name(this: *mut c_void, _: u32, _: *mut c_void, _: PCWSTR) -> HRESULT {
        let _ = this;
        S_OK
    }
    unsafe extern "system" fn ok_flags_item_name_result(
        this: *mut c_void,
        _: u32,
        _: *mut c_void,
        _: PCWSTR,
        _: HRESULT,
        _: *mut c_void,
    ) -> HRESULT {
        let _ = this;
        S_OK
    }
    unsafe extern "system" fn ok_flags_item_folder_name(
        this: *mut c_void,
        _: u32,
        _: *mut c_void,
        _: *mut c_void,
        _: PCWSTR,
    ) -> HRESULT {
        let _ = this;
        S_OK
    }
    unsafe extern "system" fn ok_flags_item_result(
        this: *mut c_void,
        _: u32,
        _: *mut c_void,
        _: HRESULT,
        _: *mut c_void,
    ) -> HRESULT {
        let _ = this;
        S_OK
    }
    unsafe extern "system" fn ok_flags_item_folder_name_result(
        this: *mut c_void,
        _: u32,
        _: *mut c_void,
        _: *mut c_void,
        _: PCWSTR,
        _: HRESULT,
        _: *mut c_void,
    ) -> HRESULT {
        let _ = this;
        S_OK
    }
    unsafe extern "system" fn ok_new_item(
        this: *mut c_void,
        _: u32,
        _: *mut c_void,
        _: PCWSTR,
        _: PCWSTR,
        _: u32,
        _: HRESULT,
        _: *mut c_void,
    ) -> HRESULT {
        let _ = this;
        S_OK
    }
    unsafe extern "system" fn ok_progress(this: *mut c_void, _: u32, _: u32) -> HRESULT {
        let _ = this;
        S_OK
    }
    /// 唯一有主意的一个：没带「尽量进回收站」的标记 = 系统要永久删这一条 → 记下来并返回失败（中止这一条）。
    unsafe extern "system" fn pre_delete_item(this: *mut c_void, flags: u32, _item: *mut c_void) -> HRESULT {
        let me = &*(this as *const RecycleOnlySink);
        if flags & (TSF_DELETE_RECYCLE_IF_POSSIBLE.0 as u32) == 0 {
            me.nuked.store(true, Ordering::Relaxed);
            return E_ABORT;
        }
        S_OK
    }

    static SINK_VTABLE: IFileOperationProgressSink_Vtbl = IFileOperationProgressSink_Vtbl {
        base__: IUnknown_Vtbl {
            QueryInterface: query_interface,
            AddRef: add_ref,
            Release: release,
        },
        StartOperations: ok,
        FinishOperations: ok_result,
        PreRenameItem: ok_flags_item_name,
        PostRenameItem: ok_flags_item_name_result,
        PreMoveItem: ok_flags_item_folder_name,
        PostMoveItem: ok_flags_item_folder_name_result,
        PreCopyItem: ok_flags_item_folder_name,
        PostCopyItem: ok_flags_item_folder_name_result,
        PreDeleteItem: pre_delete_item,
        PostDeleteItem: ok_flags_item_result,
        PreNewItem: ok_flags_item_name,
        PostNewItem: ok_new_item,
        UpdateProgress: ok_progress,
        ResetTimer: ok,
        PauseTimer: ok,
        ResumeTimer: ok,
    };

    // 在专用线程上做：COM 以 STA 初始化、用完卸掉，不碰调用方线程的 COM 状态。
    let source = path.to_path_buf();
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::Builder::new()
        .name("safe-delete-recycle".into())
        .spawn(move || {
            let outcome = unsafe {
                let init = CoInitializeEx(None, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE);
                let need_uninit = init.is_ok();
                let result = (|| -> windows::core::Result<()> {
                    let op: IFileOperation = CoCreateInstance(&FileOperation, None, CLSCTX_INPROC_SERVER)?;
                    op.SetOperationFlags(
                        FOF_ALLOWUNDO
                            | FOFX_RECYCLEONDELETE
                            | FOF_NOCONFIRMATION
                            | FOF_SILENT
                            | FOF_NOERRORUI
                            | FOFX_EARLYFAILURE,
                    )?;
                    let raw = Box::into_raw(Box::new(RecycleOnlySink {
                        vtable: &SINK_VTABLE,
                        refs: AtomicU32::new(1),
                        nuked: AtomicBool::new(false),
                    }));
                    // 这一句包着初始那一份引用；drop 时 Release，计数归零对象释放——读 nuked 要在它之前
                    let sink = IFileOperationProgressSink::from_raw(raw as *mut c_void);
                    let wide: Vec<u16> = source.as_os_str().encode_wide().chain(Some(0)).collect();
                    let item: IShellItem = SHCreateItemFromParsingName(PCWSTR(wide.as_ptr()), None)?;
                    op.DeleteItem(&item, &sink)?;
                    let performed = op.PerformOperations();
                    let aborted = op.GetAnyOperationsAborted().map(|b| b.as_bool()).unwrap_or(false);
                    let nuked = (*raw).nuked.load(Ordering::Relaxed);
                    performed?;
                    if nuked || aborted {
                        return Err(windows::core::Error::new(
                            E_ABORT,
                            "系统打算永久删而不是进回收站，已拦下",
                        ));
                    }
                    Ok(())
                })();
                if need_uninit {
                    CoUninitialize();
                }
                result
            };
            let _ = tx.send(outcome.map_err(|e| e.to_string()));
        })
        .map_err(|e| format!("起不了回收站线程：{e}"))?;
    rx.recv().map_err(|_| "回收站线程没有回来".to_string())?
}

#[cfg(not(windows))]
fn recycle(_path: &Path) -> Result<(), String> {
    Err("这个平台没有回收站接口".into())
}

// ─── hub 回收目录（trash）──────────────────────────────────────────────────

/// `<hub 数据目录>/trash/<日期>/`。测试里换成进程级临时目录（hub home 在测试里可能指向开发机
/// 真实的 -dev 目录——环境里带着 JISHU_HUB_HOME 时就是这样），绝不往用户的数据目录里写。
pub fn trash_root() -> PathBuf {
    #[cfg(test)]
    {
        static TEST_TRASH_ROOT: OnceLock<tempfile::TempDir> = OnceLock::new();
        return TEST_TRASH_ROOT
            .get_or_init(|| tempfile::tempdir().expect("test trash root"))
            .path()
            .to_path_buf();
    }
    #[cfg(not(test))]
    {
        crate::agent::manifest::hub_home().join("trash")
    }
}

fn today() -> String {
    chrono::Local::now().format("%Y-%m-%d").to_string()
}

/// 移进 hub 回收目录（回收站不可用时的去向）：同卷 rename，跨卷复制后删原件。
fn move_to_trash(real: &Path, original: &Path, trash: &Path) -> Result<PathBuf, String> {
    let dir = trash.join(today());
    ensure_dir(&dir).map_err(|e| format!("建不了回收目录 {}：{e}", dir.display()))?;
    let name = real
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| "item".to_string());
    let mut dest = dir.join(&name);
    let mut n = 1;
    while dest.exists() {
        dest = dir.join(format!("{name}--{n}"));
        n += 1;
    }
    if let Some(parent) = dest.parent() {
        ensure_dir(parent).map_err(|e| format!("建不了 {}：{e}", parent.display()))?;
    }
    let moved = match std::fs::rename(real, &dest) {
        Ok(()) => true,
        Err(e) if is_cross_device(&e) => {
            copy_tree(real, &dest).map_err(|e| format!("跨卷复制到回收目录失败：{e}"))?;
            remove_tree(real).map_err(|e| format!("复制过去了但原件没删掉：{e}"))?;
            true
        }
        Err(e) => return Err(format!("移不进回收目录：{e}")),
    };
    if !moved {
        return Err("移不进回收目录".into());
    }
    let _ = append_manifest(&dir, original, &dest);
    Ok(dest)
}

/// 回收目录清单的写入串行化（同进程内多条删除同时写同一份 manifest.jsonl）。
static MANIFEST_LOCK: Mutex<()> = Mutex::new(());

/// 建目录，已经在了（或是别的线程同时建的）也算成——同一天的多条删除会同时建 `trash/<日期>/`。
fn ensure_dir(dir: &Path) -> std::io::Result<()> {
    match std::fs::create_dir_all(dir) {
        Ok(()) => Ok(()),
        Err(_) if dir.is_dir() => Ok(()),
        Err(e) => Err(e),
    }
}

fn is_cross_device(e: &std::io::Error) -> bool {
    matches!(e.raw_os_error(), Some(17) | Some(1)) && e.kind() == std::io::ErrorKind::Other
        || e.kind() == std::io::ErrorKind::CrossesDevices
}

/// 回收目录里一条「从哪来」的记录（一行一个 JSON，便于手动找回）。
fn append_manifest(dir: &Path, from: &Path, to: &Path) -> std::io::Result<()> {
    use std::io::Write;
    let _guard = MANIFEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let line = serde_json::json!({
        "at": now_ms(),
        "from": from,
        "to": to,
    })
    .to_string();
    let mut file = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(dir.join("manifest.jsonl"))?;
    // 整行一次写入：逐段写会和另一条记录交错
    file.write_all(format!("{line}\n").as_bytes())
}

/// 启动时清理过期的回收目录：`trash/<日期>/` 里日期早于保留期的整个移除（trash 是我们自己的地盘，
/// 这里的清理就是永久删）。返回移掉的目录数。
pub fn cleanup_expired_trash(now: chrono::NaiveDate, keep_days: u32) -> usize {
    let root = trash_root();
    let Ok(entries) = std::fs::read_dir(&root) else {
        return 0;
    };
    let mut removed = 0;
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        let Ok(date) = chrono::NaiveDate::parse_from_str(&name, "%Y-%m-%d") else {
            continue;
        };
        let age = (now - date).num_days();
        if age < 0 || age > keep_days as i64 {
            if age < 0 {
                continue; // 未来日期的目录不动（时钟拨过了）
            }
            match remove_tree(&entry.path()) {
                Ok(()) => removed += 1,
                Err(e) => log::warn!("{LOG_TAG} 过期回收目录 {} 没清掉：{e}", entry.path().display()),
            }
        }
    }
    if removed > 0 {
        log::info!("{LOG_TAG} 清掉 {removed} 个过期回收目录（保留 {keep_days} 天）");
    }
    removed
}

/// 启动入口：按设置里的保留天数清一遍（失败不阻断启动）。
pub fn cleanup_expired_trash_at_startup() {
    let keep_days = load_settings().map(|s| s.keep_days()).unwrap_or(DEFAULT_TRASH_KEEP_DAYS);
    let removed = cleanup_expired_trash(chrono::Local::now().date_naive(), keep_days);
    let _ = removed;
}

// ─── 真正的删除（永久 / trash 复制）：只删链接本身、绝不进入目标 ───────────────

/// 把一棵树里的链接（符号链接 / 目录联接）全摘掉——只删链接本身、不进入目标。数量返回。
fn strip_links(top: &Path) -> std::io::Result<u64> {
    let mut removed = 0;
    if !top.is_dir() {
        return Ok(0); // 单个文件：里面没有链接
    }
    let mut stack: Vec<PathBuf> = vec![top.to_path_buf()];
    while let Some(dir) = stack.pop() {
        for entry in std::fs::read_dir(&dir)?.flatten() {
            let path = entry.path();
            let meta = std::fs::symlink_metadata(&path)?;
            let ft = meta.file_type();
            if ft.is_symlink() {
                remove_link(&path, &meta)?;
                removed += 1;
            } else if ft.is_dir() {
                stack.push(path);
            }
        }
    }
    Ok(removed)
}

/// 永久删除一棵树（或一个文件）：先遍历，链接只删链接本身；文件逐个删；目录从深到浅删。
/// 只读属性的文件先摘掉只读再删（git 检出物 / npm 包里常有只读文件）。
pub(crate) fn remove_tree(top: &Path) -> std::io::Result<()> {
    let meta = std::fs::symlink_metadata(top)?;
    let ft = meta.file_type();
    if ft.is_symlink() {
        return remove_link(top, &meta);
    }
    if !ft.is_dir() {
        return remove_file_hard(top);
    }
    let mut stack: Vec<PathBuf> = vec![top.to_path_buf()];
    let mut dirs: Vec<PathBuf> = Vec::new();
    while let Some(dir) = stack.pop() {
        let entries = std::fs::read_dir(&dir)?;
        for entry in entries.flatten() {
            let path = entry.path();
            let meta = std::fs::symlink_metadata(&path)?;
            let ft = meta.file_type();
            if ft.is_symlink() {
                remove_link(&path, &meta)?;
            } else if ft.is_dir() {
                stack.push(path);
            } else {
                remove_file_hard(&path)?;
            }
        }
        dirs.push(dir);
    }
    // 后进先出：stack 弹出顺序就是从深到浅，dirs 里的顺序倒过来删
    for dir in dirs.into_iter().rev() {
        unset_readonly(&dir)?;
        std::fs::remove_dir(&dir)?;
    }
    Ok(())
}

fn remove_link(path: &Path, meta: &std::fs::Metadata) -> std::io::Result<()> {
    if link_points_to_dir(meta) {
        std::fs::remove_dir(path)
    } else {
        std::fs::remove_file(path)
    }
}

#[cfg(windows)]
fn link_points_to_dir(meta: &std::fs::Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    meta.file_attributes() & 0x10 != 0 // FILE_ATTRIBUTE_DIRECTORY
}

#[cfg(not(windows))]
fn link_points_to_dir(_meta: &std::fs::Metadata) -> bool {
    false
}

fn remove_file_hard(path: &Path) -> std::io::Result<()> {
    match std::fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::PermissionDenied => {
            unset_readonly(path)?;
            std::fs::remove_file(path)
        }
        Err(e) => Err(e),
    }
}

fn unset_readonly(path: &Path) -> std::io::Result<()> {
    let meta = std::fs::symlink_metadata(path)?;
    let mut perms = meta.permissions();
    if perms.readonly() {
        #[allow(clippy::permissions_set_readonly_false)]
        perms.set_readonly(false);
        std::fs::set_permissions(path, perms)?;
    }
    Ok(())
}

/// 跨卷时的复制（同样不进入链接：链接按链接复制——Windows 上复制符号链接 / 联接需要特权，
/// 复制不过去的就记一笔跳过，原件在 trash 里本来就是兜底）。
fn copy_tree(from: &Path, to: &Path) -> std::io::Result<()> {
    let meta = std::fs::symlink_metadata(from)?;
    if meta.file_type().is_symlink() {
        return Ok(()); // 链接不进回收目录（它指向的东西在别处，没被动）
    }
    if !meta.is_dir() {
        std::fs::copy(from, to)?;
        return Ok(());
    }
    std::fs::create_dir_all(to)?;
    for entry in std::fs::read_dir(from)?.flatten() {
        copy_tree(&entry.path(), &to.join(entry.file_name()))?;
    }
    Ok(())
}

pub(crate) fn format_bytes(bytes: u64) -> String {
    const UNITS: [&str; 5] = ["B", "KB", "MB", "GB", "TB"];
    let mut value = bytes as f64;
    let mut unit = 0;
    while value >= 1024.0 && unit < UNITS.len() - 1 {
        value /= 1024.0;
        unit += 1;
    }
    if unit == 0 {
        format!("{bytes} B")
    } else {
        format!("{value:.1} {}", UNITS[unit])
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_root(tag: &str) -> (tempfile::TempDir, PathBuf) {
        let dir = tempfile::Builder::new().prefix(&format!("sd-{tag}-")).tempdir().expect("tempdir");
        let root = dir.path().join("root");
        std::fs::create_dir_all(&root).expect("mkdir root");
        (dir, root)
    }

    fn write(path: &Path, text: &str) {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).expect("mkdir");
        }
        std::fs::write(path, text).expect("write");
    }

    /// Windows：目录联接（不需要特权）；其它平台：目录符号链接。
    fn dir_link(link: &Path, target: &Path) {
        #[cfg(windows)]
        {
            let out = std::process::Command::new("cmd")
                .args(["/C", "mklink", "/J"])
                .arg(link)
                .arg(target)
                .stdin(std::process::Stdio::null())
                .output()
                .expect("mklink");
            assert!(out.status.success(), "mklink /J 失败：{}", String::from_utf8_lossy(&out.stderr));
        }
        #[cfg(not(windows))]
        std::os::unix::fs::symlink(target, link).expect("symlink");
    }

    fn opts_for(roots: &[PathBuf], label: &str) -> DeleteOptions {
        DeleteOptions::new(roots, DeleteOrigin::system(label))
    }

    fn is_link(path: &Path) -> bool {
        std::fs::symlink_metadata(path).map(|m| m.file_type().is_symlink()).unwrap_or(false)
    }

    // R32-1：树里的链接只删链接本身，链接外面的东西完好。
    #[test]
    fn a_link_inside_the_tree_is_removed_but_its_target_survives() {
        let (_outside, outside_root) = temp_root("outside");
        write(&outside_root.join("keep.txt"), "keep\n");
        write(&outside_root.join("sub").join("keep2.txt"), "keep2\n");
        let (_home, root) = temp_root("r1");
        let tree = root.join("tree");
        write(&tree.join("a.txt"), "a\n");
        write(&tree.join("b").join("c.txt"), "c\n");
        dir_link(&tree.join("outside-link"), &outside_root);
        assert!(is_link(&tree.join("outside-link")), "链接建出来了");
        let roots = [root.clone()];
        let out = delete(&tree, &opts_for(&roots, "R32-1"));
        let receipt = out.receipt().expect("删了");
        assert_eq!(receipt.run.files, 2, "链接不计文件：{:?}", receipt.run);
        assert_eq!(receipt.run.links, 1);
        assert!(!tree.exists(), "树没了");
        assert!(outside_root.join("keep.txt").is_file(), "链接外面的文件完好");
        assert!(outside_root.join("sub").join("keep2.txt").is_file(), "链接外面的子目录完好");
        // trash 里那份：链接没跟着进去，文件都在
        let trashed = receipt.trash_path.clone().expect("测试里走 trash");
        assert!(trashed.is_dir(), "{}", trashed.display());
        assert!(trashed.join("a.txt").is_file());
        assert!(!trashed.join("outside-link").exists(), "链接不进回收目录");
    }

    // R32-2：根之外、..、相对路径、UNC、没给根、链接根——一律拒绝，目标不动。
    #[test]
    fn anything_outside_the_declared_roots_is_rejected_and_untouched() {
        let (_home, root) = temp_root("r2");
        let (_other_home, other) = temp_root("r2-other");
        write(&other.join("x.txt"), "x\n");
        let roots = [root.clone()];
        let out = delete(&other, &opts_for(&roots, "R32-2"));
        match &out {
            Outcome::Rejected(r) => assert_eq!(r.reason, Reason::OutsideRoots, "{}", r.describe()),
            other => panic!("越界必须拒绝：{:?}", other),
        }
        assert!(other.join("x.txt").is_file(), "越界的东西一个字节不动");

        let rel = Path::new("relative/thing");
        assert!(matches!(delete(rel, &opts_for(&roots, "rel")), Outcome::Rejected(r) if r.reason == Reason::RelativePath));
        let dotdot = root.join("sub").join("..").join("thing");
        assert!(matches!(delete(&dotdot, &opts_for(&roots, "dotdot")), Outcome::Rejected(r) if r.reason == Reason::ParentDir));
        #[cfg(windows)]
        {
            let unc = Path::new(r"\\server\share\thing");
            assert!(matches!(delete(unc, &opts_for(&roots, "unc")), Outcome::Rejected(r) if r.reason == Reason::UncPath));
            let unc_root = [PathBuf::from(r"\\server\share")];
            assert!(matches!(delete(&root, &opts_for(&unc_root, "unc-root")), Outcome::Rejected(r) if r.reason == Reason::UncPath));
        }
        let none: [PathBuf; 0] = [];
        assert!(matches!(delete(&root, &opts_for(&none, "no-roots")), Outcome::Rejected(r) if r.reason == Reason::NoRoots));
        let missing = [root.join("nowhere")];
        assert!(matches!(delete(&root, &opts_for(&missing, "missing-root")), Outcome::Rejected(r) if r.reason == Reason::RootMissing));
        #[cfg(windows)]
        {
            let drive = [PathBuf::from(r"C:\")];
            assert!(matches!(delete(&root, &opts_for(&drive, "drive-root")), Outcome::Rejected(r) if r.reason == Reason::RootTooBroad));
        }
        let home = [dirs::home_dir().expect("home")];
        assert!(matches!(delete(&root, &opts_for(&home, "home-root")), Outcome::Rejected(r) if r.reason == Reason::RootTooBroad));
    }

    // R32-2：路径本身是链接、根本身是链接——都拒绝（「链接根」）。
    #[test]
    fn a_link_as_the_path_or_as_the_root_is_rejected() {
        let (_home, root) = temp_root("r2link");
        let (_t, target) = temp_root("r2link-target");
        write(&target.join("keep.txt"), "keep\n");
        let link = root.join("the-link");
        dir_link(&link, &target);
        let roots = [root.clone()];
        match delete(&link, &opts_for(&roots, "link-path")) {
            Outcome::Rejected(r) => assert_eq!(r.reason, Reason::IsLink, "{}", r.describe()),
            other => panic!("链接本身要拒绝：{:?}", other),
        }
        assert!(target.join("keep.txt").is_file(), "链接指向的东西不动");
        let link_roots = [link.clone()];
        match delete(&link.join("keep.txt"), &opts_for(&link_roots, "link-root")) {
            Outcome::Rejected(r) => assert_eq!(r.reason, Reason::RootIsLink, "{}", r.describe()),
            other => panic!("链接根要拒绝：{:?}", other),
        }
        assert!(target.join("keep.txt").is_file(), "链接根指向的东西不动");
    }

    // R32-3：超阈值 → 转人工审核、不删；确认之后才删。
    #[test]
    fn over_the_threshold_needs_review_and_only_deletes_after_confirmation() {
        let (_home, root) = temp_root("r3");
        let tree = root.join("big");
        for i in 0..5 {
            write(&tree.join(format!("f{i}.txt")), "12345\n");
        }
        let roots = [root.clone()];
        let limits = DeleteLimits {
            max_files: 3,
            max_bytes: DEFAULT_MAX_BYTES,
            max_depth: DEFAULT_MAX_DEPTH,
        };
        let out = delete(&tree, &opts_for(&roots, "R32-3").limits(limits));
        match &out {
            Outcome::NeedsReview(r) => {
                assert_eq!(r.files, 5);
                assert_eq!(r.bytes, 30);
                assert!(r.describe().contains("文件 5 > 3"), "{}", r.describe());
            }
            other => panic!("超阈值必须转审核：{:?}", other),
        }
        assert!(tree.is_dir(), "没确认就不删");
        // 自动路径永远不确认：再删一次还是审核
        assert!(matches!(delete(&tree, &opts_for(&roots, "R32-3-again").limits(limits)), Outcome::NeedsReview(_)));
        assert!(tree.is_dir());
        // 拿到确认之后才删
        let out = delete(&tree, &opts_for(&roots, "R32-3-confirmed").limits(limits).confirmed());
        assert!(out.receipt().is_some(), "{:?}", out);
        assert!(!tree.exists());
        // 字节数与深度两条阈值也管事
        let tree2 = root.join("wide");
        write(&tree2.join("a.txt"), "xxxx\n");
        let out = delete(&tree2, &opts_for(&roots, "bytes").limits(DeleteLimits { max_files: 100, max_bytes: 2, max_depth: 9 }));
        assert!(matches!(out, Outcome::NeedsReview(_)), "{out:?}");
        let deep = root.join("deep").join(&"d".repeat(1));
        let mut p = deep.clone();
        for _ in 0..4 {
            p = p.join("d");
        }
        write(&p.join("leaf.txt"), "x\n");
        let out = delete(&root.join("deep"), &opts_for(&roots, "depth").limits(DeleteLimits { max_files: 100, max_bytes: 1000, max_depth: 3 }));
        assert!(matches!(out, Outcome::NeedsReview(_)), "{out:?}");
    }

    // R32-4：回收站不可用 → 进 hub 回收目录，内容完好、带「从哪来」的记录。
    #[test]
    fn without_the_recycle_bin_the_item_goes_to_the_hub_trash_intact() {
        let (_home, root) = temp_root("r4");
        let tree = root.join("gone");
        write(&tree.join("a.txt"), "a\n");
        write(&tree.join("sub").join("b.txt"), "b\n");
        let roots = [root.clone()];
        let out = delete(&tree, &opts_for(&roots, "R32-4"));
        let receipt = out.receipt().unwrap_or_else(|| panic!("{out:?}"));
        assert_eq!(receipt.went_to, WentTo::Trash);
        let trashed = receipt.trash_path.clone().unwrap();
        assert!(trashed.starts_with(trash_root()), "{}", trashed.display());
        assert!(trashed.join("a.txt").is_file());
        assert!(trashed.join("sub").join("b.txt").is_file());
        let manifest = std::fs::read_to_string(trashed.parent().unwrap().join("manifest.jsonl")).expect("manifest");
        let froms: Vec<String> = manifest
            .lines()
            .filter_map(|line| serde_json::from_str::<serde_json::Value>(line).ok())
            .map(|v| v["from"].as_str().unwrap_or_default().to_string())
            .collect();
        assert!(froms.contains(&tree.to_string_lossy().to_string()), "manifest 记了原路径：{manifest}");
        assert!(!tree.exists());
        // 本来就不在：NotFound，不记「删了」
        assert_eq!(delete(&tree, &opts_for(&roots, "again")), Outcome::NotFound);
    }

    // R32-5：过期回收目录清掉、新的留着、不认日期的目录不动。
    #[test]
    fn expired_trash_is_swept_and_fresh_trash_is_kept() {
        // 过期 / 新的 / 不是日期的三个目录，名字都带本用例的标记：同进程里别的用例也在往当天的目录里放东西，
        // 收尾只删自己建的这几个，当天的目录本身不能动
        let old = trash_root().join("2020-01-01");
        write(&old.join("r5-item").join("x.txt"), "x\n");
        let fresh = trash_root().join("2026-12-27");
        write(&fresh.join("r5-item").join("y.txt"), "y\n");
        let odd = trash_root().join("r5-not-a-date");
        write(&odd.join("z.txt"), "z\n");
        let removed = cleanup_expired_trash(chrono::NaiveDate::from_ymd_opt(2026, 12, 27).unwrap(), 14);
        assert_eq!(removed, 1, "只清过期的");
        assert!(!old.exists(), "过期的清了");
        assert!(fresh.join("r5-item").join("y.txt").is_file(), "新的留着");
        assert!(odd.join("z.txt").is_file(), "不是日期的目录不动");
        let _ = std::fs::remove_dir_all(fresh.join("r5-item"));
        let _ = std::fs::remove_dir_all(&odd);
    }

    // R32-6：每次删除一条审计记录（路径 / 条目 / 字节 / 去向 / 发起方 / 耗时），任务内带任务号。
    #[test]
    fn every_deletion_leaves_an_audit_record() {
        let (_home, root) = temp_root("r6");
        let tree = root.join("audited");
        write(&tree.join("a.txt"), "abc\n");
        let roots = [root.clone()];
        let records: Arc<Mutex<Vec<AuditRecord>>> = Arc::new(Mutex::new(Vec::new()));
        {
            let sink = records.clone();
            let _ = OBSERVER.set(Mutex::new(None));
            set_observer(Arc::new(move |record: &AuditRecord| {
                sink.lock().unwrap().push(record.clone());
            }));
        }
        let origin = DeleteOrigin::task("T-77", Some("S-3"), "收场清树");
        let out = delete(&tree, &DeleteOptions::new(&roots, origin));
        assert!(out.receipt().is_some(), "{out:?}");
        // 同进程里别的用例也在删：只看这一条路径的记录
        let got: Vec<AuditRecord> = records
            .lock()
            .unwrap()
            .iter()
            .filter(|r| r.path == tree)
            .cloned()
            .collect();
        assert_eq!(got.len(), 1, "{got:?}");
        let record = &got[0];
        assert_eq!(record.result, AuditResult::Deleted);
        assert_eq!(record.path, tree);
        assert_eq!(record.files, Some(1));
        assert_eq!(record.bytes, Some(4));
        assert_eq!(record.went_to, Some(WentTo::Trash));
        assert_eq!(record.who, Who::Task);
        assert_eq!(record.task_id.as_deref(), Some("T-77"));
        assert_eq!(record.step_id.as_deref(), Some("S-3"));
        assert!(record.origin.contains("T-77") && record.origin.contains("收场清树"), "{}", record.origin);
        assert!(record.at_ms > 0);
        // 拒绝也记一条
        let (_h2, other) = temp_root("r6-other");
        write(&other.join("k.txt"), "k\n");
        let _ = delete(&other, &opts_for(&roots, "越界"));
        let got: Vec<AuditRecord> = records
            .lock()
            .unwrap()
            .iter()
            .filter(|r| r.path == other)
            .cloned()
            .collect();
        assert_eq!(got.len(), 1, "{got:?}");
        assert_eq!(got[0].result, AuditResult::Rejected);
        assert!(got[0].detail.contains("不在允许的根"), "{}", got[0].detail);
        set_observer(Arc::new(|_| {}));
    }

    // 回收目录建不出来（那天的那一级被一个文件占着）：原件一个字节不动、回拒绝并说明——不许「删了一半」。
    #[test]
    fn when_the_trash_dir_cannot_be_created_nothing_is_deleted() {
        let (_home, root) = temp_root("r4fail");
        let tree = root.join("stays");
        write(&tree.join("a.txt"), "a\n");
        // 指一个自己的回收目录，再把「今天」那一级占成文件 → 建目录必败
        let blocked = tempfile::tempdir().expect("blocked");
        let trash = blocked.path().join("trash");
        std::fs::create_dir_all(&trash).expect("mkdir trash");
        write(&trash.join(today()), "");
        let roots = [root.clone()];
        let out = delete(&tree, &opts_for(&roots, "回收目录建不出来").trash_root(trash));
        match &out {
            Outcome::Rejected(r) => assert_eq!(r.reason, Reason::Unreadable, "{}", r.describe()),
            other => panic!("回收目录建不出来必须拒绝：{:?}", other),
        }
        assert!(tree.join("a.txt").is_file(), "原件不动");
    }

    // 永久删除要显式 opt-in，同样不进入链接；只读文件也删得掉。
    #[test]
    fn permanent_deletion_is_opt_in_and_link_safe() {
        let (_home, root) = temp_root("perm");
        let (_o, outside) = temp_root("perm-outside");
        write(&outside.join("keep.txt"), "keep\n");
        let tree = root.join("perm");
        write(&tree.join("ro.txt"), "ro\n");
        let mut perms = std::fs::metadata(tree.join("ro.txt")).unwrap().permissions();
        perms.set_readonly(true);
        std::fs::set_permissions(tree.join("ro.txt"), perms).unwrap();
        dir_link(&tree.join("link"), &outside);
        let roots = [root.clone()];
        let out = delete(&tree, &opts_for(&roots, "永久").permanent());
        let receipt = out.receipt().expect("删了");
        assert_eq!(receipt.went_to, WentTo::Permanent);
        assert!(receipt.trash_path.is_none());
        assert!(!tree.exists());
        assert!(outside.join("keep.txt").is_file(), "链接外面的东西不动");
    }

    // 设置：没写就是默认值；写了按写的来；越界的不认。
    #[test]
    fn settings_default_to_the_registered_values_and_reject_out_of_range() {
        let limits = DeleteLimits::from_settings();
        assert_eq!(limits, DeleteLimits::default());
        assert_eq!(limits.max_files, DEFAULT_MAX_FILES);
        assert_eq!(limits.max_bytes, 512 * 1024 * 1024);
        assert_eq!(SafeDeleteSettings::default().keep_days(), 14);
        let custom = SafeDeleteSettings {
            max_files: Some(10),
            max_bytes: Some(20),
            max_depth: Some(3),
            trash_keep_days: Some(2),
        };
        assert_eq!(custom.limits(), DeleteLimits { max_files: 10, max_bytes: 20, max_depth: 3 });
        assert_eq!(custom.keep_days(), 2);
        assert!(SafeDeleteSettings { max_files: Some(0), ..Default::default() }.validate().is_err());
        assert!(SafeDeleteSettings { max_depth: Some(0), ..Default::default() }.validate().is_err());
        assert!(SafeDeleteSettings { trash_keep_days: Some(0), ..Default::default() }.validate().is_err());
        assert!(custom.validate().is_ok());
        assert!(format_bytes(512 * 1024 * 1024).contains("MB"));
        let run = DryRun { files: 1, bytes: 600 * 1024 * 1024, depth: 1, links: 2, ..Default::default() };
        assert!(DeleteLimits::default().exceeded_by(&run).unwrap().contains("大小"));
        assert_eq!(run.summary(), "1 个文件 / 600.0 MB（链接 2）");
    }

    /// 截断的干算按超阈值处理（收尾01 评审 D-33-1）：数到 20 万个条目没数完时，
    /// 若多数是目录 / 链接、文件没到阈值，截断的数字样样不超——不能让「超阈值转人工」漏掉它。
    #[test]
    fn truncated_measure_counts_as_over_threshold() {
        let run = DryRun { files: 1, bytes: 10, depth: 1, truncated: true, ..Default::default() };
        let over = DeleteLimits::default().exceeded_by(&run).expect("截断即超阈值");
        assert!(over.contains("没数完"), "提示里写明是没数完：{over}");
        let clean = DryRun { files: 1, bytes: 10, depth: 1, ..Default::default() };
        assert_eq!(DeleteLimits::default().exceeded_by(&clean), None, "没截断、没超项 → 放行");
    }

    // 跨卷：trash 在另一个卷上时复制后删原件（用「rename 必败」的形状模拟不了，这里验 copy_tree 不进入链接）。
    #[test]
    fn copying_a_tree_for_the_trash_does_not_follow_links() {
        let (_home, root) = temp_root("copy");
        let (_o, outside) = temp_root("copy-outside");
        write(&outside.join("secret.txt"), "secret\n");
        let tree = root.join("src");
        write(&tree.join("a.txt"), "a\n");
        dir_link(&tree.join("link"), &outside);
        let to = root.join("dst");
        copy_tree(&tree, &to).expect("copy");
        assert!(to.join("a.txt").is_file());
        assert!(!to.join("link").exists(), "链接不复制进目的地");
        assert!(outside.join("secret.txt").is_file());
        assert!(is_link(&tree.join("link")), "原件的链接还在（copy 不动原件）");
    }

    // 真回收站（Windows）：手动跑——`cargo test --lib real_recycle_bin -- --ignored`。
    // 往用户回收站放一个临时文件，验 IFileOperation 这条路真能把东西送进回收站。
    #[cfg(windows)]
    #[test]
    #[ignore]
    fn real_recycle_bin_takes_the_item_on_windows() {
        let (_home, root) = temp_root("real");
        let tree = root.join("to-recycle");
        write(&tree.join("a.txt"), "a\n");
        let file = root.join("single.txt");
        write(&file, "f\n");
        set_recycle_bin_for_test(true);
        let roots = [root.clone()];
        let out = delete(&tree, &opts_for(&roots, "真回收站"));
        let receipt = out.receipt().expect("删了");
        assert_eq!(receipt.went_to, WentTo::RecycleBin, "目录进了回收站");
        assert!(!tree.exists());
        let out = delete(&file, &opts_for(&roots, "真回收站"));
        assert_eq!(out.receipt().unwrap().went_to, WentTo::RecycleBin, "单个文件也进了回收站");
        set_recycle_bin_for_test(false);
    }
}
