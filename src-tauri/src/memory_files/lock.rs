//! 跨进程层级文件锁与「主题文件 + 概览」成对写入事务（`memory_files` 子模块）。
//!
//! - 进程内互斥量 [`process_lock`]：串行所有层的读-改-写（概览整文件重写，两个
//!   线程并发追加会互相覆盖）。中毒强制恢复，不向用户报错。
//! - 层级文件锁 [`LayerLock`]（落层根目录 `.memory.lock`）：GUI 与 `jishu-cli memo`
//!   双入口互斥。`create_new` 成功即持有；已存在则看是否残锁（超过 30 秒未更新 →
//!   视为持锁进程已死，破除后立即重试），否则轮询到 5 秒用尽 → `MEMO_IO:`。
//!   Drop 时释放。
//! - [`PairTx`]：调用方在锁内、算好新概览文本后构造，`commit()` 一次提交；
//!   任何一步失败都回到写入前状态（回滚顺序与落盘相反）。落盘一律 atomic_write。
//!
//! v0.10.0 自 memory_files.rs 按职责纯移动而来（DEVELOP_READ §14.3）：只挪位置、
//! 改可见性，不改逻辑。

use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant};

use super::io_err;
use super::overview::overview_path;

/// 层级文件锁（落层根目录，随层走）。
pub(super) const LOCK_FILE: &str = ".memory.lock";
/// 取锁最长等待。
pub(super) const LOCK_WAIT: Duration = Duration::from_secs(5);
/// 锁文件超过该时长未更新 → 视为残锁（持锁进程已死）。
pub(super) const LOCK_STALE: Duration = Duration::from_secs(30);
pub(super) const LOCK_POLL: Duration = Duration::from_millis(40);

// ---------------------------------------------------------------------------
// 成对写入事务
// ---------------------------------------------------------------------------

// 测试注入：置位后**本线程**下一次概览写入模拟失败（见 `PairTx::commit`）。
#[cfg(test)]
thread_local! {
    pub(super) static FAIL_NEXT_OVERVIEW_WRITE: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

/// 「主题文件 + 概览」成对写入。调用方已在锁内、算好新概览文本后构造，
/// `commit()` 一次提交；任何一步失败都回到写入前状态。
pub(super) struct PairTx<'a> {
    root: &'a Path,
    overview_before: Option<Vec<u8>>,
    topic_path: PathBuf,
    topic_before: Option<Vec<u8>>,
    /// `None` = 本次不动主题文件正文（删除时）。
    topic_after: Option<Vec<u8>>,
    /// 改名时要移除的旧文件。
    remove_path: Option<PathBuf>,
    removed_before: Option<Vec<u8>>,
    overview_after: String,
}

impl<'a> PairTx<'a> {
    pub(super) fn new(
        root: &'a Path,
        topic_path: PathBuf,
        topic_after: Option<Vec<u8>>,
        overview_after: String,
    ) -> Self {
        PairTx {
            root,
            overview_before: read_bytes(&overview_path(root)),
            topic_before: read_bytes(&topic_path),
            topic_path,
            topic_after,
            remove_path: None,
            removed_before: None,
            overview_after,
        }
    }

    pub(super) fn removing(mut self, old: PathBuf) -> Self {
        self.removed_before = read_bytes(&old);
        self.remove_path = Some(old);
        self
    }

    /// 依次落盘：主题文件 → （改名时）移除旧文件 → 概览。第一步失败时尚无任何
    /// 变更，直接报错；之后任一步失败即回滚并把结果写进 `MEMO_IO:` 错误。
    pub(super) fn commit(self) -> Result<(), String> {
        if let Some(after) = &self.topic_after {
            if let Err(e) = crate::util::atomic_write(&self.topic_path, after) {
                return Err(io_err("写入主题文件", e));
            }
        }
        if let Some(old) = &self.remove_path {
            if let Err(e) = std::fs::remove_file(old) {
                return Err(self.failed("移除旧主题文件", e));
            }
        }
        // （测试注入点）只让「写概览」这一步失败：概览路径本身读不出时事务在
        // 读取阶段就终止了，走不到回滚——回滚路径只能这样确定性地验证。
        #[cfg(test)]
        if FAIL_NEXT_OVERVIEW_WRITE.with(|flag| flag.replace(false)) {
            return Err(self.failed("写入概览", std::io::Error::other("测试注入的写入失败")));
        }
        crate::util::atomic_write(&overview_path(self.root), self.overview_after.as_bytes())
            .map_err(|e| self.failed("写入概览", e))
    }

    fn failed(self, what: &str, e: std::io::Error) -> String {
        match self.rollback() {
            Ok(()) => format!("MEMO_IO: {what}失败（已回滚，主题文件与概览保持写入前状态）：{e}"),
            Err(rollback) => format!("MEMO_IO: {what}失败，且回滚未完成（{rollback}）：{e}"),
        }
    }

