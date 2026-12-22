//! 任务分组（v0.10.3 需求19）的读写。单独成文件只是为了让 `store.rs`、`task_state.rs` 不越过千行。
//!
//! 分组是你自己给任务归堆的文件盒：右键任务「加入分组」，有分组的任务在列表最上面按建的先后排，
//! 最多 5 个。存法照着「归档」那一套（`archive.rs`）：
//!
//! - 分组本身是档案库里的**分组表** `task_groups`（v12，`schema.rs`）：一行是「号 + 名字 + 建的时间」。
//!   跟着任务档案库走——备份、导出、恢复都在（就是同一个库文件）。
//! - 任务上的归属是任务行上的 `group_id` 一列，只有这里改（定向写点）；整行覆盖
//!   （`task_state::update_task_row`）不照着手里的旧任务写它——和审批档、归档那些列同一个规矩。
//!   一个任务只在一个分组里：一列装得下，挪分组 / 移出就是改这一列。
//! - 归档优先（确认84）是**显示层**的规矩：归档了的任务只出现在「已归档」里、不占分组的位置，
//!   取消归档回分组——数据不动，前端按 `archived` 收。这里不管显示。
//!
//! 删除分组**不删任务**：一个事务里删掉分组行、把里面任务的 `group_id` 清空——任务回到普通列表。

use std::collections::HashMap;

use rusqlite::params;

use super::model::TaskGroupInfo;
use super::service::CommandCenterService;
use super::store::{db_err, Store};
use super::task_state::immediate;

/// 分组数上限（你定的：最多添加 5 个分组）。建满以后「新建分组…」灰掉；后端在这里再拦一道。
pub const TASK_GROUP_LIMIT: usize = 5;

/// 建满上限再建的报错前缀：前端按它换成界面语言（同 `TASK_NOT_FINISHED:` 那套）。
pub const ERR_GROUP_LIMIT: &str = "GROUP_LIMIT:";

/// 分组名字的口径：与任务名同一条（首尾空白剪掉；剪完是空的报错；超 40 个字截到 40，
/// 上限与建任务时一致——确认88 的口径，见 `task_state::sanitize_task_title`）。
fn sanitize_group_name(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("分组名字不能是空的，写点什么再保存".to_string());
    }
    Ok(super::model::truncate_chars(trimmed, 40))
}

/// 新分组号：随机即可（只在档案库内部当键用，界面上不读它的形状）。
fn new_group_id() -> String {
    super::engine::new_token()
}

impl Store {
    /// 全部分组，按建的先后排（`created_at` 升序；同毫秒按落库先后——`rowid`，复制库文件也带着）。
    pub fn list_task_groups(&self) -> Result<Vec<TaskGroupInfo>, String> {
        let conn = self.connect()?;
        let mut stmt = conn
            .prepare(
                "SELECT id, name, created_at FROM task_groups ORDER BY created_at ASC, rowid ASC",
            )
            .map_err(db_err)?;
        let rows = stmt
            .query_map([], |row| {
                Ok(TaskGroupInfo {
                    id: row.get(0)?,
                    name: row.get(1)?,
                    created_at: row.get(2)?,
                })
            })
            .map_err(db_err)?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row.map_err(db_err)?);
        }
        Ok(out)
    }

    /// 建一个分组。名字先过口径（空白存不了、超 40 截断）；建满 [`TASK_GROUP_LIMIT`] 个再建报
    /// [`ERR_GROUP_LIMIT`]。查数与落库在同一个拿写锁的事务里，两个人同时建第 5 个只有一个成。
    pub fn create_task_group(&self, raw_name: &str, now: i64) -> Result<TaskGroupInfo, String> {
        let name = sanitize_group_name(raw_name)?;
        let conn = self.connect()?;
        let tx = immediate(&conn)?;
        let count: i64 = tx
            .query_row("SELECT COUNT(*) FROM task_groups", [], |r| r.get(0))
            .map_err(db_err)?;
        if count >= TASK_GROUP_LIMIT as i64 {
            return Err(format!("{ERR_GROUP_LIMIT}最多 5 个分组，先删掉一个再建"));
        }
        let id = new_group_id();
        tx.execute(
            "INSERT INTO task_groups (id, name, created_at) VALUES (?1, ?2, ?3)",
            params![id, name, now],
        )
        .map_err(db_err)?;
        tx.commit().map_err(db_err)?;
        Ok(TaskGroupInfo {
            id,
            name,
            created_at: now,
        })
    }

    /// 改分组名。只动名字；分组不在了报「没有找到」。
    pub fn rename_task_group(
        &self,
        group_id: &str,
        raw_name: &str,
    ) -> Result<TaskGroupInfo, String> {
        let name = sanitize_group_name(raw_name)?;
        let conn = self.connect()?;
        let written = conn
            .execute(
                "UPDATE task_groups SET name = ?2 WHERE id = ?1",
                params![group_id, name],
            )
            .map_err(db_err)?;
        if written == 0 {
            return Err(format!("分组已经不在了（重命名分组 {group_id} 没找到）"));
        }
        let created_at: i64 = conn
            .query_row(
                "SELECT created_at FROM task_groups WHERE id = ?1",
                params![group_id],
                |r| r.get(0),
            )
            .map_err(db_err)?;
        Ok(TaskGroupInfo {
            id: group_id.to_string(),
            name,
            created_at,
        })
    }

    /// 删除分组**不删任务**：一个事务里删掉分组行、把里面任务的 `group_id` 清空——里面的任务
    /// 回到普通列表。分组不在了报「没有找到」；返回这次回到普通列表的任务数。
    pub fn delete_task_group(&self, group_id: &str) -> Result<usize, String> {
        let conn = self.connect()?;
        let tx = immediate(&conn)?;
        let deleted = tx
            .execute("DELETE FROM task_groups WHERE id = ?1", params![group_id])
            .map_err(db_err)?;
        if deleted == 0 {
            return Err(format!("分组已经不在了（删除分组 {group_id} 没找到）"));
        }
        let released = tx
            .execute(
                "UPDATE tasks SET group_id = NULL WHERE group_id = ?1",
                params![group_id],
            )
            .map_err(db_err)?;
        tx.commit().map_err(db_err)?;
        Ok(released)
    }

    /// 把一个任务放进 / 挪到 / 移出分组：`group_id` 给 `None` = 移出分组（回到普通列表）。
    /// 一个任务只在一个分组里——一列装得下，挪就是改这一列。任务不在了、分组不在了都报错：
    /// 这是单个任务的单个动作，界面要知道哪一边不对。
    pub fn set_task_group(&self, task_id: &str, group_id: Option<&str>) -> Result<(), String> {
        let conn = self.connect()?;
        let tx = immediate(&conn)?;
        if let Some(group_id) = group_id {
            let found: i64 = tx
                .query_row(
                    "SELECT COUNT(*) FROM task_groups WHERE id = ?1",
                    params![group_id],
                    |r| r.get(0),
                )
                .map_err(db_err)?;
            if found == 0 {
                return Err(format!(
                    "分组已经不在了（把任务放进分组 {group_id} 没找到）"
                ));
            }
        }
        let written = tx
            .execute(
                "UPDATE tasks SET group_id = ?2 WHERE id = ?1",
                params![task_id, group_id],
            )
            .map_err(db_err)?;
        if written == 0 {
            return Err(format!("任务不在了（给任务 {task_id} 设分组没找到）"));
        }
        tx.commit().map_err(db_err)?;
        Ok(())
    }

    /// 任务号 → 分组号（读清单时补到每行上，见 `admin.rs`）。
    pub fn task_group_ids(&self) -> Result<HashMap<String, String>, String> {
        let conn = self.connect()?;
        let mut stmt = conn
            .prepare("SELECT id, group_id FROM tasks WHERE group_id IS NOT NULL")
            .map_err(db_err)?;
        let rows = stmt
            .query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })
            .map_err(db_err)?;
        let mut out = HashMap::new();
        for row in rows {
            let (task_id, group_id) = row.map_err(db_err)?;
            out.insert(task_id, group_id);
        }
        Ok(out)
    }
}

