//! v0.10.1（推荐跑偏与展示口径）：equipment.db 的标签库补「下载量」两列。
//!
//! 为什么要单列一条迁移：这两列是加在 [`equipment_db::ensure_schema`] 里的，而桌面应用只在
//! 「升级后首次启动」经这个迁移框架调它。已经在 v0.10.1 开发版上跑过上一条（v0.10.1-project-profiles）
//! 的机器，启动时没有待执行的迁移，这两列就永远补不上——标签库的读取一上来就报「没有这一列」，
//! 货架整张读不出来，建议条上一个可装的件都不出（第十四个测试包的包上冒烟抓到的）。
//! 注册表只增不改：追加这一条。
//!
//! 幂等设计（中断重跑安全）：补列先查后加；健康自检对账 fail loud。旧行的新列是空值，原样保留。

use super::{Migration, MigrationCtx};
use crate::agent::equipment_db;

pub(crate) static MIGRATION: Migration = Migration {
    id: "v0.10.1-equipment-downloads",
    version: "0.10.1",
    description: "更新插件推荐里的下载数据",
    critical: false,
    run,
};

fn run(_ctx: &MigrationCtx) -> Result<(), String> {
    // 1) 补列（幂等；建表 IF NOT EXISTS 一并带着）。
    equipment_db::ensure_schema()?;

    // 2) 健康自检：两列可查——tags_list 的 SELECT 列出了它们，没补上这里就报错。
    equipment_db::tags_list()?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 这一条自己：标签库是加两列之前的样子（九列、带着一行旧数据）→ 跑一遍补上两列、旧行保留；
    /// 连跑两遍不出错。库落在临时目录里，不碰用户的 equipment.db。
    #[test]
    fn adds_the_two_columns_to_a_nine_column_table_and_keeps_old_rows() {
        let _guard = crate::agent::manifest::env_test_lock()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let tmp = tempfile::tempdir().unwrap();
        std::env::set_var("JISHU_EQUIPMENT_DB", tmp.path().join("equipment.db"));
        {
            let conn = rusqlite::Connection::open(tmp.path().join("equipment.db")).unwrap();
            conn.execute_batch(
                "CREATE TABLE equipment_tags (
                   ref TEXT PRIMARY KEY, title TEXT NOT NULL DEFAULT '', tags TEXT NOT NULL DEFAULT '[]',
                   stars INTEGER NOT NULL DEFAULT 3, stars_basis TEXT NOT NULL DEFAULT 'signals',
                   source TEXT NOT NULL DEFAULT 'lazy', installed_at INTEGER, updated_at INTEGER NOT NULL,
                   description TEXT NOT NULL DEFAULT '', stars_note TEXT NOT NULL DEFAULT ''
                 );
                 INSERT INTO equipment_tags (ref, title, tags, updated_at)
                 VALUES ('skillhub:old', '旧技能', '[\"旧标签\"]', 1);",
            )
            .unwrap();
        }
        let ctx = super::super::MigrationCtx {
            hub_home: tmp.path().to_path_buf(),
        };

        super::run(&ctx).unwrap();
        super::run(&ctx).unwrap();

        let rows = equipment_db::tags_list().unwrap();
        assert_eq!(rows.len(), 1, "旧行保留");
        assert_eq!(rows[0].r#ref, "skillhub:old");
        assert_eq!(rows[0].tags, vec!["旧标签"]);
        assert_eq!(rows[0].downloads, None, "旧数据没有下载量");
        assert_eq!(rows[0].downloads_at, None);
        std::env::remove_var("JISHU_EQUIPMENT_DB");
    }
}
