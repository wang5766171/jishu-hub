//! v0.10.2 需求3（批次01 戊的第一层 + 批次02 D18 甲）：安装互斥闸——
//! 进程内一把 tokio 锁，跨进程一把操作系统文件锁。
//!
//! 装包就是把文件写进 `~/.jishu-agent/agent/npm/node_modules/`。两个安装
//! 程序同时装同一个包会把包装坏（本机对照实验：18 次坏 1 次）。
//! 机枢的四条安装路（启动自愈 / 检查更新→更新 / 市场安装 / 手动安装）、预检
//! 装池、回滚卸载、完整性修复都经这里。
//!
//! **两把锁，先内后外，不会互等**：
//! 1. 进程内 tokio Mutex——管同一进程里的并发（批次01）；不可重入，持锁段内
//!    改调各执行器的 `_locked` 形态；
//! 2. 跨进程文件锁 `~/.jishu-agent/install.lock`（批次02，D18 甲）——管开发
//!    实例与正式实例同开、安装器、命令行这些不同进程。独占 `File::try_lock`，
//!    **操作系统在进程退出（含崩溃、被杀）时释放**——所以不做「锁文件陈旧」
//!    判定，也不兼容任何旧数据。文件里写的进程号、开始时间、哪条路只给人
//!    排障看，程序不读它做判断。
//!
//! 顺序只能是「先内后外」：跨进程锁总是最后拿到；另一个进程的持有者不会持
//! 有本进程的 tokio 锁，等它不构成环。反过来（先外后内）会同进程内互等。
//!
//! 两把锁都**有期限**（与安装命令同口径 [`super::install::install_command_timeout`]，
//! 测试可缩短）：每把锁各计满这一个期限，等不到就报错返回，不死等——两把
//! 锁叠加等待时最坏总等待是两倍期限。跨进程的等待放在阻塞线程
//! （`spawn_blocking`）上，不攥主线程会读的锁去等。拿到即置位装机标志（并入
//! [`crate::agent_runtime_init::pi_spawn_blocked`]）并清空预热池
//! （[`crate::preconnect::drain`]）；守卫 drop 放锁放闸——装成、装败、出错、
//! panic 都放。引擎自己装包（第二层）不在本模块范围。

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};

/// 机枢进程内的安装锁：同一时刻只有一个改 node_modules 的操作在跑。
static INSTALL_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// 装包进行中（并入 `pi_spawn_blocked`——装的时候不起新引擎）。
static PACKAGE_INSTALLING: AtomicBool = AtomicBool::new(false);

/// 跨进程锁文件名（放 `~/.jishu-agent/` 根上——npm 池就在它下面）。
const CROSS_LOCK_FILE: &str = "install.lock";

/// 跨进程锁轮询间隔：独占 try_lock 失败（别人拿着）就等一下再试。
const CROSS_LOCK_POLL: std::time::Duration = std::time::Duration::from_millis(100);

/// 装包进行中吗。`agent_runtime_init::pi_spawn_blocked` 并入这一位。
pub(crate) fn package_install_running() -> bool {
    PACKAGE_INSTALLING.load(Ordering::SeqCst)
}

/// 跨进程锁文件的位置（`~/.jishu-agent/install.lock`）。home 解析不出 → None
/// （拿不了跨进程锁，照批次01 只做进程内互斥——那些安装路随后自己会因定位
/// 不到运行时目录而失败）。
fn cross_lock_path() -> Option<PathBuf> {
    super::paths::agent_root()
        .ok()
        .map(|p| p.join(CROSS_LOCK_FILE))
}

/// 跨进程的安装锁：独占文件锁句柄，drop 时解锁。进程退出时操作系统自动
/// 释放——持有者崩了、被杀了，下一个进程马上能拿到，无需判陈旧。
pub(crate) struct CrossProcessLock {
    _file: std::fs::File,
}

