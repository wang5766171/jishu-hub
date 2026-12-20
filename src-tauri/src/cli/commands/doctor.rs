use crate::cli::error::CliError;
use crate::cli::output::ExecutionContext;
use serde::Serialize;
#[derive(Serialize)]
struct CheckResult {
    name: &'static str,
    pass: bool,
    detail: Option<String>,
}

pub fn run(
    fix: bool,
    format: &str,
    only: Option<&str>,
    ctx: &ExecutionContext,
) -> Result<(), CliError> {
    let mut checks = vec![
        check_hub_dir(fix)?,
        check_agents(),
        check_config(),
        // 需求18：TUI jishu 命令（--fix 即时重写 shim，无需等下次启动自愈）。
        check_jishu_command(fix),
    ];

    if let Some(filter) = only {
        checks.retain(|c| c.name == filter);
    }

    let all_pass = checks.iter().all(|c| c.pass);

    match format {
        "json" => {
            println!(
                "{}",
                serde_json::to_string_pretty(&checks).map_err(CliError::Serde)?
            );
        }
        _ => {
            for c in &checks {
                // 「提示」档（环境不适用，P2-14）算通过但标 ℹ——不冒充全绿，
                // 也不再显示成 ✗ 吓人。
                let icon = if !c.pass {
                    "✗"
                } else if c.detail.as_deref().is_some_and(|d| d.starts_with("提示")) {
                    "ℹ"
                } else {
                    "✓"
                };
                if let Some(ref detail) = c.detail {
                    println!(" {icon} {}: {detail}", c.name);
                } else {
                    println!(" {icon} {}", c.name);
                }
            }
            if !all_pass && !ctx.json {
                println!("\nRun with --fix to attempt automatic repairs.");
            }
        }
    }

    if all_pass {
        Ok(())
    } else {
        Err(CliError::Internal("Some checks failed".to_string()))
    }
}

fn check_hub_dir(fix: bool) -> Result<CheckResult, CliError> {
    // 需求17（D9 甲）：问 `hub_home()`——显式设了 `JISHU_HUB_HOME` 照设的走，
    // 开发构建缺省落在 `~/.jishu-hub-dev`，不再自己拼用户主目录下的 `~/.jishu-hub`。
    let hub_dir = crate::agent::manifest::hub_home();

    if hub_dir.exists() {
        Ok(CheckResult {
            name: "paths.hub_dir",
            pass: true,
            detail: None,
        })
    } else if fix {
        std::fs::create_dir_all(&hub_dir).map_err(CliError::Io)?;
        Ok(CheckResult {
            name: "paths.hub_dir",
            pass: true,
            detail: Some("created".to_string()),
        })
    } else {
        Ok(CheckResult {
            name: "paths.hub_dir",
            pass: false,
            detail: Some(format!("{} does not exist", hub_dir.display())),
        })
    }
}

fn check_agents() -> CheckResult {
    use crate::agent::AgentRegistry;
    let registry = AgentRegistry::new();
    let agents = registry.list_agents();
    if agents.is_empty() {
        return CheckResult {
            name: "agents.registered",
            pass: false,
            detail: Some("No agents registered".to_string()),
        };
    }
    CheckResult {
        name: "agents.registered",
        pass: true,
        detail: Some(format!("{} agent(s) available", agents.len())),
    }
}

fn check_config() -> CheckResult {
    match crate::config::config_path() {
        Ok(path) => {
            if path.exists() {
                match crate::config::load_config() {
                    Ok(_) => CheckResult {
                        name: "config.file",
                        pass: true,
                        detail: None,
                    },
                    Err(e) => CheckResult {
                        name: "config.file",
                        pass: false,
                        detail: Some(format!("Parse error: {e}")),
                    },
                }
            } else {
                CheckResult {
                    name: "config.file",
                    pass: true,
                    detail: Some("not found (will use defaults)".to_string()),
                }
            }
        }
        Err(e) => CheckResult {
            name: "config.file",
            pass: false,
            detail: Some(format!("Cannot resolve config path: {e}")),
        },
    }
}

/// tui.jishu_command 这项算不算通过：「正常」= 通过；「提示」= 这项对当前
/// 环境不适用（另一份智能体目录 / 非标准 npm 位置），不算失败（P2-14：
/// 之前只认「正常」，开发构建上这项永远 ✗）；其余（异常 / 待自愈）= 失败。
fn jishu_command_check_pass(detail: &str) -> bool {
    detail.starts_with("正常") || detail.starts_with("提示")
}

/// 需求18：TUI `jishu` 命令检测（--fix 重写 shim 即时修复）。
fn check_jishu_command(fix: bool) -> CheckResult {
    if fix {
        crate::agent::jishu_self::shim::ensure_jishu_command_shim();
    }
    let detail = crate::agent::jishu_self::shim::diagnose();
    let pass = jishu_command_check_pass(&detail);
    CheckResult {
        name: "tui.jishu_command",
        pass,
        detail: Some(detail),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// P2-14：「提示」开头的诊断（另一份智能体目录 / 非标准 npm 位置）是
    /// 「这项不适用当前环境」，不算失败（此前被记成 ✗）；异常、待自愈仍算失败。
    #[test]
    fn jishu_command_hint_counts_as_pass() {
        assert!(jishu_command_check_pass(
            "正常：jishu 命令就绪（C:\\u\\bin\\jishu.cmd）"
        ));
        assert!(
            jishu_command_check_pass(
                "提示：这一份构建用的是另一份智能体目录（C:\\u2\\x），不管理全局的 jishu 命令"
            ),
            "提示档不再记成 ✗"
        );
        assert!(jishu_command_check_pass(
            "提示：npm 全局 bin 不可用——非标准 npm 安装位置，jishu 命令无法自动管理"
        ));
        assert!(
            !jishu_command_check_pass("异常：pi cli.js 缺失（~/.jishu-agent 未部署或损坏）"),
            "异常仍是失败"
        );
        assert!(
            !jishu_command_check_pass("已自愈/下次启动自愈：shim 待写入（C:\\u\\bin\\jishu.cmd）"),
            "待自愈仍是失败"
        );
    }

    /// 需求17（03-实施计划 1.2）：体检的 hub 目录要问 `hub_home()`——显式设了
    /// `JISHU_HUB_HOME` 就检查那份数据目录，不再自己拼用户主目录下的
    /// `~/.jishu-hub`（修复前查的是真实 home：机器上有 `~/.jishu-hub` 时
    /// pass 是 true，两条断言都红）。
    #[test]
    fn check_hub_dir_follows_jishu_hub_home() {
        let _guard = crate::agent::manifest::env_test_lock()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let tmp = tempfile::tempdir().expect("临时目录");
        let target = tmp.path().join("hub-home");
        std::env::set_var("JISHU_HUB_HOME", &target);
        let r = check_hub_dir(false).unwrap();
        std::env::remove_var("JISHU_HUB_HOME");
        assert!(!r.pass, "指向的数据目录不存在时要报 ✗：{}", r.name);
        let detail = r.detail.unwrap_or_default();
        assert!(
            detail.contains(&target.to_string_lossy().to_string().replace('\\', "/"))
                || detail.contains(target.to_string_lossy().as_ref()),
            "体检说的问题要指向 JISHU_HUB_HOME 里的那个目录，实际说的是：{detail}"
        );
    }
}
