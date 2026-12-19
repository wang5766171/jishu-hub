//! 货架上技能市场的件缺下载量时，后台自己补上（v0.10.1 推荐改造）。
//!
//! 下载量是这一版才开始记的，写进货架的只有三处：检索带回来、点开详情、安装。升上来的机器货架上已有的件
//! 都没有这个数，界面按「取不到就不显示数字」只写「技能市场」。不能指望人把每一件的详情都点一遍——
//! 启动以后看一眼有没有缺的，有就一件一件向市场要详情补上。只动下载量这两列，别的不碰；
//! 断网 / 市场不通就留着，下次启动再补。

use std::future::Future;
use std::pin::Pin;

use super::equipment_db;

/// 向市场要一件的下载数。`Ok(None)` = 市场没给数；`Err` = 这一次没要成。
pub type FetchCount<'a> = Pin<Box<dyn Future<Output = Result<Option<i64>, String>> + Send + 'a>>;

/// 下载数从哪儿来（给测试换假的市场）。
pub trait CountFetcher {
    fn fetch<'a>(&mut self, slug: &'a str) -> FetchCount<'a>;
}

/// 真的去问市场的详情端点。
pub struct MarketDetail;

impl CountFetcher for MarketDetail {
    fn fetch<'a>(&mut self, slug: &'a str) -> FetchCount<'a> {
        Box::pin(async move {
            super::skillhub::skillhub_detail(slug)
                .await
                .map(|entry| entry.downloads)
        })
    }
}

/// 这一轮补数的结果。
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct Outcome {
    /// 问了几件。
    pub asked: usize,
    /// 补上了几件。
    pub filled: usize,
    /// 市场没给数的几件。
    pub no_count: usize,
    /// 没要成的几次。
    pub failed: usize,
}

/// 连着几次要不到就停（断网、市场不通）：剩下的留给下次启动。
pub const MAX_FAILED_IN_A_ROW: usize = 3;
/// 一次启动最多问多少件（货架很大时分几次启动补完）。
pub const MAX_PER_RUN: usize = 200;

/// 一轮补数：对着 `refs` 一件一件要下载数，要到了就写进货架（只写下载量那两列）。
/// 连着 [`MAX_FAILED_IN_A_ROW`] 次要不到就停——多半是断网或市场不通，剩下的留给下次启动。
pub async fn backfill_with<F: CountFetcher + Send>(fetcher: &mut F, refs: Vec<String>) -> Outcome {
    let mut outcome = Outcome::default();
    let mut failed_in_a_row = 0usize;
    for r#ref in refs.into_iter().take(MAX_PER_RUN) {
        let Some(slug) = r#ref.strip_prefix("skillhub:") else {
            continue;
        };
        outcome.asked += 1;
        match fetcher.fetch(slug).await {
            Ok(Some(count)) => {
                failed_in_a_row = 0;
                match equipment_db::shelf_set_downloads(&r#ref, count) {
                    // 这一会儿里别处已经补上了：不算自己补的
                    Ok(false) => {}
                    Ok(true) => outcome.filled += 1,
                    Err(error) => {
                        outcome.failed += 1;
                        log::warn!("[equip] 补下载量写不进 {slug}: {error}");
                    }
                }
            }
            Ok(None) => {
                failed_in_a_row = 0;
                outcome.no_count += 1;
                // 市场没有这个数也记一笔核对时刻（评审遗留第 17 条）：下次启动不再重问，
                // 到约定的间隔才再问——不然没有下载量的件每次启动都白白问一遍。
                equipment_db::shelf_note_downloads_asked(&r#ref);
            }
            Err(error) => {
                outcome.failed += 1;
                failed_in_a_row += 1;
                log::info!("[equip] 补下载量没要成 {slug}: {error}");
                if failed_in_a_row >= MAX_FAILED_IN_A_ROW {
                    break;
                }
            }
        }
    }
    outcome
}

/// 启动以后调用：插件推荐关着就不联网（用户裁决 D48：关了推荐就不在启动后问市场）；
/// 没有缺的也不联网；有就在后台补，等启动最忙的那一阵过去再开始，不挡界面。
pub fn spawn_backfill() {
    if !recommendation_is_on() {
        return;
    }
    let missing = equipment_db::downloads_missing(MAX_PER_RUN);
    if missing.is_empty() {
        return;
    }
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(super::equip_prefetch::START_DELAY).await;
        let mut fetcher = MarketDetail;
        let outcome = backfill_with(&mut fetcher, missing).await;
        log::info!(
            "[equip] 补下载量 {} 件：成 {}、无数 {}、失败 {}",
            outcome.asked,
            outcome.filled,
            outcome.no_count,
            outcome.failed
        );
    });
}

