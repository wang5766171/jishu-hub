//! 引擎安装 / 版本对比 / 安装结果汇总——自 `mod.rs` 纯搬迁（拆分任务 F3）：
//! `pi install` / 预检回滚共用的安装类子进程入口与期限、内置扩展自愈安装、
//! 池内实装版本对比、安装结果汇总与部署收尾，以及测它们的内联测试。
//! 角色trait 实现、capabilities()、身份提示词仍在 [`crate::agent::jishu_self`]。

use super::builtin_extensions;
use super::parse_npm_source;
use super::pi_config_dir;
use super::pi_package_args;
use super::pi_runtime;
use super::JishuSelfAgent;

/// 测试可缩短安装类子进程的期限（毫秒；0 = 用默认值）。生产代码不含这段。
#[cfg(test)]
static INSTALL_COMMAND_TIMEOUT_MS_FOR_TEST: std::sync::atomic::AtomicU64 =
    std::sync::atomic::AtomicU64::new(0);

pub(crate) fn install_command_timeout() -> std::time::Duration {
    #[cfg(test)]
    {
        let millis = INSTALL_COMMAND_TIMEOUT_MS_FOR_TEST.load(std::sync::atomic::Ordering::Relaxed);
        if millis > 0 {
            return std::time::Duration::from_millis(millis);
        }
    }
    crate::process_command::INSTALL_COMMAND_TIMEOUT
}

impl JishuSelfAgent {
    /// v0.9.7 需求3 C2-②：市场安装通道复用（原仅启动自愈用，改 pub(crate)）。
    /// v0.10.2 需求3：四条安装路（启动自愈 / 检查更新→更新 / 市场安装 / 手动
    /// 安装）经这里共拿安装互斥闸——两个安装程序同时装同一个包会把包装坏，
    /// 堵在拿锁这一层；拿锁期间挡新引擎、清空预热池，装完（含失败、出错）放
    /// 行。持锁方改调 [`Self::run_pi_package_command_locked`]。
    pub(crate) async fn run_pi_package_command(
        action: &str,
        source: &str,
    ) -> Result<String, String> {
        let _guard =
            super::install_gate::InstallGuard::acquire(&format!("{action} {source}")).await?;
        Self::run_pi_package_command_locked(action, source).await
    }

    /// [`Self::run_pi_package_command`] 的持锁形态：调用方已拿
    /// [`super::install_gate::InstallGuard`]（自愈整轮、完整性修复链），不重复拿锁。
    pub(crate) async fn run_pi_package_command_locked(
        action: &str,
        source: &str,
    ) -> Result<String, String> {
        let runtime = pi_runtime::resolve_pi_runtime()
            .map_err(|e| format!("Failed to resolve Pi runtime: {e}"))?;

        let args = pi_package_args(&runtime.base_args, action, source);

        let mut cmd =
            crate::os_adapter::shell::shell_command(&runtime.program.to_string_lossy(), args);
        // 装包 / 卸包落在这个构建自己的智能体目录里（不传的话引擎按它的缺省落到安装版那一份）。
        pi_runtime::with_agent_dir_envs(&mut cmd);
        cmd.current_dir(std::env::current_dir().unwrap_or_default());

        #[cfg(target_os = "windows")]
        crate::process_command::tokio_no_window(&mut cmd);

        // 评审修复轮 R3：安装子进程有期限——到期没结束就结束它的进程树、报错。
        let what = match action {
            "install" => format!("安装 {source}"),
            "uninstall" => format!("卸载 {source}"),
            other => format!("pi {other} {source}"),
        };
        let spawn_action = action.to_string();
        let spawn_source = source.to_string();
        let output = Self::run_install_command(cmd, &what, move |e| {
            format!("Failed to run pi {spawn_action} {spawn_source}: {e}")
        })
        .await?;

        if output.status.success() {
            Ok(String::from_utf8_lossy(&output.stdout).to_string())
        } else {
            Err(format!(
                "pi {action} {source} failed: {}",
                String::from_utf8_lossy(&output.stderr)
            ))
        }
    }

    /// `pi install`、预检与回滚的 `npm install` / `npm uninstall`：跑安装类子
    /// 进程并带期限（规则见 [`crate::process_command::run_bounded_command`]，
    /// 期限见 [`crate::process_command::INSTALL_COMMAND_TIMEOUT`]）。测试可以缩
    /// 短期限（[`install_command_timeout`]）。
    pub(super) async fn run_install_command(
        cmd: tokio::process::Command,
        what: &str,
        spawn_error: impl FnOnce(String) -> String,
    ) -> Result<std::process::Output, String> {
        crate::process_command::run_bounded_command(
            cmd,
            what,
            spawn_error,
            install_command_timeout(),
        )
        .await
    }

