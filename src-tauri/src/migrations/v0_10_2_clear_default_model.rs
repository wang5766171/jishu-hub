//! 需求8（v0.10.2）：升级时清掉旧的默认设置。
//!
//! 「用哪个模型」只在输入框里选（选的即默认），设置页没有「默认模型」了——
//! 升级把以前激活过的默认模型（hub settings.json 的 `active`）与按模型设过的
//! 默认思考档（agent settings.json 的 `modelThinkingLevels`）一并清空。清空后
//! 等于一个从没设过默认模型的用户：第一次发消息前在输入框里选一个，选的即默认。
//!
//! 不清的：models.json（渠道、密钥、模型清单）、channel-models.db
//! （探测缓存、可见性、自建标记）、session-models.json（各会话自己选的模型——
//! 那是会话的内容，留着正好保证老会话照常）。单向：清掉的不随代码回滚还原
//! （用户裁决 D14 甲），动文件之前先备份到本版本备份目录兜住文件安全。

use super::{Migration, MigrationCtx};

pub(crate) static MIGRATION: Migration = Migration {
    id: "v0.10.2-clear-default-model",
    version: "0.10.2",
    description: "清掉旧的默认模型设置（渠道与密钥原样保留）",
    critical: true,
    run,
};

/// 从一份 JSON 设置文件里去掉一个键（幂等：键不在 = 无事可做；动盘之前先备份）。
/// 文件不存在 / 内容为空 = 跳过；读不懂 = 报错（critical：让用户先处理再升级，
/// 不静默吞掉坏文件）。只动那一个键，其余键与排版经序列化保留。
fn clear_key(
    ctx: &MigrationCtx,
    path: &std::path::Path,
    backup_name: &str,
    key: &str,
) -> Result<(), String> {
    if !path.exists() {
        return Ok(());
    }
    let raw =
        std::fs::read_to_string(path).map_err(|e| format!("读 {} 失败: {e}", path.display()))?;
    if raw.trim().is_empty() {
        return Ok(());
    }
    let mut value: serde_json::Value = serde_json::from_str(&raw)
        .map_err(|e| format!("{} 读不懂（{e}）：文件损坏时请先处理再升级", path.display()))?;
    let Some(obj) = value.as_object_mut() else {
        return Ok(());
    };
    if !obj.contains_key(key) {
        return Ok(());
    }
    // 备份（两个设置文件都叫 settings.json，备份名加前缀分开存）。
    let dir = ctx.backup_dir(MIGRATION.version)?;
    std::fs::copy(path, dir.join(backup_name)).map_err(|e| e.to_string())?;
    obj.remove(key);
    let body = serde_json::to_string_pretty(&value).map_err(|e| e.to_string())?;
    crate::util::atomic_write(path, body.as_bytes()).map_err(|e| e.to_string())
}