/// 阻塞线程上拿跨进程锁（等待方：[`InstallGuard::acquire_with_wait`] 经
/// `spawn_blocking` 调这里；子进程用例与安装器侧也用它）：
/// 独占 try_lock 轮询到 `wait` 期限；拿不到报用户语言的错。拿到后往文件里
/// best-effort 写一行排障信息（进程号 / 开始时间 / 哪条路），程序自己不读。
fn acquire_cross_process_lock(
    path: &std::path::Path,
    what: &str,
    wait: std::time::Duration,
) -> Result<CrossProcessLock, String> {
    use std::io::Write;
    // 写入点过闸（纪律）：测试换上了临时 home 时，锁文件必须落在它里面。
    super::paths::assert_write_stays_in_test_home(path);
    if let Some(dir) = path.parent() {
        if let Err(e) = std::fs::create_dir_all(dir) {
            return Err(format!("create {}: {e}", dir.display()));
        }
    }
    let mut file = std::fs::File::options()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(path)
        .map_err(|e| format!("open {}: {e}", path.display()))?;
    let deadline = std::time::Instant::now() + wait;
    loop {
        match file.try_lock() {
            Ok(()) => break,
            Err(_) if std::time::Instant::now() < deadline => {
                std::thread::sleep(CROSS_LOCK_POLL);
            }
            // 等不到：用户语言报错，不出现内部术语。
            Err(_) => {
                return Err(format!(
                    concat!("另一个程序正在安装（{}）", "，已等 {} 秒，请稍后再试"),
                    what,
                    wait.as_secs().max(1)
                ))
            }
        }
    }
    // 只给人排障看的一行；失败不影响安装。
    let pid = std::process::id();
    let started = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let _ = file.set_len(0);
    let _ = file.write_all(format!("pid={pid} started_unix={started} what={what}\n").as_bytes());
    Ok(CrossProcessLock { _file: file })
}

impl Drop for CrossProcessLock {
    fn drop(&mut self) {
        // 显式解锁；不解锁进程退出时操作系统也会放。
        let _ = self._file.unlock();
    }
}

/// 拿了安装锁的守卫：drop 放闸（幂等；`?`、panic 等所有出口都会经 drop）。
pub(crate) struct InstallGuard {
    _locked: tokio::sync::MutexGuard<'static, ()>,
    _cross: Option<CrossProcessLock>,
}

impl InstallGuard {
    /// 拿安装锁，等锁期限与安装命令同口径。拿到即挡新引擎、清空预热池。
    pub(crate) async fn acquire(what: &str) -> Result<Self, String> {
        Self::acquire_with_wait(what, super::install::install_command_timeout()).await
    }

    /// [`Self::acquire`] 的期限参数化形态（测试用短期限验证「等不到就报错」）。
    /// 每把锁各有此期限（先内后外各计满），最坏总等待是两倍期限。
    pub(crate) async fn acquire_with_wait(
        what: &str,
        wait: std::time::Duration,
    ) -> Result<Self, String> {
        // 先内：进程内锁（tokio 的 Mutex 无中毒：持锁任务 panic 时自动释放）。
        let locked = tokio::time::timeout(wait, INSTALL_LOCK.lock())
            .await
            .map_err(|_| {
                format!(
                    concat!("另一个安装在进行（{}）", "，已等 {} 秒未结束，请稍后重试"),
                    what,
                    wait.as_secs().max(1)
                )
            })?;
        // 挡新引擎、清池从现在开始（等跨进程锁期间也不起新引擎——对面正在装）。
        PACKAGE_INSTALLING.store(true, Ordering::SeqCst);
        // 清空预热池（保留焦点记忆）：池里的引擎装载的还是旧扩展代码，装完的
        // 新会话不该再接管它们；放闸后按需自然补池。
        crate::preconnect::drain("pi-package-install");
        // 后外：跨进程锁。等待放阻塞线程——本任务只持 tokio 锁与标志位，
        // 不攥主线程会读的锁。
        let cross = match cross_lock_path() {
            Some(path) => {
                let what = what.to_string();
                match tokio::task::spawn_blocking(move || {
                    acquire_cross_process_lock(&path, &what, wait)
                })
                .await
                {
                    Ok(Ok(lock)) => Some(lock),
                    Ok(Err(e)) => {
                        // 放闸再报错（守卫没建成，手动收尾）。
                        PACKAGE_INSTALLING.store(false, Ordering::SeqCst);
                        crate::agent_runtime_init::notify_spawn_gate_opened();
                        return Err(e);
                    }
                    Err(e) => {
                        PACKAGE_INSTALLING.store(false, Ordering::SeqCst);
                        crate::agent_runtime_init::notify_spawn_gate_opened();
                        return Err(format!("等跨进程安装锁异常结束：{e}"));
                    }
                }
            }
            None => None,
        };
        Ok(Self {
            _locked: locked,
            _cross: cross,
        })
    }
}

impl Drop for InstallGuard {
    fn drop(&mut self) {
        PACKAGE_INSTALLING.store(false, Ordering::SeqCst);
        crate::agent_runtime_init::notify_spawn_gate_opened();
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    /// 闸门/预热池相关全局态与 preconnect、agent_runtime_init 的用例共用一把
    /// 进程级测试锁串行（那些用例同用 env_test_lock）。
    fn lock_shared_state() -> std::sync::MutexGuard<'static, ()> {
        crate::agent::manifest::env_test_lock()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
    }