    /// v0.9.5 需求5：内置 pi 扩展包逐个幂等安装（缺哪个装哪个；单包失败
    /// 记 warn 继续下一个——启动自愈下轮重试，不阻断 hub 启动）。探测与 mcp
    /// 同口径（node_modules 目录名含 scoped 包的 @scope/ 层级）且**校验版本**：
    /// pi resolve 对「已注册但版本不匹配」的包判 needsInstall，PI_OFFLINE 下
    /// 静默跳过 → 扩展整个不装载——故装了旧版本也必须重装到钉定版本。
    /// v0.10.0 需求13：装了比钉定版本新的（用户手动更新过）不动，只重装旧的。
    ///
    /// v0.9.8 评审修复轮 R2：装成了哪些、哪些失败了，分开放进返回值。此前
    /// 有任一个包失败就整体返回 Err，装成了的那几个包的信息随之丢失，调用方
    /// 当作「什么都没装」跳过注册同步——被冲突确认停用的内置包，注册表会被
    /// 下一次同步悄悄补回。只有连运行数据目录都定位不到才是 Err。
    pub async fn ensure_pi_extensions_installed() -> Result<PiExtensionsInstallOutcome, String> {
        let Some(base) = pi_config_dir() else {
            return Err("cannot resolve ~/.jishu-agent/agent directory".to_string());
        };
        let root = std::path::Path::new(&base).join("npm").join("node_modules");
        // v0.10.2 需求3：先无锁快判——全都不少于钉定版本就不拿锁、
        // 不清预热池（每次启动都过这里，健康路径必须零代价）。
        let needs_install = |root: &std::path::Path| {
            builtin_extensions()
                .iter()
                .any(|(source, dir_name, _)| !builtin_package_up_to_date(root, dir_name, source))
        };
        if !needs_install(&root) {
            return Ok(PiExtensionsInstallOutcome::default());
        }
        // 拿安装锁（等到了再判一遍——可能等锁的前一个已经把它装好）、装期间
        // 挡新引擎、清空预热池。锁不可重入：循环里用 `_locked` 形态。
        let guard = super::install_gate::InstallGuard::acquire("内置扩展自愈").await?;
        let mut results: Vec<(&'static str, Result<String, String>)> = Vec::new();
        for (source, dir_name, _display) in builtin_extensions() {
            if builtin_package_up_to_date(&root, dir_name, source) {
                continue;
            }
            results.push((
                source,
                Self::run_pi_package_command_locked("install", source).await,
            ));
        }
        let outcome = summarize_install_results(results);
        // v0.10.2 需求3：装上了就真起一次引擎试装载；
        // 报装载失败 → 认包、修一次（同一把锁内，现场不会被并发安装冲掉）。
        if !outcome.installed.is_empty() {
            if let Err(e) = super::integrity::verify_after_install_locked(&guard).await {
                log::warn!("[pi-ext] 内置扩展装完核对未通过（已尝试修复一次）: {e}");
            }
        }
        Ok(outcome)
    }

    /// 自愈结果的后处理：只要装上了任何包，就同步运行时配置与注册表；有
    /// 失败的包只告警（下轮启动自愈重试）。三处调用方（启动自愈、手动安装、
    /// 安装器的 install-agent）共用这一处。
    pub fn apply_install_outcome(outcome: &PiExtensionsInstallOutcome) {
        if !outcome.installed.is_empty() {
            crate::extension_deploy::ensure_subagents_runtime_config();
            crate::agent::plugin::sync_pi_packages_with_plugins();
        }
        if !outcome.failed.is_empty() {
            log::warn!(
                "[pi-ext] 部分内置扩展包安装推迟（下次启动自愈重试）: {}",
                outcome.failed.join("; ")
            );
        }
    }
}

/// [`JishuSelfAgent::ensure_pi_extensions_installed`] 的结果：装成了哪些、
/// 哪些失败了，分开给——调用方据前者决定要不要同步注册，据后者决定怎么
/// 告警，两者互不吞并。
#[derive(Debug, Default, PartialEq, Eq)]
pub struct PiExtensionsInstallOutcome {
    /// 这次真正装上（或升到钉定版本）的包，钉定源。
    pub installed: Vec<&'static str>,
    /// 没装上的包及原因（`源: 原因`）。
    pub failed: Vec<String>,
}

/// 池里某个包实际装着的版本（`<池根>/<包目录>/package.json` 的 `version`）；
/// 目录不在或清单读不出来 → None。
fn package_version_in(root: &std::path::Path, dir_name: &str) -> Option<String> {
    std::fs::read_to_string(root.join(dir_name).join("package.json"))
        .ok()
        .and_then(|c| serde_json::from_str::<serde_json::Value>(&c).ok())
        .and_then(|p| {
            p.get("version")
                .and_then(|v| v.as_str())
                .map(str::to_string)
        })
}

/// 池里某个包实际装着的版本。注册对齐、检查更新以它为准——引擎配置里登记的
/// 版本号只是安装当时的快照，会陈旧（v0.10.0 需求13）。
pub(crate) fn installed_package_version(pkg_dir: &str) -> Option<String> {
    let base = pi_config_dir()?;
    package_version_in(
        std::path::Path::new(&base)
            .join("npm")
            .join("node_modules")
            .as_path(),
        pkg_dir,
    )
}

/// 池里这个内置包要不要重装：实装版本**不低于**钉定版本就不用动。经
/// parse_npm_source 取钉定版本（第三轮评审修复：rsplit 对 scoped 无版本源会解出
/// "scope/pkg" 当版本——此处消费钉定源恒带版本，换 helper 防未来加无版本源时
/// 引爆同款）。
///
/// v0.10.0 需求13：修前要求完全相等——内置包手动更新后（实装比钉定版本新），
/// 每次启动自愈都把它重装回钉定版本，手动更新留不住。装着比钉定版本新的是用户
/// 自己更新的结果，不动；比钉定版本旧的（或读不出版本）照旧重装到钉定版本。
fn builtin_package_up_to_date(root: &std::path::Path, dir_name: &str, source: &str) -> bool {
    let pinned_ver = parse_npm_source(source).1;
    package_version_in(root, dir_name).is_some_and(|v| version_at_least(&v, &pinned_ver))
}

/// 实装版本是否「不低于」钉定版本：按 `.` 分段逐段数值比较（段缺失补 0，第一处
/// 不同定大小）。任一段不是数字（预发布后缀之类）比不出大小，只认完全相等。
fn version_at_least(installed: &str, pinned: &str) -> bool {
    let nums = |s: &str| -> Option<Vec<u64>> {
        s.trim()
            .split('.')
            .map(|seg| seg.parse::<u64>().ok())
            .collect()
    };
    match (nums(installed), nums(pinned)) {
        (Some(a), Some(b)) => {
            let len = a.len().max(b.len());
            (0..len)
                .map(|i| {
                    (
                        a.get(i).copied().unwrap_or(0),
                        b.get(i).copied().unwrap_or(0),
                    )
                })
                .find(|(x, y)| x != y)
                .is_none_or(|(x, y)| x > y)
        }
        _ => installed.trim() == pinned.trim(),
    }
}

#[cfg(test)]
mod builtin_version_tests {
    use super::*;