fn run(ctx: &MigrationCtx) -> Result<(), String> {
    // 1) hub 设置（~/.jishu-hub/settings.json）：清 `active`。
    let hub_settings = ctx.hub_home.join("settings.json");
    clear_key(ctx, &hub_settings, "hub-settings.json", "active")?;
    // 2) 引擎设置（~/.jishu-agent/agent/settings.json）：清 `modelThinkingLevels` 整键。
    // 按主目录定位的写入点，取到路径先过测试闸门（测试换了临时 home 时它必须落在里面）。
    let agent_settings =
        crate::agent::jishu_self::paths::settings_path().map_err(|e| e.to_string())?;
    crate::agent::jishu_self::paths::assert_write_stays_in_test_home(&agent_settings);
    clear_key(
        ctx,
        &agent_settings,
        "agent-settings.json",
        "modelThinkingLevels",
    )?;
    // 3) 健康自检：两处都不再有对应键（文件存在才查）——fail loud，不静默。
    for (path, key) in [
        (&hub_settings, "active"),
        (&agent_settings, "modelThinkingLevels"),
    ] {
        if !path.exists() {
            continue;
        }
        if let Ok(raw) = std::fs::read_to_string(path) {
            if let Ok(value) = serde_json::from_str::<serde_json::Value>(&raw) {
                if value.get(key).is_some() {
                    return Err(format!("迁移后 {} 里仍有 {key}", path.display()));
                }
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 一台带着旧默认设置的机器（升级前）：hub 设置里激活过模型、引擎设置里按模型
    /// 设过默认思考档、models.json 里有渠道与密钥。迁移跑完：两处默认清掉、别的键
    /// 原样、models.json 一字未动、备份在版本目录里；再跑一遍幂等。
    /// hub home 与 agent home 都落在一次性临时目录里，不碰用户真实文件。
    #[test]
    fn clears_old_defaults_and_keeps_channels() {
        let _home = crate::agent::jishu_self::paths::use_temp_home_for_test();
        let hub = tempfile::tempdir().unwrap();
        let hub_settings = hub.path().join("settings.json");
        std::fs::write(
            &hub_settings,
            "{\"devLogForced\": true, \"active\": {\"provider\": \"zhipu\", \"model\": \"glm-5.3\"}}\n",
        )
        .unwrap();
        let agent_settings = crate::agent::jishu_self::paths::settings_path().unwrap();
        std::fs::create_dir_all(agent_settings.parent().unwrap()).unwrap();
        std::fs::write(
            &agent_settings,
            "{\"modelThinkingLevels\": {\"zhipu/glm-5.3\": \"high\"}, \"theme\": \"dark\"}\n",
        )
        .unwrap();
        let models_path = crate::agent::jishu_self::paths::models_path().unwrap();
        // 渠道夹具（含 apiKey）放夹具文件（P1-1：sk- 字面量不留进 .rs 源码）。
        let models_raw = include_str!("../../tests/fixtures/migrations/models-with-api-key.json");
        std::fs::write(&models_path, models_raw).unwrap();

        let ctx = MigrationCtx {
            hub_home: hub.path().to_path_buf(),
        };
        super::run(&ctx).unwrap();
        // 幂等：中断/重跑不出脏数据。
        super::run(&ctx).unwrap();

        let hub_after: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(&hub_settings).unwrap()).unwrap();
        assert!(hub_after.get("active").is_none(), "旧默认模型清掉");
        assert_eq!(
            hub_after["devLogForced"],
            serde_json::json!(true),
            "别的键原样"
        );
        let agent_after: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(&agent_settings).unwrap()).unwrap();
        assert!(
            agent_after.get("modelThinkingLevels").is_none(),
            "按模型的默认思考档清掉"
        );
        assert_eq!(
            agent_after["theme"],
            serde_json::json!("dark"),
            "别的键原样"
        );
        assert_eq!(
            std::fs::read_to_string(&models_path).unwrap(),
            models_raw,
            "渠道、密钥、模型清单一个字都不动"
        );
        // 备份兜住文件安全：两份都在版本备份目录里。
        let backup_dir = ctx.backup_dir(MIGRATION.version).unwrap();
        let hub_backup: serde_json::Value = serde_json::from_str(
            &std::fs::read_to_string(backup_dir.join("hub-settings.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(
            hub_backup["active"]["model"],
            serde_json::json!("glm-5.3"),
            "备份是清掉前的原样"
        );
        let agent_backup: serde_json::Value = serde_json::from_str(
            &std::fs::read_to_string(backup_dir.join("agent-settings.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(
            agent_backup["modelThinkingLevels"]["zhipu/glm-5.3"],
            serde_json::json!("high"),
            "备份是清掉前的原样"
        );
    }

    /// 一台从来没设过默认的机器：什么都没有 → 无事可做、不建备份、不出错。
    #[test]
    fn a_fresh_machine_is_a_no_op() {
        let _home = crate::agent::jishu_self::paths::use_temp_home_for_test();
        let hub = tempfile::tempdir().unwrap();
        let ctx = MigrationCtx {
            hub_home: hub.path().to_path_buf(),
        };
        super::run(&ctx).unwrap();
        assert!(!hub.path().join("settings.json").exists());
        assert!(!crate::agent::jishu_self::paths::settings_path()
            .unwrap()
            .exists());
    }
}
