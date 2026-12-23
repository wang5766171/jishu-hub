//! 档案库的整理与任务收尾（v0.10.0 评审修复轮 R4 / R4-bis / S7）。
//!
//! 这几件「管理动作」逻辑上属于 `store.rs` 与 `mod.rs`，单独成文件只是为了让那
//! 两个文件不越过千行：
//! - 删除已结束的任务（连同它的步骤、时间线、请求、分派者对话）；
//! - 找「需要处理」的任务、找停在「方案待确认」的任务；
//! - 给任务列表附带每个任务涉及的项目路径。

use std::collections::HashMap;

use rusqlite::params;

use super::model::*;
use super::service::CommandCenterService;
use super::store::{db_err, Store};

impl Store {
    /// 删除一个任务及其全部附属数据（步骤、时间线、请求、分派者对话、方案修订记录、
    /// 停下的说明），在一个事务里。是不是该删由调用方先判断。
    pub fn delete_task(&self, task_id: &str) -> Result<(), String> {
        let conn = self.connect()?;
        let tx = conn.unchecked_transaction().map_err(db_err)?;
        for table in [
            "requests",
            "events",
            "steps",
            "dispatcher_turns",
            "batches",
            // v0.10.2 需求15：方案修订记录、停下的说明。
            "plan_revisions",
            "step_stops",
        ] {
            tx.execute(
                &format!("DELETE FROM {table} WHERE task_id = ?1"),
                params![task_id],
            )
            .map_err(db_err)?;
        }
        tx.execute("DELETE FROM tasks WHERE id = ?1", params![task_id])
            .map_err(db_err)?;
        tx.commit().map_err(db_err)
    }

    /// 「需要处理」的任务 id，最近更新的在前。不算归档了的（v0.10.1 需求11，D35 甲）。
    pub fn attention_task_ids(&self) -> Result<Vec<String>, String> {
        self.unarchived_task_ids_with_status(TaskStatus::Attention)
    }

    /// 处在某个状态、而且没有归档的任务 id，最近更新的在前。不算归档了的，理由见
    /// [`Store::count_unarchived_tasks_with_status`]。
    pub fn unarchived_task_ids_with_status(
        &self,
        status: TaskStatus,
    ) -> Result<Vec<String>, String> {
        let conn = self.connect()?;
        let mut stmt = conn
            .prepare("SELECT id FROM tasks WHERE status = ?1 AND archived = 0 ORDER BY updated_at DESC, id")
            .map_err(db_err)?;
        let rows = stmt
            .query_map(params![status.as_str()], |row| row.get(0))
            .map_err(db_err)?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row.map_err(db_err)?);
        }
        Ok(out)
    }

    /// 方案还没被人确认的任务（巡检不推进它们的步骤，R1；见 `Task::plan_confirmed`）：停在「方案待确认」的，
    /// 和方案没确认过、此刻正在调整方案（任务状态是「分派中」）的。
    pub fn unconfirmed_plan_task_ids(&self) -> Result<Vec<String>, String> {
        let conn = self.connect()?;
        let mut stmt = conn
            .prepare("SELECT id FROM tasks WHERE plan_confirmed = 0")
            .map_err(db_err)?;
        let rows = stmt.query_map([], |row| row.get(0)).map_err(db_err)?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row.map_err(db_err)?);
        }
        Ok(out)
    }

    /// 每个任务涉及的项目路径：步骤用到的项目去重，按步骤顺序（R4-bis）。
    pub fn task_project_paths(&self) -> Result<HashMap<String, Vec<String>>, String> {
        let conn = self.connect()?;
        let mut stmt = conn
            .prepare("SELECT task_id, project_path FROM steps ORDER BY task_id, position, id")
            .map_err(db_err)?;
        let rows = stmt
            .query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })
            .map_err(db_err)?;
        let mut out: HashMap<String, Vec<String>> = HashMap::new();
        for row in rows {
            let (task_id, path) = row.map_err(db_err)?;
            let paths = out.entry(task_id).or_default();
            if !paths.contains(&path) {
                paths.push(path);
            }
        }
        Ok(out)
    }
}

impl CommandCenterService {
    /// 删除已结束（已完成 / 已取消）的任务，连同全部附属数据。删除本身不写
    /// 时间线、不发事件——之后也不会再为这个任务发任何事件。
    pub fn delete_task(&self, task_id: &str) -> Result<(), String> {
        let task = self.store.get_task(task_id)?;
        if !matches!(task.status, TaskStatus::Done | TaskStatus::Cancelled) {
            return Err(format!(
                "{ERR_TASK_NOT_FINISHED}任务还没结束（现在是「{}」），结束后才能删除",
                task.status.label()
            ));
        }
        self.store.delete_task(task_id)?;
        self.forget_task(task_id, &[], &[]);
        Ok(())
    }

    /// 「需要处理」的任务 id，最近更新的在前（角标点进来跳到第一个有事的任务）。
    pub fn attention_tasks(&self) -> Result<Vec<String>, String> {
        self.store.attention_task_ids()
    }

    /// 「需要处理」的任务标题，最近的在前（托盘悬停提示用；和 [`Self::attention_count`] 数的是同一批）。
    /// 不算归档了的。
    pub fn attention_titles(&self) -> Result<Vec<String>, String> {
        self.store
            .list_unarchived_tasks_with_status(TaskStatus::Attention)
            .map(|tasks| tasks.into_iter().map(|task| task.title).collect())
    }

    /// 任务列表：任务、汇总计数、涉及的项目路径（R4-bis）、批次数（任务批次）、归档了没有
    /// （v0.10.1 需求11：归档的任务照常列出来，由界面收进「已归档」一组）、在哪个自己建的分组里
    /// （v0.10.3 需求19：界面据此把有分组的任务收进列表最上面的分组节）。
    pub fn task_list_items(&self) -> Result<Vec<TaskListItem>, String> {
        let tasks = self.store.list_tasks()?;
        let counters = self.store.task_counters()?;
        let paths = self.store.task_project_paths()?;
        let batches = self.store.batch_counts()?;
        let archived = self.store.archived_task_ids()?;
        let groups = self.store.task_group_ids()?;
        Ok(tasks
            .into_iter()
            .map(|task| {
                let id = task.id.clone();
                let archived = archived.contains(&id);
                TaskListItem::new(
                    task,
                    counters.get(&id).copied().unwrap_or_default(),
                    paths.get(&id).cloned().unwrap_or_default(),
                    batches.get(&id).copied().unwrap_or(0),
                )
                .archived(archived)
                .in_group(groups.get(&id).cloned())
            })
            .collect())
    }
}