    /// v0.10.0 需求13：手动更新过的内置包（实装比钉定版本新）启动自愈不动它；
    /// 没装、装着旧版、读不出版本的照旧重装。
    #[test]
    fn self_heal_keeps_a_manually_updated_builtin() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let write = |version: &str| {
            std::fs::create_dir_all(root.join("pi-lens")).unwrap();
            std::fs::write(
                root.join("pi-lens").join("package.json"),
                format!(r#"{{"version":"{version}"}}"#),
            )
            .unwrap();
        };
        let source = "npm:pi-lens@4.3.0";
        assert!(
            !builtin_package_up_to_date(root, "pi-lens", source),
            "没装 → 重装"
        );
        write("4.2.0");
        assert!(
            !builtin_package_up_to_date(root, "pi-lens", source),
            "装着旧版 → 重装"
        );
        write("4.3.0");
        assert!(
            builtin_package_up_to_date(root, "pi-lens", source),
            "钉定版本 → 不动"
        );
        write("4.5.3");
        assert!(
            builtin_package_up_to_date(root, "pi-lens", source),
            "手动更新过 → 不动"
        );
        write("not-a-version");
        assert!(
            !builtin_package_up_to_date(root, "pi-lens", source),
            "读不出版本 → 重装"
        );
    }

    #[test]
    fn version_at_least_compares_numeric_segments() {
        assert!(version_at_least("4.5.3", "4.3.0"));
        assert!(version_at_least("4.3", "4.3.0"), "段缺失补 0");
        assert!(version_at_least("5.0.0", "4.99.0"), "第一段大的更大");
        assert!(!version_at_least("4.2.0", "4.3.0"));
        assert!(!version_at_least("4.5.3", "5.0.0"));
        assert!(
            !version_at_least("4.6.0-beta.1", "4.3.0"),
            "比不出大小只认相等"
        );
        assert!(version_at_least("4.6.0-beta.1", "4.6.0-beta.1"));
    }
}

/// 逐包结果汇总（纯函数）：装成的进 `installed`、失败的进 `failed`。
fn summarize_install_results(
    results: Vec<(&'static str, Result<String, String>)>,
) -> PiExtensionsInstallOutcome {
    let mut outcome = PiExtensionsInstallOutcome::default();
    for (source, result) in results {
        match result {
            Ok(_) => {
                log::info!("[pi-ext] installed {source}");
                outcome.installed.push(source);
            }
            Err(e) => {
                log::warn!("[pi-ext] install {source} deferred: {e}");
                outcome.failed.push(format!("{source}: {e}"));
            }
        }
    }
    outcome
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    /// v0.9.8 评审修复轮 R2：内置包自愈的结果把「装成了哪些」和「哪些失败了」
    /// 分开给。修前任一包失败就整体返回 Err——装成了的包随之丢失，调用方当作
    /// 什么都没装、跳过注册同步。
    #[test]
    fn partial_install_failure_still_reports_installed() {
        let outcome = summarize_install_results(vec![
            ("npm:a@1", Ok("installed a".to_string())),
            ("npm:b@1", Err("network down".to_string())),
            ("npm:c@1", Ok(String::new())),
        ]);
        assert_eq!(
            outcome.installed,
            vec!["npm:a@1", "npm:c@1"],
            "装成的两个不能被失败的那个吞掉"
        );
        assert_eq!(outcome.failed, vec!["npm:b@1: network down".to_string()]);
        // 调用方的决策口径：装了任何包就要同步。
        assert!(!outcome.installed.is_empty() && !outcome.failed.is_empty());

        let all_failed = summarize_install_results(vec![("npm:b@1", Err("x".to_string()))]);
        assert!(all_failed.installed.is_empty());
        assert_eq!(all_failed.failed.len(), 1);
        let all_ok = summarize_install_results(vec![("npm:a@1", Ok(String::new()))]);
        assert!(all_ok.failed.is_empty());
        assert_eq!(
            summarize_install_results(Vec::new()),
            PiExtensionsInstallOutcome::default()
        );
    }

    // ── 评审修复轮 R3：安装类子进程有期限 ───────────────────────────────────

    /// 串行化所有会改 [`INSTALL_COMMAND_TIMEOUT_MS_FOR_TEST`] 的测试：开关是
    /// 进程级单例，两条测试并行时一条守卫的析构（写回 0）会踩掉另一条刚写入
    /// 的值，它读到 0 就回落生产默认的 600 秒。
    static INSTALL_TIMEOUT_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

    /// 测试期间缩短安装类子进程的期限（毫秒），离开作用域恢复默认。构造时
    /// 取得进程级锁（[`INSTALL_TIMEOUT_LOCK`]），同一时刻只有一条测试在改
    /// 这个全局开关；析构先写回 0，锁随字段 drop 在其后才释放。
    pub(crate) struct InstallTimeoutGuard {
        _timeout_lock: std::sync::MutexGuard<'static, ()>,
    }

    impl InstallTimeoutGuard {
        pub(crate) fn arm(millis: u64) -> Self {
            let _timeout_lock = INSTALL_TIMEOUT_LOCK
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            INSTALL_COMMAND_TIMEOUT_MS_FOR_TEST.store(millis, std::sync::atomic::Ordering::Relaxed);
            Self { _timeout_lock }
        }
    }

    impl Drop for InstallTimeoutGuard {
        fn drop(&mut self) {
            INSTALL_COMMAND_TIMEOUT_MS_FOR_TEST.store(0, std::sync::atomic::Ordering::Relaxed);
        }
    }

    /// 假的安装进程：拉起一个子进程，把两个进程号写进 `pid_file`，然后一直
    /// 不退出（网络不通、安装源在等凭据时的样子）。
    fn hanging_installer(pid_file: &std::path::Path) -> tokio::process::Command {
        let pid_file = serde_json::to_string(&pid_file).unwrap();
        let script = format!(
            "const cp = require('child_process'); const fs = require('fs'); \
             const grand = cp.spawn(process.execPath, ['-e', 'setTimeout(function () {{}}, 600000)'], {{ stdio: 'ignore' }}); \
             fs.writeFileSync({pid_file}, process.pid + ' ' + grand.pid); \
             setTimeout(function () {{}}, 600000);"
        );
        let mut command = tokio::process::Command::new("node");
        command.arg("-e").arg(script);
        command
    }

    /// 评审修复轮 R3：安装子进程挂住——到期限就结束它的整棵进程树，报一条中
    /// 文错误，「在途」到此为止。修前没有期限，这个等待永远不返回。
    #[tokio::test]
    async fn install_command_that_hangs_is_killed_with_its_tree_and_reported() {
        let _guard = InstallTimeoutGuard::arm(400);
        let dir = tempfile::tempdir().unwrap();
        let pid_file = dir.path().join("pids");

        let started = std::time::Instant::now();
        let command = hanging_installer(&pid_file);
        let outcome = tokio::time::timeout(
            std::time::Duration::from_secs(10),
            JishuSelfAgent::run_install_command(command, "安装 假的包", |e| e),
        )
        .await
        .expect("安装子进程必须有期限：挂住时到期返回，不能一直等");

        let err = outcome.expect_err("挂住的安装到期限应报错");
        assert!(err.contains("安装 假的包"), "{err}");
        assert!(err.contains("已强制结束"), "{err}");
        assert!(err.contains("网络"), "报错要说清最可能的原因：{err}");
        assert!(err.contains("仍未结束"), "{err}");
        assert!(
            started.elapsed() < std::time::Duration::from_secs(8),
            "到期即返回：{:?}",
            started.elapsed()
        );

        // 进程树确实被结束：假安装进程和它拉起的子进程都不在了。
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
        while !pid_file.exists() && std::time::Instant::now() < deadline {
            tokio::time::sleep(std::time::Duration::from_millis(25)).await;
        }
        let pids: Vec<u32> = std::fs::read_to_string(&pid_file)
            .unwrap()
            .split_whitespace()
            .map(|pid| pid.parse().unwrap())
            .collect();
        assert_eq!(pids.len(), 2, "假安装进程应记下自己和子进程的号");
        for pid in pids {
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
            while crate::process_control::is_process_running(pid)
                && std::time::Instant::now() < deadline
            {
                tokio::time::sleep(std::time::Duration::from_millis(50)).await;
            }
            assert!(
                !crate::process_control::is_process_running(pid),
                "进程 {pid} 应随进程树一起被结束"
            );
        }
    }

    /// 期限内结束的安装子进程：输出原样交回（成功与失败两种退出码）。
    #[tokio::test]
    async fn install_command_that_finishes_in_time_returns_its_output() {
        let _guard = InstallTimeoutGuard::arm(10_000);
        let mut command = tokio::process::Command::new("node");
        command.args(["-e", "console.log('installed')"]);
        let ok = JishuSelfAgent::run_install_command(command, "安装 假的包", |e| e)
            .await
            .unwrap();
        assert!(ok.status.success());
        assert!(String::from_utf8_lossy(&ok.stdout).contains("installed"));

        let mut command = tokio::process::Command::new("node");
        command.args(["-e", "console.error('boom'); process.exit(3)"]);
        let failed = JishuSelfAgent::run_install_command(command, "安装 假的包", |e| e)
            .await
            .unwrap();
        assert_eq!(failed.status.code(), Some(3));
        assert!(String::from_utf8_lossy(&failed.stderr).contains("boom"));
    }

    /// 程序起不来：按调用方的说法报错（不吞成「超时」）。
    #[tokio::test]
    async fn install_command_that_cannot_start_reports_the_callers_message() {
        let err = JishuSelfAgent::run_install_command(
            tokio::process::Command::new("jishu-no-such-installer-xyz"),
            "安装 假的包",
            |e| format!("安装程序不可用（{e}）"),
        )
        .await
        .expect_err("起不来应报错");
        assert!(err.starts_with("安装程序不可用（"), "{err}");
        assert!(!err.contains("超"), "{err}");
    }
}
