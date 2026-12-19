//! v0.10.2 需求3（02 §2 堵源头，戊的第一层）：机枢四条安装路共用的安装互斥闸。
//!
//! 装包就是把文件写进 `~/.jishu-agent/agent/npm/node_modules/`。此前四条路
//! （启动自愈 / 检查更新→更新 / 市场安装 / 手动安装）各装各的，装的时候新
//! 引擎照起——两个安装程序同时装同一个包会把包装坏（需求 01 §3 的本机对照
//! 实验：18 次坏 1 次）。
//!
//! 这里给机枢进程内所有改 node_modules 的操作一把锁：
//! - **拿锁有期限**（与安装命令同口径 [`super::install::install_command_timeout`]，
//!   测试可缩短）：等不到就报错返回，不死等；
//! - 拿到即置位装机标志（并入 [`crate::agent_runtime_init::pi_spawn_blocked`]，
//!   预热池补池与新会话首连照「启动装运行时」那段一样等）并清空预热池
//!   （[`crate::preconnect::drain`]，保留焦点记忆）；
//! - 守卫 drop 时放闸、唤醒等闸者——装成功、装失败、进程出错、panic 都放。
//!
//! 锁不可重入：持锁段内再拿会死等到期，持锁方（自愈整轮、完整性修复链）改调
//! 各执行器的 `_locked` 形态。只管本进程：TUI、双实例、安装器是跨进程的第三层，
//! 未做（02 §6 第 5 件）。

use std::sync::atomic::{AtomicBool, Ordering};

/// 机枢进程内的安装锁：同一时刻只有一个改 node_modules 的操作在跑。
static INSTALL_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// 装包进行中（并入 `pi_spawn_blocked`——装的时候不起新引擎）。
static PACKAGE_INSTALLING: AtomicBool = AtomicBool::new(false);

/// 装包进行中吗。`agent_runtime_init::pi_spawn_blocked` 并入这一位。
pub(crate) fn package_install_running() -> bool {
    PACKAGE_INSTALLING.load(Ordering::SeqCst)
}

/// 拿了安装锁的守卫：drop 放闸（幂等；`?`、panic 等所有出口都会经 drop）。
pub(crate) struct InstallGuard {
    _locked: tokio::sync::MutexGuard<'static, ()>,
}

impl InstallGuard {
    /// 拿安装锁，等锁期限与安装命令同口径。拿到即挡新引擎、清空预热池。
    pub(crate) async fn acquire(what: &str) -> Result<Self, String> {
        Self::acquire_with_wait(what, super::install::install_command_timeout()).await
    }

    /// [`Self::acquire`] 的期限参数化形态（测试用短期限验证「等不到就报错」）。
    pub(crate) async fn acquire_with_wait(
        what: &str,
        wait: std::time::Duration,
    ) -> Result<Self, String> {
        // tokio 的 Mutex 无中毒：持锁任务 panic 时锁自动释放，等锁者接着拿。
        let locked = tokio::time::timeout(wait, INSTALL_LOCK.lock())
            .await
            .map_err(|_| {
                format!(
                    concat!("另一个安装在进行（{}）", "，已等 {} 秒未结束，请稍后重试"),
                    what,
                    wait.as_secs().max(1)
                )
            })?;
        PACKAGE_INSTALLING.store(true, Ordering::SeqCst);
        // 清空预热池（保留焦点记忆）：池里的引擎装载的还是旧扩展代码，装完的
        // 新会话不该再接管它们；放闸后按需自然补池。
        crate::preconnect::drain("pi-package-install");
        Ok(Self { _locked: locked })
    }
}

impl Drop for InstallGuard {
    fn drop(&mut self) {
        PACKAGE_INSTALLING.store(false, Ordering::SeqCst);
        crate::agent_runtime_init::notify_spawn_gate_opened();
    }
}

#[cfg(test)]
mod tests {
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
}
