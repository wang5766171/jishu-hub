//! v0.10.1 需求5：插件推荐的命令面——项目画像的看与改、货架的「见过即入库」。
//!
//! 数据与规则在 `agent::project_profile`（文件识别、三层标签的合并）与
//! `agent::equipment_db`（货架）。这里只是 Tauri 这一面的薄壳：阻塞 IO（扫项目
//! 顶层、读写 SQLite）放阻塞线程池，入参 camelCase、返回 snake_case。
//!
//! 与命令行的对等：`project_profile_get` / `add_tag` 读写的与
//! `jishu-cli project tags`（看）/ `project tags add`（加）是同一张表、同一套
//! 合并规则——管理页删掉的标签，命令行也加不回来。

use crate::agent::equipment_db;
use crate::agent::project_profile::{self, ProjectProfile, ProjectProfileListItem};

/// 项目路径的两种写法归一：真实路径原样；编码项目名（`--C--…--` 形态，市场等
/// 没有真实路径的调用方传的是它）在这里解码——与场景分析命令同一个口径。
fn real_path(project_path: &str) -> String {
    if project_path.starts_with("--") {
        crate::project::decode_project_path(project_path)
    } else {
        project_path.to_string()
    }
}

/// 读一个项目的画像（先按文件重算一遍，再返回合并后的标签）。
#[tauri::command]
pub(crate) async fn project_profile_get(project_path: String) -> Result<ProjectProfile, String> {
    let project_path = real_path(&project_path);
    tauri::async_runtime::spawn_blocking(move || project_profile::profile_get(&project_path))
        .await
        .map_err(|e| format!("读取项目画像的任务没有跑完: {e}"))?
}

/// 存着的画像清单（有过标签的项目；管理页选项目用）。
#[tauri::command]
pub(crate) async fn project_profile_list() -> Result<Vec<ProjectProfileListItem>, String> {
    tauri::async_runtime::spawn_blocking(project_profile::profile_list)
        .await
        .map_err(|e| format!("读取项目画像清单的任务没有跑完: {e}"))?
}

/// 用户给项目加一个标签（手工来源；谁都不覆盖）。
#[tauri::command]
pub(crate) async fn project_profile_add_tag(
    project_path: String,
    tag: String,
) -> Result<ProjectProfile, String> {
    let project_path = real_path(&project_path);
    tauri::async_runtime::spawn_blocking(move || {
        project_profile::profile_add_manual(&project_path, &tag).map(|(p, _)| p)
    })
    .await
    .map_err(|e| format!("给项目加标签的任务没有跑完: {e}"))?
}

/// 用户删一个项目的标签（任何来源都能删；删掉的不再当作依据）。
#[tauri::command]
pub(crate) async fn project_profile_remove_tag(
    project_path: String,
    tag: String,
) -> Result<ProjectProfile, String> {
    let project_path = real_path(&project_path);
    tauri::async_runtime::spawn_blocking(move || {
        project_profile::profile_remove_manual(&project_path, &tag)
    })
    .await
    .map_err(|e| format!("删项目标签的任务没有跑完: {e}"))?
}

/// 启动后按项目预取（界面加载完项目清单后调用一次）：传最近活跃的项目路径，最近活跃在前。
/// 要不要做（推荐开没开、今天做过没有）、怎么做（后台、慢慢问、只卡时间不卡条目）由
/// `agent::equip_prefetch` 判；这个命令立刻返回「有没有排上一轮」，读标签、联网都在后台线程上。
#[tauri::command]
pub(crate) fn equip_prefetch_recent(paths: Vec<String>) -> bool {
    crate::agent::equip_prefetch::spawn(paths)
}

/// 见过即入库：市场里打开一件第三方件的详情、或检索带它回来时调用——写入或
/// 更新货架行（没装的状态），标签与已有的取并集。旁路资产：失败只回报，不挡界面。
/// `downloads` 是技能市场的总下载量（市场详情会传）：给了就覆盖并刷新取值时刻。
#[tauri::command]
pub(crate) async fn equip_note_seen(
    r#ref: String,
    title: Option<String>,
    tags: Option<Vec<String>>,
    stars: Option<u8>,
    stars_basis: Option<String>,
    stars_note: Option<String>,
    description: Option<String>,
    downloads: Option<i64>,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        equipment_db::shelf_seen(&equipment_db::SeenItem {
            r#ref: &r#ref,
            title: title.as_deref().unwrap_or(""),
            tags: &tags.unwrap_or_default(),
            stars: stars.unwrap_or(3),
            stars_basis: stars_basis.as_deref().unwrap_or("signals"),
            stars_note: stars_note.as_deref().unwrap_or(""),
            description: description.as_deref().unwrap_or(""),
            downloads,
        })
    })
    .await
    .map_err(|e| format!("记货架行的任务没有跑完: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 市场详情的下载量入参（改动3）：equip_note_seen 给了 downloads 就写进
    /// 货架并记取值时刻；再记一次没给，不冲掉已有的值。
    #[tokio::test]
    async fn note_seen_records_downloads_and_keeps_them_without_new_values() {
        let _guard = crate::agent::manifest::env_test_lock()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let db = tempfile::tempdir().unwrap();
        std::env::set_var("JISHU_EQUIPMENT_DB", db.path().join("equipment.db"));
        equipment_db::ensure_schema().unwrap();
        equip_note_seen(
            "skillhub:cic".to_string(),
            Some("全国电子印章互认平台".to_string()),
            Some(vec!["电子签章".to_string()]),
            Some(5),
            Some("skillhub-score".to_string()),
            Some("100000".to_string()),
            Some("跨省电子印章互认".to_string()),
            Some(2570628),
        )
        .await
        .unwrap();
        let row = || {
            equipment_db::tags_list()
                .unwrap()
                .into_iter()
                .find(|r| r.r#ref == "skillhub:cic")
                .expect("行在")
        };
        let first = row();
        assert_eq!(first.downloads, Some(2570628));
        assert!(first.downloads_at.is_some());
        // 再记一次、没给下载量：保留原值。
        equip_note_seen(
            "skillhub:cic".to_string(),
            None,
            None,
            None,
            None,
            None,
            None,
            None,
        )
        .await
        .unwrap();
        assert_eq!(row().downloads, Some(2570628), "没给不冲掉");
        std::env::remove_var("JISHU_EQUIPMENT_DB");
    }
}