/// 插件推荐开着没有（总开关 + 至少一个会用到货架的面）。和按项目预取同一个判定。
fn recommendation_is_on() -> bool {
    let config = crate::hub::equip_recommend_config();
    super::equip_prefetch::switch_allows(
        config.enabled,
        config.input_bar,
        config.session_card,
        config.market_zone,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent::equipment_db::SeenItem;
    use std::sync::{Arc, Mutex};

    /// 测试里临时改过的环境变量，离开作用域时原样放回（断言失败 panic 也放得回）。
    struct Restore(Option<std::ffi::OsString>);
    impl Drop for Restore {
        fn drop(&mut self) {
            match &self.0 {
                Some(v) => std::env::set_var("JISHU_EQUIPMENT_DB", v),
                None => std::env::remove_var("JISHU_EQUIPMENT_DB"),
            }
        }
    }

    /// 一份落在临时目录里的货架库（不碰用户的 equipment.db）。
    fn shelf() -> (
        std::sync::MutexGuard<'static, ()>,
        tempfile::TempDir,
        Restore,
    ) {
        let guard = crate::agent::manifest::env_test_lock()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let dir = tempfile::tempdir().unwrap();
        let restore = Restore(std::env::var_os("JISHU_EQUIPMENT_DB"));
        std::env::set_var("JISHU_EQUIPMENT_DB", dir.path().join("equipment.db"));
        equipment_db::ensure_schema().unwrap();
        (guard, dir, restore)
    }

    fn seen(r#ref: &str, title: &str, downloads: Option<i64>) {
        equipment_db::shelf_seen(&SeenItem {
            r#ref,
            title,
            tags: &[],
            stars: 3,
            stars_basis: "skillhub-score",
            stars_note: "100",
            description: "一句话说明",
            downloads,
        })
        .unwrap();
    }

    fn row(r#ref: &str) -> equipment_db::EquipmentTagRow {
        equipment_db::tags_list()
            .unwrap()
            .into_iter()
            .find(|row| row.r#ref == r#ref)
            .expect("行在")
    }

    /// 假的市场：按 slug 给固定的回答，记下被问到了谁；问到「问之前先被别人补上」的那一件时，先替别人补一个数。
    struct FakeMarket {
        answers: Vec<(&'static str, Result<Option<i64>, &'static str>)>,
        asked: Arc<Mutex<Vec<String>>>,
        raced: Option<(&'static str, i64)>,
    }

    impl CountFetcher for FakeMarket {
        fn fetch<'a>(&mut self, slug: &'a str) -> FetchCount<'a> {
            self.asked.lock().unwrap().push(slug.to_string());
            if let Some((name, by_someone)) = self.raced {
                if name == slug {
                    equipment_db::shelf_set_downloads(&format!("skillhub:{name}"), by_someone)
                        .unwrap();
                }
            }
            let answer = self
                .answers
                .iter()
                .find(|(name, _)| *name == slug)
                .map(|(_, result)| result.clone())
                .unwrap_or(Err("网络不可用"))
                .map_err(str::to_string);
            Box::pin(async move { answer })
        }
    }

    fn market(
        answers: Vec<(&'static str, Result<Option<i64>, &'static str>)>,
    ) -> (FakeMarket, Arc<Mutex<Vec<String>>>) {
        let asked = Arc::new(Mutex::new(Vec::new()));
        (
            FakeMarket {
                answers,
                asked: Arc::clone(&asked),
                raced: None,
            },
            asked,
        )
    }

    /// 只问没有数的（有数的不问、已装的不问）；要到了只写下载量两列，标题、说明、质量信号都不动；
    /// 市场没给数的留着。
    #[test]
    fn asks_only_for_rows_without_a_count_and_touches_only_the_two_columns() {
        let (_guard, _dir, _restore) = shelf();
        seen("skillhub:plain", "甲", None);
        seen("skillhub:none-from-market", "乙", None);
        seen("skillhub:already-has", "丙", Some(7));
        seen("skillhub:installed", "丁", None);
        equipment_db::record_install("skillhub:installed", "manual", None, None).unwrap();
        let (mut fake, asked) = market(vec![
            ("plain", Ok(Some(4335))),
            ("none-from-market", Ok(None)),
        ]);

        let outcome = tauri::async_runtime::block_on(backfill_with(
            &mut fake,
            equipment_db::downloads_missing(100),
        ));

        assert_eq!(
            outcome,
            Outcome {
                asked: 2,
                filled: 1,
                no_count: 1,
                failed: 0
            }
        );
        // 按名字的先后问（n 排在 p 前面）；有数的不问、已装的不问
        assert_eq!(
            *asked.lock().unwrap(),
            vec!["none-from-market".to_string(), "plain".to_string()]
        );
        let plain = row("skillhub:plain");
        assert_eq!(plain.downloads, Some(4335));
        assert!(plain.downloads_at.is_some(), "补上下载量要记取值时刻");
        assert_eq!(
            (
                plain.title.as_str(),
                plain.description.as_str(),
                plain.stars_note.as_str()
            ),
            ("甲", "一句话说明", "100")
        );
        assert_eq!(row("skillhub:none-from-market").downloads, None);
        assert_eq!(row("skillhub:already-has").downloads, Some(7));
        assert_eq!(
            row("skillhub:installed").downloads,
            None,
            "已装的不问也不补"
        );
    }

    /// 连着三次要不到就停：剩下的留着，下次启动再补。
    #[test]
    fn stops_after_three_failed_requests_in_a_row() {
        let (_guard, _dir, _restore) = shelf();
        for name in ["a", "b", "c", "d", "e"] {
            seen(&format!("skillhub:{name}"), name, None);
        }
        let (mut fake, asked) = market(vec![]);

        let outcome = tauri::async_runtime::block_on(backfill_with(
            &mut fake,
            equipment_db::downloads_missing(100),
        ));

        assert_eq!(
            outcome,
            Outcome {
                asked: 3,
                filled: 0,
                no_count: 0,
                failed: 3
            }
        );
        assert_eq!(
            *asked.lock().unwrap(),
            vec!["a".to_string(), "b".to_string(), "c".to_string()]
        );
        for name in ["a", "b", "c", "d", "e"] {
            assert_eq!(row(&format!("skillhub:{name}")).downloads, None);
        }
    }

    /// 问的这一会儿里别处已经把数补上了：不覆盖、也不算自己补的。
    #[test]
    fn a_count_filled_in_the_meantime_is_not_overwritten() {
        let (_guard, _dir, _restore) = shelf();
        seen("skillhub:raced", "甲", None);
        let (mut fake, _asked) = market(vec![("raced", Ok(Some(1)))]);
        fake.raced = Some(("raced", 999));

        let outcome = tauri::async_runtime::block_on(backfill_with(
            &mut fake,
            equipment_db::downloads_missing(100),
        ));

        assert_eq!(
            outcome,
            Outcome {
                asked: 1,
                filled: 0,
                no_count: 0,
                failed: 0
            }
        );
        assert_eq!(row("skillhub:raced").downloads, Some(999));
    }

    /// 评审遗留第 17 条：市场答「没有这个数」的件也要记一笔（核对时刻、下载量仍是 NULL），
    /// 下次启动不再重问；到约定的间隔（[`equipment_db::DOWNLOADS_RECHECK_MS`]）才再问。
    /// 改前市场没给数的什么都不记，每次启动都重新问一遍。
    #[test]
    fn an_item_the_market_has_no_count_for_is_not_asked_again_until_the_interval_passes() {
        let (_guard, dir, _restore) = shelf();
        seen("skillhub:none-again", "甲", None);
        let (mut fake, _asked) = market(vec![("none-again", Ok(None))]);

        let first = tauri::async_runtime::block_on(backfill_with(
            &mut fake,
            equipment_db::downloads_missing(100),
        ));
        assert_eq!(
            first,
            Outcome {
                asked: 1,
                filled: 0,
                no_count: 1,
                failed: 0
            }
        );
        // 下一次启动：清单里不再有它。
        assert!(
            !equipment_db::downloads_missing(100).contains(&"skillhub:none-again".to_string()),
            "市场没有数的件不再出现在要问的清单里"
        );
        // 再见一次不重置核对时刻（见过即入库保留既有 downloads_at）。
        seen("skillhub:none-again", "甲", None);

        // 把核对时刻拨回间隔之前：它回到要问的清单里（到点再问）。
        let db = rusqlite::Connection::open(dir.path().join("equipment.db")).unwrap();
        let back = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis() as i64
            - equipment_db::DOWNLOADS_RECHECK_MS
            - 60_000;
        db.execute(
            "UPDATE equipment_tags SET downloads_at = ?2 WHERE ref = ?1",
            rusqlite::params!["skillhub:none-again", back],
        )
        .unwrap();
        assert!(
            equipment_db::downloads_missing(100).contains(&"skillhub:none-again".to_string()),
            "过了约定的间隔，重新出现在要问的清单里"
        );
    }
}