    /// 堵源头-1：锁互斥——一个拿着，另一个等到它 drop 才拿到；同一时刻只有一个。
    #[tokio::test]
    async fn second_acquire_waits_until_first_releases() {
        let _shared = lock_shared_state();
        // 锁文件必须落在临时 home（修复：修前没换 home，acquire 会把测试标签写进正式
        // ~/.jishu-agent/install.lock——测试硬规则 E-1 同类泄漏，2026-12-27 批次03 五门复核抓出）。
        let _home = crate::agent::jishu_self::paths::use_temp_home_for_test();
        let first = InstallGuard::acquire("测试A")
            .await
            .expect("第一个应直接拿到");
        assert!(package_install_running(), "持锁期间装包标志应在");

        let second = tokio::time::timeout(
            std::time::Duration::from_millis(200),
            InstallGuard::acquire("测试B"),
        )
        .await;
        assert!(second.is_err(), "第一个没放，第二个不该拿到");

        drop(first);
        assert!(!package_install_running(), "放锁后装包标志应清");

        let second = tokio::time::timeout(
            std::time::Duration::from_millis(200),
            InstallGuard::acquire("测试B"),
        )
        .await
        .expect("第一个放了，第二个应拿到");
        assert!(package_install_running());
        drop(second);
    }

    /// 堵源头-3：拿锁有期限——等不到就报错返回，不死等；报错里带上等的是谁。
    #[tokio::test]
    async fn acquire_times_out_with_a_message() {
        let _shared = lock_shared_state();
        let _home = crate::agent::jishu_self::paths::use_temp_home_for_test();
        let _first = InstallGuard::acquire("测试A")
            .await
            .expect("第一个应直接拿到");
        let err = match InstallGuard::acquire_with_wait(
            "安装 假的包",
            std::time::Duration::from_millis(50),
        )
        .await
        {
            Ok(_) => panic!("第一个没放，第二个不该拿到"),
            Err(e) => e,
        };
        assert!(err.contains("安装 假的包"), "报错要说是谁在等：{err}");
        assert!(err.contains("重试"), "报错要给下一步：{err}");
    }

    /// 堵源头-2：持锁即挡新引擎（并入 pi_spawn_blocked），放锁即放行。
    #[tokio::test]
    async fn holding_the_guard_blocks_pi_spawn() {
        let _shared = lock_shared_state();
        let _home = crate::agent::jishu_self::paths::use_temp_home_for_test();
        assert!(
            !crate::agent_runtime_init::pi_spawn_blocked(),
            "没人在装时不该挡"
        );
        let guard = InstallGuard::acquire("测试").await.expect("应拿到");
        assert!(
            crate::agent_runtime_init::pi_spawn_blocked(),
            "装包期间应挡新引擎"
        );
        drop(guard);
        assert!(
            !crate::agent_runtime_init::pi_spawn_blocked(),
            "放锁后不该再挡"
        );
    }

    // ── 批次02：跨进程锁（真子进程抢锁，不用同进程两个句柄冒充）──

    /// 子进程重入形态：带 `JISHU_TEST_CROSS_LOCK_HOLD` 环境变量跑测试二进制时，
    /// 这条用例拿住锁、写 ready 标记、睡到被杀（正常跑套件时无该变量，秒过）。
    #[test]
    fn cross_lock_holder_child() {
        let Ok(lock_file) = std::env::var("JISHU_TEST_CROSS_LOCK_HOLD") else {
            return;
        };
        let ready = std::env::var("JISHU_TEST_CROSS_LOCK_READY").unwrap_or_default();
        let lock = acquire_cross_process_lock(
            std::path::Path::new(&lock_file),
            "子进程用例",
            std::time::Duration::from_secs(30),
        )
        .expect("子进程应拿到锁");
        if !ready.is_empty() {
            std::fs::write(&ready, b"held").unwrap();
        }
        std::thread::sleep(std::time::Duration::from_secs(30));
        drop(lock);
    }

    /// 起一个真子进程拿住跨进程锁不放，等它的 ready 标记出现（已持锁）。
    pub(crate) fn spawn_lock_holder(lock_file: &std::path::Path) -> std::process::Child {
        let ready = lock_file.with_extension("ready");
        let _ = std::fs::remove_file(&ready);
        let exe = std::env::current_exe().expect("测试二进制路径");
        let mut cmd = std::process::Command::new(exe);
        cmd.args([
            "--exact",
            "agent::jishu_self::install_gate::tests::cross_lock_holder_child",
            "--test-threads=1",
        ])
        .env("JISHU_TEST_CROSS_LOCK_HOLD", lock_file)
        .env("JISHU_TEST_CROSS_LOCK_READY", &ready)
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
        #[cfg(target_os = "windows")]
        crate::process_command::std_no_window(&mut cmd);
        let child = cmd.spawn().expect("子进程应能起来");
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(15);
        while !ready.exists() && std::time::Instant::now() < deadline {
            std::thread::sleep(std::time::Duration::from_millis(25));
        }
        assert!(ready.exists(), "子进程 15 秒内没拿到锁（ready 未出现）");
        child
    }

