//! v0.10.2（需求6 数据迁移精简）：项目画像从 equipment.db 搬进自己的小库。
//!
//! 搬的是**不可再生**数据——用户手工加、手工删的项目标签（智能体打的、文件
//! 认出的也在同一行里，跟着一起走）。做法（用户裁决 2026-12-16）：
//! - 用**裸连接**（只读）开 equipment.db 读旧表 `project_profiles` 的行，
//!   原样复制进新库（`project_profile` 自己的 `project_profiles.db`）；
//! - **不删旧表**：留在 equipment.db 里，回滚到旧代码时读的就是它；等回滚
//!   窗口过了以后再清。equipment.db 的版本重建永不碰这张表，手工标签不会
//!   在搬走之前被删；
//! - 幂等：只插入新库里没有的行（按项目键），连跑两遍结果一样。
//!
//! 关键迁移（critical）：搬丢了用户手工标签不可再生，失败要拦住启动。

use super::{Migration, MigrationCtx};
use crate::agent::equipment_db;
use crate::agent::project_profile;

pub(crate) static MIGRATION: Migration = Migration {
    id: "v0.10.2-project-profiles-move",
    version: "0.10.2",
    description: "把项目标签挪到独立小库",
    critical: true,
    run,
};

/// 旧表的一行：(项目键, tags JSON, removed JSON, updated_at)。
type LegacyRow = (String, String, String, i64);

fn run(_ctx: &MigrationCtx) -> Result<(), String> {
    let rows = read_legacy_rows(&equipment_db::db_path())?;
    project_profile::import_legacy_rows(&rows)?;
    // 健康自检：新库可查（建库 / 写入失败 fail loud，不静默）。
    project_profile::profile_list()?;
    Ok(())
}

/// 裸连接（只读）读旧表；库文件或旧表不在（新机器 / 已搬过并清理）→ 没有可搬的。
fn read_legacy_rows(db: &std::path::Path) -> Result<Vec<LegacyRow>, String> {
    if !db.exists() {
        return Ok(Vec::new());
    }
    let conn =
        rusqlite::Connection::open_with_flags(db, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
            .map_err(|e| format!("equipment.db 打开失败: {e}"))?;
    let table_exists: bool = conn
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'project_profiles'")
        .and_then(|mut stmt| stmt.exists([]))
        .map_err(|e| format!("equipment.db 旧表查不到: {e}"))?;
    if !table_exists {
        return Ok(Vec::new());
    }
    let rows = conn
        .prepare("SELECT project_path, tags, removed, updated_at FROM project_profiles")
        .and_then(|mut stmt| {
            stmt.query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, i64>(3)?,
                ))
            })
            .and_then(|mapped| mapped.collect::<Result<Vec<_>, _>>())
        })
        .map_err(|e| format!("equipment.db 旧表读不出来: {e}"))?;
    Ok(rows)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 两份库都指到临时目录（并行测试间靠 env_test_lock 独占）。
    fn temp_env() -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        std::env::set_var("JISHU_EQUIPMENT_DB", dir.path().join("equipment.db"));
        std::env::set_var(
            "JISHU_PROJECT_PROFILES_DB",
            dir.path().join("project_profiles.db"),
        );
        dir
    }

    /// 幂等 + 不删旧表 + 只插没有的行：旧库带着两行旧数据，跑两遍——新库两行、
    /// 原样；旧表原样。搬完在新库里改过的行，再跑一遍不被旧值冲回去。
    /// 库都落在临时目录里，不碰用户的 equipment.db。
    #[test]
    fn move_is_idempotent_keeps_the_old_table_and_never_clobbers() {
        let _guard = crate::agent::manifest::env_test_lock()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let dir = temp_env();
        let old_db = dir.path().join("equipment.db");
        {
            let conn = rusqlite::Connection::open(&old_db).unwrap();
            conn.execute_batch(
                "CREATE TABLE project_profiles (
                   project_path TEXT PRIMARY KEY, tags TEXT NOT NULL DEFAULT '[]',
                   removed TEXT NOT NULL DEFAULT '[]', updated_at INTEGER NOT NULL
                 );
                 INSERT INTO project_profiles (project_path, tags, removed, updated_at) VALUES
                   ('C:/a', '[{\"tag\":\"我的标签\",\"source\":\"manual\",\"at\":1}]', '[]', 1),
                   ('C:/b', '[{\"tag\":\"rust\",\"source\":\"file\",\"at\":2}]', '[\"删过的\"]', 2);",
            )
            .unwrap();
        }

        let ctx = super::super::MigrationCtx {
            hub_home: dir.path().to_path_buf(),
        };
        run(&ctx).unwrap();
        run(&ctx).unwrap();

        let new_db = dir.path().join("project_profiles.db");
        {
            let conn = rusqlite::Connection::open(&new_db).unwrap();
            let n: i64 = conn
                .query_row("SELECT COUNT(*) FROM project_profiles", [], |r| r.get(0))
                .unwrap();
            assert_eq!(n, 2, "两行都在，重跑不多不少");
            // 搬完在新库里改过的行：再跑一遍不被旧值冲回去。
            conn.execute(
                "UPDATE project_profiles SET tags = '[{\"tag\":\"新值\",\"source\":\"manual\",\"at\":3}]'
                 WHERE project_path = 'C:/a'",
                [],
            )
            .unwrap();
        }
        run(&ctx).unwrap();
        {
            let conn = rusqlite::Connection::open(&new_db).unwrap();
            let tags: String = conn
                .query_row(
                    "SELECT tags FROM project_profiles WHERE project_path = 'C:/a'",
                    [],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(tags, "[{\"tag\":\"新值\",\"source\":\"manual\",\"at\":3}]");
        }
        // 旧表没删，行原样。
        {
            let conn = rusqlite::Connection::open(&old_db).unwrap();
            let n: i64 = conn
                .query_row("SELECT COUNT(*) FROM project_profiles", [], |r| r.get(0))
                .unwrap();
            assert_eq!(n, 2);
        }
        std::env::remove_var("JISHU_EQUIPMENT_DB");
        std::env::remove_var("JISHU_PROJECT_PROFILES_DB");
    }

    /// 新机器（equipment.db 还不存在）：搬家照常成功，新库建出来是空的。
    #[test]
    fn move_on_a_fresh_machine_creates_an_empty_store() {
        let _guard = crate::agent::manifest::env_test_lock()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let dir = temp_env();
        let ctx = super::super::MigrationCtx {
            hub_home: dir.path().to_path_buf(),
        };
        run(&ctx).unwrap();
        assert!(
            dir.path().join("project_profiles.db").exists(),
            "新库建出来了"
        );
        assert!(crate::agent::project_profile::profile_list()
            .unwrap()
            .is_empty());
        std::env::remove_var("JISHU_EQUIPMENT_DB");
        std::env::remove_var("JISHU_PROJECT_PROFILES_DB");
    }
}
