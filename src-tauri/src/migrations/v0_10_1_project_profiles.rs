//! 需求16 M-3（v0.10.1 需求5）：equipment.db 补项目画像等三张表与标签库两列。
//!
//! 幂等设计（中断重跑安全）：建表 IF NOT EXISTS、补列先查后加；健康自检对账
//! fail loud。无历史数据迁入：项目画像、已看过的候选、检索缓存都是净新增的
//! 可再生记账类数据；标签库新增的两列只加默认值，旧行原样保留。

use super::{Migration, MigrationCtx};
use crate::agent::equipment_db;
use crate::agent::project_profile;

pub(crate) static MIGRATION: Migration = Migration {
    id: "v0.10.1-project-profiles",
    version: "0.10.1",
    description: "升级插件推荐的项目标签数据结构",
    critical: false,
    run,
};

fn run(_ctx: &MigrationCtx) -> Result<(), String> {
    // 1) 建表 + 补列（幂等）。
    equipment_db::ensure_schema()?;

    // 2) 健康自检：新表与新列可查（建表 / 补列失败 fail loud，不静默）。
    //    tags_list 的 SELECT 列出标签库全部九列——两列没补上，这里就报错。
    equipment_db::shown_list("health-check")?;
    equipment_db::search_cache_get("health-check");
    equipment_db::tags_list()?;
    project_profile::profile_list()?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    /// M-3 幂等：连续跑两遍不出错；旧库（只有 v0.9.8 的四表与旧列）跑一遍后补齐
    /// 新表新列，旧行原样保留。库落在临时目录里，不碰用户的 equipment.db。
    #[test]
    fn m3_idempotent_and_upgrades_an_old_database() {
        let _guard = crate::agent::manifest::env_test_lock()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let tmp = tempfile::tempdir().unwrap();
        let db = tmp.path().join("equipment.db");
        std::env::set_var("JISHU_EQUIPMENT_DB", &db);
        let ctx = super::super::MigrationCtx {
            hub_home: tmp.path().to_path_buf(),
        };

        // 模拟旧库：只建 v0.9.8 的标签表（不含本迁移加的列与表），写一行旧数据。
        {
            let conn = rusqlite::Connection::open(&db).unwrap();
            conn.execute_batch(
                "CREATE TABLE equipment_tags (
                   ref TEXT PRIMARY KEY, title TEXT NOT NULL DEFAULT '', tags TEXT NOT NULL DEFAULT '[]',
                   stars INTEGER NOT NULL DEFAULT 3, stars_basis TEXT NOT NULL DEFAULT 'signals',
                   source TEXT NOT NULL DEFAULT 'lazy', installed_at INTEGER, updated_at INTEGER NOT NULL
                 );
                 INSERT INTO equipment_tags (ref, title, tags, installed_at, updated_at)
                 VALUES ('skillhub:old', '旧技能', '[\"旧标签\"]', 1, 1);",
            )
            .unwrap();
        }

        super::run(&ctx).unwrap();
        super::run(&ctx).unwrap();

        let rows = equipment_db::tags_list().unwrap();
        assert_eq!(rows.len(), 1, "旧行保留");
        assert_eq!(rows[0].r#ref, "skillhub:old");
        assert_eq!(rows[0].tags, vec!["旧标签"]);
        assert_eq!(rows[0].description, "", "新列补的是默认值");
        assert_eq!(rows[0].stars_note, "");
        assert!(equipment_db::shown_list("any").unwrap().is_empty());
        assert!(equipment_db::search_cache_get("any").is_none());
        assert!(project_profile::profile_list().unwrap().is_empty());
        std::env::remove_var("JISHU_EQUIPMENT_DB");
    }
}
