//! 实例保活（v0.10.2 需求16 的「一个步骤一个执行者」）：本进程在档案库的 `live_instances` 里登记、
//! 每一轮巡检心跳一次、顺手清掉过期了的实例；档案此刻被哪个**别的**活实例占着，指挥台顶上提示读它。
//!
//! 从 `service.rs` 搬过来的，函数体原样（收尾项 D20，纯重构）。状态还在原来的结构体里
//! （`CommandCenterService::instance_id` / `archive_held`）；保活循环本身在 `service.rs` 的 `start` / `recover_now`。

use super::*;

impl CommandCenterService {
    /// 本实例的实例号（测试用：模拟「第二个实例打开同一份档案」时，把第一个实例的号当成
    /// 别的活实例登记进心跳表）。
    #[cfg(test)]
    pub fn instance_id(&self) -> &str {
        &self.instance_id
    }

    /// 心跳多久没到就算这个实例死了（巡检循环每 2 秒一次心跳，10 次没到 = 进程已经不在）。
    pub(crate) const INSTANCE_STALE_MS: i64 = 20_000;

    /// 一次实例保活：登记（第一次）或心跳自己，顺手把过期了的实例清掉。返回此刻**别的**活实例——
    /// 有它就说明这份档案正被另一个机枢进程使用（v0.10.2 需求16 的「一个步骤一个执行者」）。
    pub(super) async fn instance_keepalive(&self) -> Option<String> {
        let now = self.now();
        let me = self.instance_id.clone();
        let others = self
            .db(move |s| {
                s.touch_instance(&me, now)?;
                s.prune_dead_instances(now, Self::INSTANCE_STALE_MS)?;
                Ok(s.list_instances()?)
            })
            .await
            .ok()?;
        others.into_iter().find(|id| id != &self.instance_id)
    }

    /// 档案此刻被哪个别的活实例占着（`None` = 没被占）。指挥台顶部的「档案被占用」提示读它
    /// （`commands::command_center` 的 `command_center_archive_held`）。
    pub fn archive_held_by(&self) -> Option<String> {
        self.archive_held
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    /// 本实例要退出了：把自己从 `live_instances` 里删掉，不用等心跳过期——下一个实例保活的
    /// 那一轮就能立刻接管。失败只记日志：删不掉也只是接管晚最多一个心跳过期（20 秒）。
    /// `window_lifecycle` 的各个退出路径在 `app.exit(0)` 前调（`commands::command_center::note_app_exiting`）。
    pub fn note_exiting(&self) {
        if let Err(error) = self.store.remove_instance(&self.instance_id) {
            log::warn!(
                "[command-center] 退出时没能把自己从活实例表里删掉（接管最多晚 {} 秒）：{error}",
                Self::INSTANCE_STALE_MS / 1000
            );
        }
    }

    pub(super) fn note_archive_held(&self, held: &Option<String>) {
        let mut slot = self.archive_held.lock().unwrap_or_else(|e| e.into_inner());
        if slot.as_deref() != held.as_deref() {
            match &held {
                Some(other) => log::info!(
                    "[command-center] 这份任务档案正被另一个机枢进程（{other}）使用：不恢复、不巡检，等它退出"
                ),
                None => log::info!("[command-center] 档案空闲了，本实例接管调度"),
            }
        }
        *slot = held.clone();
    }
}