    /// 回滚顺序与落盘相反：概览 → 被移除的旧文件 → 主题文件。
    fn rollback(&self) -> Result<(), String> {
        let mut problems = Vec::new();
        if let Err(p) = restore(&overview_path(self.root), self.overview_before.as_deref()) {
            problems.push(p);
        }
        if let Some(old) = &self.remove_path {
            if let Err(p) = restore(old, self.removed_before.as_deref()) {
                problems.push(p);
            }
        }
        if let Err(p) = restore(&self.topic_path, self.topic_before.as_deref()) {
            problems.push(p);
        }
        match problems.is_empty() {
            true => Ok(()),
            false => Err(problems.join("；")),
        }
    }
}

fn read_bytes(path: &Path) -> Option<Vec<u8>> {
    std::fs::read(path).ok()
}

/// 把一个路径恢复到写入前：原来有内容 → 写回；原来不存在 → 移除本次新建的
/// 文件（占位的目录等并非本事务所建的东西不动）。
fn restore(path: &Path, before: Option<&[u8]>) -> Result<(), String> {
    match before {
        Some(bytes) => crate::util::atomic_write(path, bytes)
            .map_err(|e| format!("{} 恢复失败：{e}", path.display())),
        None => match std::fs::symlink_metadata(path) {
            Ok(meta) if meta.is_dir() => Ok(()),
            Ok(_) => {
                std::fs::remove_file(path).map_err(|e| format!("{} 移除失败：{e}", path.display()))
            }
            Err(_) => Ok(()),
        },
    }
}

// ---------------------------------------------------------------------------
// 锁
// ---------------------------------------------------------------------------

/// 进程内写锁：串行化所有层的读-改-写（概览整文件重写，两线程并发追加会互相
/// 覆盖）。中毒强制恢复，不向用户报错。
pub(super) fn process_lock() -> MutexGuard<'static, ()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
        .lock()
        .unwrap_or_else(|e| e.into_inner())
}

/// 层级文件锁（跨进程：GUI 与 `jishu-cli memo` 双入口互斥）。Drop 时释放。
#[derive(Debug)]
pub(super) struct LayerLock {
    path: PathBuf,
}

impl LayerLock {
    pub(super) fn acquire(root: &Path) -> Result<Self, String> {
        LayerLock::acquire_with(root, LOCK_WAIT, LOCK_STALE)
    }

    /// 取锁：`create_new` 成功即持有；已存在则看是否残锁（超过 `stale` 未更新
    /// → 破除后立即重试），否则轮询到 `wait` 用尽 → `MEMO_IO:`。
    pub(super) fn acquire_with(
        root: &Path,
        wait: Duration,
        stale: Duration,
    ) -> Result<Self, String> {
        std::fs::create_dir_all(root).map_err(|e| io_err("创建记忆目录", e))?;
        let path = root.join(LOCK_FILE);
        let deadline = Instant::now() + wait;
        loop {
            if let Some(held) = try_create_lock(&path)? {
                return Ok(held);
            }
            if break_if_stale(&path, stale) {
                continue;
            }
            if Instant::now() >= deadline {
                return Err(format!(
                    "MEMO_IO: 等待记忆目录锁超时（{}），其他进程正在写这一层",
                    path.display()
                ));
            }
            std::thread::sleep(LOCK_POLL);
        }
    }
}

impl Drop for LayerLock {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
    }
}

fn try_create_lock(path: &Path) -> Result<Option<LayerLock>, String> {
    match std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
    {
        Ok(_) => {
            // 记下持锁进程号便于排查；写不进去不影响持锁。
            let _ = std::fs::write(path, std::process::id().to_string());
            Ok(Some(LayerLock {
                path: path.to_path_buf(),
            }))
        }
        Err(e) if e.kind() == ErrorKind::AlreadyExists => Ok(None),
        Err(e) => Err(io_err("创建记忆目录锁", e)),
    }
}

/// 锁文件是否为残锁；是则破除并返回 true（调用方立即重试取锁）。破锁先把残锁
/// 改名挪走再核验：两个进程同时破同一把残锁时只有挪成功的那个继续；挪走后
/// 发现其实是别人刚建的新锁，原样放回。
fn break_if_stale(path: &Path, stale: Duration) -> bool {
    let is_stale = |p: &Path| {
        std::fs::metadata(p)
            .and_then(|m| m.modified())
            .ok()
            .and_then(|t| t.elapsed().ok())
            .is_some_and(|age| age > stale)
    };
    if !is_stale(path) {
        return false;
    }
    let junk = path.with_extension(format!("stale-{}", std::process::id()));
    if std::fs::rename(path, &junk).is_ok() {
        if is_stale(&junk) {
            let _ = std::fs::remove_file(&junk);
        } else {
            let _ = std::fs::rename(&junk, path);
        }
    }
    true
}