impl CommandCenterService {
    /// 建一个分组（右键「加入分组」→「新建分组…」的后端）。满了在 [`Store::create_task_group`] 拦。
    pub async fn create_task_group(
        self: &std::sync::Arc<Self>,
        raw_name: &str,
    ) -> Result<TaskGroupInfo, String> {
        let name = raw_name.to_string();
        let now = self.now();
        let group = self.db(move |s| s.create_task_group(&name, now)).await?;
        log::info!(
            "[command-center] 建分组 {}「{}」（现在 {} 个分组）",
            group.id,
            group.name,
            self.store.list_task_groups().map(|g| g.len()).unwrap_or(0)
        );
        Ok(group)
    }

    /// 改分组名（分组标题条右键「重命名分组」的后端）。
    pub async fn rename_task_group(
        self: &std::sync::Arc<Self>,
        group_id: &str,
        raw_name: &str,
    ) -> Result<TaskGroupInfo, String> {
        let wanted = group_id.to_string();
        let name = raw_name.to_string();
        let renamed = self
            .db(move |s| {
                let old = s
                    .list_task_groups()?
                    .into_iter()
                    .find(|g| g.id == wanted)
                    .ok_or_else(|| format!("分组已经不在了（重命名分组 {wanted} 没找到）"))?;
                let group = s.rename_task_group(&wanted, &name)?;
                Ok((old.name, group))
            })
            .await?;
        let (old_name, group) = renamed;
        log::info!(
            "[command-center] 分组改名 {}：「{}」→「{}」",
            group.id,
            old_name,
            group.name
        );
        Ok(group)
    }

    /// 删除分组（分组标题条右键「删除分组」的后端）：不删任务，里面的任务回到普通列表。
    pub async fn delete_task_group(
        self: &std::sync::Arc<Self>,
        group_id: &str,
    ) -> Result<(), String> {
        let wanted = group_id.to_string();
        let released = self.db(move |s| s.delete_task_group(&wanted)).await?;
        log::info!(
            "[command-center] 删除分组 {group_id}：{} 个任务回到普通列表",
            released
        );
        Ok(())
    }

    /// 把任务放进 / 挪到 / 移出分组（右键「加入分组」子菜单、「移出分组」的后端）。
    pub async fn set_task_group(
        self: &std::sync::Arc<Self>,
        task_id: &str,
        group_id: Option<&str>,
    ) -> Result<(), String> {
        let wanted = task_id.to_string();
        let group = group_id.map(str::to_string);
        let value = group.clone();
        self.db(move |s| s.set_task_group(&wanted, value.as_deref()))
            .await?;
        log::info!(
            "[command-center] 任务 {task_id} 的分组：{}",
            match group.as_deref() {
                Some(id) => format!("进分组 {id}"),
                None => "移出分组".to_string(),
            }
        );
        Ok(())
    }

    /// 全部分组，按建的先后排（任务列表的分组节、右键「加入分组」子菜单都按这一份画）。
    pub fn task_groups(&self) -> Result<Vec<TaskGroupInfo>, String> {
        self.store.list_task_groups()
    }
}