    /// 跨进程抢锁：别的进程拿着，本进程按上限等不到就失败，报用户语言。
    #[tokio::test]
    async fn cross_process_contention_fails_with_a_user_message() {
        let _shared = lock_shared_state();
        let _home = crate::agent::jishu_self::paths::use_temp_home_for_test();
        let lock_file = cross_lock_path().expect("临时 home 下应有锁路径");
        let mut child = spawn_lock_holder(&lock_file);
        let err = match InstallGuard::acquire_with_wait(
            "安装 假的包",
            std::time::Duration::from_millis(400),
        )
        .await
        {
            Ok(_) => panic!("别的进程拿着锁，不该拿到"),
            Err(e) => e,
        };
        assert!(err.contains("请稍后再试"), "报错给下一步：{err}");
        assert!(err.contains("另一个程序正在安装"), "不出现内部术语：{err}");
        let _ = child.kill();
        let _ = child.wait();
    }

    /// 持有锁的进程被杀后，下一个进程马上拿到（不判陈旧也必须成立——
    /// 操作系统在进程退出时释放锁）。
    #[tokio::test]
    async fn cross_lock_is_released_when_holder_is_killed() {
        let _shared = lock_shared_state();
        let _home = crate::agent::jishu_self::paths::use_temp_home_for_test();
        let lock_file = cross_lock_path().expect("临时 home 下应有锁路径");
        let mut child = spawn_lock_holder(&lock_file);
        let _ = child.kill();
        let _ = child.wait();
        let started = std::time::Instant::now();
        let guard = InstallGuard::acquire_with_wait("测试", std::time::Duration::from_secs(10))
            .await
            .expect("持有者被杀后应马上拿到");
        assert!(
            started.elapsed() < std::time::Duration::from_secs(5),
            "应很快拿到，实际 {:?}",
            started.elapsed()
        );
        // 锁文件里有排障信息（人看的；程序不读）。要在放锁之后读——持锁期间
        // 操作系统连本进程别的句柄的读都不给过。
        drop(guard);
        let text = std::fs::read_to_string(&lock_file).unwrap_or_default();
        assert!(text.contains("pid="), "排障信息应在：{text}");
    }

    /// 机枢安装路在锁被别人拿着时：失败、报用户语言、闸门不关死（放锁后
    /// pi_spawn_blocked 复位，不留半截状态——安装命令一个子进程都没起）。
    #[tokio::test]
    async fn hub_install_path_fails_clean_while_lock_held_elsewhere() {
        let _shared = lock_shared_state();
        let _home = crate::agent::jishu_self::paths::use_temp_home_for_test();
        let lock_file = cross_lock_path().expect("临时 home 下应有锁路径");
        let mut child = spawn_lock_holder(&lock_file);
        // 缩短等锁上限（生产默认同安装命令期限）。
        let _timeout = super::super::install::tests::InstallTimeoutGuard::arm(300);
        let err = crate::agent::jishu_self::JishuSelfAgent::run_pi_package_command(
            "install",
            "npm:fake-pkg@1.0.0",
        )
        .await
        .expect_err("锁被别的进程拿着，安装应失败");
        assert!(err.contains("请稍后再试"), "用户语言的报错：{err}");
        assert!(
            !crate::agent_runtime_init::pi_spawn_blocked(),
            "失败后闸门应放开"
        );
        let _ = child.kill();
        let _ = child.wait();
    }

    /// 等跨进程锁期间异步任务照常推进（等待在阻塞线程上，不卡运行时——
    /// 界面线程不被卡住靠同一机制保证）。
    #[tokio::test]
    async fn waiting_for_the_cross_lock_does_not_starve_async_tasks() {
        let _shared = lock_shared_state();
        let _home = crate::agent::jishu_self::paths::use_temp_home_for_test();
        let lock_file = cross_lock_path().expect("临时 home 下应有锁路径");
        let mut child = spawn_lock_holder(&lock_file);
        let ticks = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let counter = ticks.clone();
        let ticker = tokio::spawn(async move {
            loop {
                tokio::time::sleep(std::time::Duration::from_millis(50)).await;
                counter.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            }
        });
        let _ =
            InstallGuard::acquire_with_wait("测试", std::time::Duration::from_millis(500)).await;
        ticker.abort();
        assert!(
            ticks.load(std::sync::atomic::Ordering::SeqCst) >= 4,
            "等锁期间异步任务应持续推进，实际 {} 拍",
            ticks.load(std::sync::atomic::Ordering::SeqCst)
        );
        let _ = child.kill();
        let _ = child.wait();
    }
}
