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
            // v0.10.3 需求33：pi install 把源写进池 package.json 时存成 `^x.y.z`——
            // 内置包不允许有浮动空间，装完就地改写成精确版本（其余条目不动）。
            if action == "install" {
                pin_builtin_pool_versions_exact();
            }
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
        let mut results: Vec<(String, Result<String, String>)> = Vec::new();
        let mut stashed: Vec<String> = Vec::new();
        for (source, dir_name, _display) in builtin_extensions() {
            let plan = plan_builtin_package(&root, dir_name, source);
            let BuiltinPlan::Install { spec, why } = plan else {
                continue;
            };
            // v0.10.3 需求33：内置包绝不回落 latest——装的一定是带精确版本的 spec。
            if let Err(e) = assert_concrete_version(&spec) {
                log::error!("[pi-ext] 内置包 {dir_name} 不装：{e}（意图：{why}）");
                results.push((spec, Err(e)));
                continue;
            }
            log::info!("[pi-ext] 内置包 {dir_name} 要装到 {spec}：{why}");
            // v0.10.3 需求33：换版本前把此刻能装载的那份挪成 .last-good——装不上就放回去。
            if super::integrity::stash_last_good(dir_name).is_some() {
                stashed.push(dir_name.clone());
            }
            let result = Self::run_pi_package_command_locked("install", &spec).await;
            if result.is_ok() {
                // 装完核对据此判「装了仍对不上」才记 install_missed（没装过的不记）。
                super::integrity::note_install_attempted(dir_name, &spec);
            }
            results.push((spec, result));
        }
        // 装不上的：上一份能装载的副本放回去（不能让用户两头落空）。
        for (spec, result) in &results {
            if let Err(e) = result {
                let dir = parse_npm_source(spec).0;
                if stashed.iter().any(|d| d == &dir) && super::integrity::restore_last_good(&dir) {
                    log::warn!(
                        "[pi-ext] {dir} 装不上（{e}），已放回上一份能装载的副本（.last-good）"
                    );
                }
            }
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
    /// 这次真正装上（或换到意图版本）的包，实际装的 spec（内置包恒带精确版本）。
    pub installed: Vec<String>,
    /// 没装上的包及原因（`spec: 原因`）。
    pub failed: Vec<String>,
}

/// 池里某个包实际装着的版本（`<池根>/<包目录>/package.json` 的 `version`）；
/// 目录不在或清单读不出来 → None。
pub(crate) fn package_version_in(root: &std::path::Path, dir_name: &str) -> Option<String> {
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

/// v0.10.3 需求33：一个内置包此刻的自愈判定。
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum BuiltinPlan {
    /// 不动：装着 == 意图版本，或（没有手动记录时）装着在允许范围 [钉版, max) 内，
    /// 或「已判定与宿主不兼容、同一宿主版本同一意图不再重装」。
    UpToDate {
        installed: String,
        intent: String,
        note: String,
    },
    /// 要装到 `spec`（恒带精确版本——绝不 latest）；`why` 进日志与横幅。
    Install { spec: String, why: String },
}

/// 意图版本：有**有效**的手动更新记录就是它，否则是清单钉版。
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct BuiltinIntent {
    pub version: String,
    /// 来自手动更新记录（false = 清单钉版）。
    pub manual: bool,
}

/// 装着的版本在不在允许范围 [钉版, max) 内（没写 max = 不设上界）。
/// 比不出大小的（预发布后缀之类）只认与钉版相等。
pub(crate) fn version_in_range(installed: &str, pin: &str, max: Option<&str>) -> bool {
    if installed.trim() == pin.trim() {
        return true;
    }
    if !version_at_least(installed, pin) {
        return false;
    }
    match max {
        Some(max) => version_at_least(max, installed) && installed.trim() != max.trim(),
        None => true,
    }
}

/// 意图版本（纯读 + 一处补记 + 一处撤销）：
/// - 手动更新记录（`extensions.db` 的 `manual_version`）有效 = 不低于钉版且在允许范围内 → 它；
///   失效（钉版追上去了 / 超出允许范围）→ 清掉记录、告警、回到钉版；
///   有效但装着 == 钉版 **且** 注册串 == 钉版 → **视为已撤销**（批次04 D8 兜底支：用户已经回到
///   钉版——终端 `pi install` 装回、或旧版「卸载更新」改写出的钉版号记录），清记录、回钉版；
///   注册串仍是手动版的（只是池目录被结算拖回去了）不判撤销，照旧按记录装回（不降级）；
/// - 没有记录、装着在允许范围内但 ≠ 钉版、且 pi 自己写的注册串（settings.json）正是
///   装着的版本——那是用户在终端 `pi install` 换的，hub 没见到，**补记**成手动更新记录
///   （只有这一处补记；之后它就是意图，自愈不降级）；
/// - 其余 → 清单钉版。
///
/// `installed` 给出池目录此刻装着的版本（读不出 → None）；传 None 不会补记、也不会判撤销。
pub(crate) fn intent_version_of(dir: &str, installed: Option<&str>) -> BuiltinIntent {
    let pin = super::JishuSelfAgent::pinned_source_for_package(dir)
        .map(|s| parse_npm_source(s).1)
        .unwrap_or_default();
    let max = super::builtin_max_version_of(dir);
    let pkg_key = format!("npm:{dir}");
    if let Some(manual) = crate::agent::extensions_db::manual_version_of(&pkg_key) {
        if !version_in_range(&manual, &pin, max.as_deref()) {
            log::warn!(
                "[pi-ext] {dir} 的手动更新记录 {manual} 已失效（钉版 {pin}，允许上界 {}）——清掉，意图回到钉版",
                max.as_deref().unwrap_or("无")
            );
            let _ = crate::agent::extensions_db::clear_manual_version(&pkg_key);
        } else if installed.is_some_and(|v| v.trim() == pin.trim())
            && super::pi_registry::registered_source_of(dir)
                .map(|s| parse_npm_source(&s).1)
                .is_some_and(|registered| registered.trim() == pin.trim())
        {
            // 批次04（D8）兜底：记录有效，但装着与注册串都已是钉版——用户已经回到钉版，
            // 这条记录没有可「装回」的东西了，视为已撤销。只有注册串也回到钉版才算：
            // 注册串仍是手动版的（只是池目录被结算拖回去了）走 else 支按记录装回，
            // 「自愈不降级」不被这支破坏。这支排在「按记录装回」之前判。
            log::info!(
                "[pi-ext] {dir} 的手动更新记录 {manual} 视为已撤销：装着 == 钉版 {pin} 且注册串同为钉版——清掉，意图回到钉版"
            );
            let _ = crate::agent::extensions_db::clear_manual_version(&pkg_key);
        } else {
            return BuiltinIntent {
                version: manual,
                manual: true,
            };
        }
    }
    if let Some(v) = installed {
        if v.trim() != pin.trim()
            && version_in_range(v, &pin, max.as_deref())
            && super::pi_registry::registered_source_of(dir)
                .map(|s| parse_npm_source(&s).1)
                .is_some_and(|registered| registered.trim() == v.trim())
        {
            log::info!(
                "[pi-ext] {dir} 装着 {v}（清单钉 {pin}）且注册串同为 {v}——按手动更新记账，自愈不动它"
            );
            let _ = crate::agent::extensions_db::record_manual_version(&pkg_key, v);
            return BuiltinIntent {
                version: v.trim().to_string(),
                manual: true,
            };
        }
    }
    BuiltinIntent {
        version: pin,
        manual: false,
    }
}

/// 池里这个内置包要不要动（v0.10.3 需求33 的规则，取代「不低于钉版就不动」）：
///
/// | 手动记录 | 装着 | 判定 |
/// |---|---|---|
/// | 有（有效） | == 记录 | 不动 |
/// | 有（有效） | ≠ 记录 / 没装 | 装到记录的版本（npm 结算把它拖回去了也不降级） |
/// | 无 | 在 [钉版, max) 内 | 不动（含 == 钉版） |
/// | 无 | ≥ max | **不对**——装回钉版（0.91.0 九工具形态会让 bg_wait 消失、白名单失效） |
/// | 无 | < 钉版 / 读不出 / 没装 | 装到钉版 |
///
/// 另：「已判定与宿主不兼容」且宿主版本、意图版本都没变 → 不再重装（见 integrity 的
/// `incompatible` 记录），带一句说明；「按意图装过一次仍对不上」且指纹没变 → 不再装。
fn builtin_package_plan(root: &std::path::Path, dir_name: &str, source: &str) -> BuiltinPlan {
    let pin = parse_npm_source(source).1;
    let installed = package_version_in(root, dir_name);
    let intent = intent_version_of(dir_name, installed.as_deref());
    let max = super::builtin_max_version_of(dir_name);
    if let Some(note) = super::integrity::skip_reason(dir_name, &intent.version) {
        return BuiltinPlan::UpToDate {
            installed: installed.unwrap_or_default(),
            intent: intent.version,
            note,
        };
    }
    match installed {
        Some(v) if v == intent.version => BuiltinPlan::UpToDate {
            installed: v,
            intent: intent.version,
            note: String::new(),
        },
        Some(v) if !intent.manual && version_in_range(&v, &pin, max.as_deref()) => {
            BuiltinPlan::UpToDate {
                installed: v,
                intent: intent.version,
                note: String::new(),
            }
        }
        Some(v) => {
            let why = if intent.manual {
                format!(
                    "装着 {v}，手动更新记录是 {}（被结算拖回去了也不降级）",
                    intent.version
                )
            } else if max.as_deref().is_some_and(|m| version_at_least(&v, m)) {
                format!(
                    "装着 {v} 超出允许范围 [钉版 {pin}, max {})",
                    max.unwrap_or_default()
                )
            } else {
                format!("装着 {v}，清单钉版 {pin}")
            };
            BuiltinPlan::Install {
                spec: format!("npm:{dir_name}@{}", intent.version),
                why,
            }
        }
        None => BuiltinPlan::Install {
            spec: format!("npm:{dir_name}@{}", intent.version),
            why: format!("未装（意图 {}）", intent.version),
        },
    }
}

/// [`Self::ensure_pi_extensions_installed`] 用的判定入口（锁外快判与锁内重判同一口径）。
pub(crate) fn plan_builtin_package(
    root: &std::path::Path,
    dir_name: &str,
    source: &str,
) -> BuiltinPlan {
    let plan = builtin_package_plan(root, dir_name, source);
    if let BuiltinPlan::UpToDate {
        installed,
        intent,
        note,
    } = &plan
    {
        if !note.is_empty() {
            log::info!(
                "[pi-ext] 内置包 {dir_name} 不动（装着 {installed}，意图 {intent}）：{note}"
            );
        }
    }
    plan
}

/// 池里这个内置包要不要重装：按 [`builtin_package_plan`] 的规则「不动」才算 up to date。
/// 经 parse_npm_source 取钉定版本（第三轮评审修复：rsplit 对 scoped 无版本源会解出
/// "scope/pkg" 当版本——此处消费钉定源恒带版本，换 helper 防未来加无版本源时
/// 引爆同款）。
///
/// v0.10.0 需求13 的「不低于钉版就不动」被 v0.10.3 需求33 收成「[钉版, max) 内不动、
/// 手动记录优先、≥ max 装回」。
fn builtin_package_up_to_date(root: &std::path::Path, dir_name: &str, source: &str) -> bool {
    matches!(
        builtin_package_plan(root, dir_name, source),
        BuiltinPlan::UpToDate { .. }
    )
}

/// v0.10.3 需求33：内置包的安装 spec 必须带**精确**版本——`npm:<pkg>@x.y.z`，版本段
/// 纯数字点分段；`latest` / `*` / `^` / `~` / 空一律拒绝。内置扩展绝不回落 latest：
/// 回落就等于把「钉死版本」交给别人定。四条安装路里凡是以 hub 身份装内置包的，
/// 都先过这里。
pub(crate) fn assert_concrete_version(spec: &str) -> Result<(), String> {
    let (name, ver) = parse_npm_source(spec);
    let concrete = !name.is_empty()
        && !ver.is_empty()
        && ver
            .split('.')
            .all(|seg| !seg.is_empty() && seg.chars().all(|c| c.is_ascii_digit()));
    if concrete {
        Ok(())
    } else {
        Err(format!(
            "内置扩展绝不回落 latest / 浮动版本：{spec} 不是精确版本"
        ))
    }
}

/// 实装版本是否「不低于」钉定版本：按 `.` 分段逐段数值比较（段缺失补 0，第一处
/// 不同定大小）。任一段不是数字（预发布后缀之类）比不出大小，只认完全相等。
pub(crate) fn version_at_least(installed: &str, pinned: &str) -> bool {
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

    /// 这些用例共用进程级锁串行（JISHU_HUB_HOME / HOME 是进程级环境变量）；home 与
    /// hub 数据目录都换成一次性的临时目录——`intent_version_of` 会读写
    /// `extensions.db`，不能碰用户真实的那份。
    struct HomeGuard {
        _env_lock: std::sync::MutexGuard<'static, ()>,
        _home: crate::agent::jishu_self::paths::TestHome,
        hub: tempfile::TempDir,
    }

    impl HomeGuard {
        fn new() -> Self {
            let env_lock = crate::agent::manifest::env_test_lock()
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            let home = crate::agent::jishu_self::paths::use_temp_home_for_test();
            let hub = tempfile::tempdir().unwrap();
            std::env::set_var("JISHU_HUB_HOME", hub.path());
            Self {
                _env_lock: env_lock,
                _home: home,
                hub,
            }
        }

        /// 临时 pi settings.json，注册串写成 `packages`。
        fn pi_settings(&self, packages: &[&str]) {
            let list: Vec<serde_json::Value> = packages
                .iter()
                .map(|p| serde_json::Value::String(p.to_string()))
                .collect();
            let path = self.hub.path().join("pi-settings.json");
            std::fs::write(&path, serde_json::json!({ "packages": list }).to_string()).unwrap();
            std::env::set_var("JISHU_PI_SETTINGS", &path);
        }
    }

    impl Drop for HomeGuard {
        fn drop(&mut self) {
            // 清理必须在放锁之前（字段按声明序 drop，先放的是锁）。
            std::env::remove_var("JISHU_PI_SETTINGS");
            std::env::remove_var("JISHU_HUB_HOME");
        }
    }

    fn lay(root: &std::path::Path, dir: &str, version: &str) {
        std::fs::create_dir_all(root.join(dir)).unwrap();
        std::fs::write(
            root.join(dir).join("package.json"),
            format!(r#"{{"name":"{dir}","version":"{version}"}}"#),
        )
        .unwrap();
    }

    const SUBAGENTS: &str = "npm:pi-subagents@0.90.0";

    fn up_to_date(plan: &BuiltinPlan) -> bool {
        matches!(plan, BuiltinPlan::UpToDate { .. })
    }

    /// v0.10.0 需求13（v0.10.3 需求33 收口后仍成立）：手动更新过的内置包（实装比钉定
    /// 版本新、在允许范围内）启动自愈不动它；没装、装着旧版、读不出版本的照旧重装。
    #[test]
    fn self_heal_keeps_a_manually_updated_builtin() {
        let _guard = HomeGuard::new();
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

    /// 需求33：手动更新记录是意图——池目录被 npm 结算拖回钉版了也按记录装回（不降级）；
    /// 没装按记录装；记录失效（超出允许范围）时清掉、回到钉版。
    #[test]
    fn manual_update_record_is_the_intent_and_self_heal_never_downgrades_it() {
        let _guard = HomeGuard::new();
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        crate::agent::extensions_db::ensure_schema().unwrap();
        crate::agent::extensions_db::record_manual_version("npm:pi-subagents", "0.90.5").unwrap();

        lay(root, "pi-subagents", "0.90.0");
        let plan = plan_builtin_package(root, "pi-subagents", SUBAGENTS);
        assert!(
            matches!(&plan, BuiltinPlan::Install { spec, why } if spec == "npm:pi-subagents@0.90.5" && why.contains("手动更新记录")),
            "被结算拖回钉版 → 装回手动记录的版本：{plan:?}"
        );
        std::fs::remove_dir_all(root.join("pi-subagents")).unwrap();
        let plan = plan_builtin_package(root, "pi-subagents", SUBAGENTS);
        assert!(
            matches!(&plan, BuiltinPlan::Install { spec, .. } if spec == "npm:pi-subagents@0.90.5"),
            "没装 → 按手动记录装：{plan:?}"
        );
        lay(root, "pi-subagents", "0.90.5");
        assert!(
            up_to_date(&plan_builtin_package(root, "pi-subagents", SUBAGENTS)),
            "装着 == 记录 → 不动"
        );

        // 记录超出允许范围（0.91.0 是 breaking）→ 失效，清掉；意图回到钉版——此时实装
        // 0.90.5 仍在允许范围内、没有记录 → 不动（交给断言报「装着 ≠ 意图」）；实装没了一样按
        // 钉版装。
        crate::agent::extensions_db::record_manual_version("npm:pi-subagents", "0.91.0").unwrap();
        let plan = plan_builtin_package(root, "pi-subagents", SUBAGENTS);
        assert!(
            up_to_date(&plan),
            "失效记录清掉后 0.90.5 在范围内 → 不动：{plan:?}"
        );
        assert_eq!(
            crate::agent::extensions_db::manual_version_of("npm:pi-subagents"),
            None,
            "失效记录被清掉"
        );
        std::fs::remove_dir_all(root.join("pi-subagents")).unwrap();
        let plan = plan_builtin_package(root, "pi-subagents", SUBAGENTS);
        assert!(
            matches!(&plan, BuiltinPlan::Install { spec, .. } if spec == "npm:pi-subagents@0.90.0"),
            "没装 → 按钉版装：{plan:?}"
        );
    }

    /// 需求33：允许范围 [钉版, max)——范围内没有手动记录的不动；≥ max（0.91.0 九工具
    /// breaking 形态漂进来）视为不对，装回钉版，说明里写明原因。
    #[test]
    fn drift_at_or_above_max_is_pulled_back_to_the_pin() {
        let _guard = HomeGuard::new();
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        crate::agent::extensions_db::ensure_schema().unwrap();

        lay(root, "pi-subagents", "0.90.5");
        assert!(
            up_to_date(&plan_builtin_package(root, "pi-subagents", SUBAGENTS)),
            "[钉版, max) 内、没有手动记录 → 不动"
        );
        lay(root, "pi-subagents", "0.91.0");
        let plan = plan_builtin_package(root, "pi-subagents", SUBAGENTS);
        assert!(
            matches!(&plan, BuiltinPlan::Install { spec, why } if spec == "npm:pi-subagents@0.90.0" && why.contains("超出允许范围")),
            "≥ max 视为不对，装回钉版：{plan:?}"
        );
        lay(root, "pi-subagents", "1.0.0");
        assert!(matches!(
            plan_builtin_package(root, "pi-subagents", SUBAGENTS),
            BuiltinPlan::Install { ref spec, .. } if spec == "npm:pi-subagents@0.90.0"
        ));
        // 没写 max 的内置包：上界不设，比钉版新的照旧不动。
        lay(root, "pi-lens", "4.9.9");
        assert!(up_to_date(&plan_builtin_package(
            root,
            "pi-lens",
            "npm:pi-lens@4.3.0"
        )));
    }

    /// 需求33：用户在终端 `pi install` 换的版本（hub 没见到，但 pi 自己写的注册串与实装
    /// 一致、且在允许范围内）——补记成手动更新记录，自愈不降级、断言不误报。
    #[test]
    fn terminal_pi_install_is_adopted_as_a_manual_update() {
        let _guard = HomeGuard::new();
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        crate::agent::extensions_db::ensure_schema().unwrap();
        lay(root, "pi-subagents", "0.90.5");
        _guard.pi_settings(&["npm:pi-subagents@0.90.5"]);

        assert!(
            up_to_date(&plan_builtin_package(root, "pi-subagents", SUBAGENTS)),
            "注册串 == 实装 → 不动"
        );
        assert_eq!(
            crate::agent::extensions_db::manual_version_of("npm:pi-subagents").as_deref(),
            Some("0.90.5"),
            "补记成手动更新记录"
        );
        assert_eq!(
            intent_version_of("pi-subagents", Some("0.90.5")),
            BuiltinIntent {
                version: "0.90.5".to_string(),
                manual: true
            }
        );
    }

    /// 需求33：注册串与实装对不上（结算拖动了实装、注册串没动）——不补记，意图仍是
    /// 钉版；范围内自愈不动（交给断言 / 横幅报出来）。
    #[test]
    fn mismatched_registry_is_not_adopted() {
        let _guard = HomeGuard::new();
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        crate::agent::extensions_db::ensure_schema().unwrap();
        lay(root, "pi-subagents", "0.90.5");
        _guard.pi_settings(&["npm:pi-subagents@0.90.0"]);
        assert!(up_to_date(&plan_builtin_package(
            root,
            "pi-subagents",
            SUBAGENTS
        )));
        assert_eq!(
            crate::agent::extensions_db::manual_version_of("npm:pi-subagents"),
            None,
            "注册串 ≠ 实装 → 不补记"
        );
        assert_eq!(
            intent_version_of("pi-subagents", Some("0.90.5")).version,
            "0.90.0"
        );
    }

    /// 需求33 批次04（D8 修法①）：「卸载更新」= 经 hub 把内置包装回钉版——显式撤销手动更新
    /// 记录：记录清掉、意图回到清单钉版（不是把记录改写成钉版号）、自愈随后不动。装的是别的
    /// 版本才照旧记成手动更新；非内置包不记也不清。
    #[test]
    fn uninstall_update_revokes_the_manual_record_and_returns_intent_to_the_pin() {
        let _guard = HomeGuard::new();
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        crate::agent::extensions_db::ensure_schema().unwrap();
        crate::agent::extensions_db::record_manual_version("npm:pi-subagents", "0.90.5").unwrap();
        lay(root, "pi-subagents", "0.90.0");
        _guard.pi_settings(&["npm:pi-subagents@0.90.0"]);

        // 插件中心内置件的垃圾桶 → reinstallRef(pi:钉版 source) → 装成功的记账入口。
        settle_builtin_version_after_install("pi-subagents", "0.90.0");
        assert_eq!(
            crate::agent::extensions_db::manual_version_of("npm:pi-subagents"),
            None,
            "卸载更新 = 撤销手动记录（清掉，不是改写成钉版号）"
        );
        assert_eq!(
            intent_version_of("pi-subagents", Some("0.90.0")),
            BuiltinIntent {
                version: "0.90.0".to_string(),
                manual: false
            },
            "意图回到清单钉版，不再带手动标记"
        );
        assert!(
            up_to_date(&plan_builtin_package(root, "pi-subagents", SUBAGENTS)),
            "自愈：装着 == 钉版 == 意图 → 不动（卸载更新不会被自愈撤销）"
        );

        // 对照：经 hub 装的是别的版本 → 照旧记手动更新。
        settle_builtin_version_after_install("pi-subagents", "0.90.5");
        assert_eq!(
            crate::agent::extensions_db::manual_version_of("npm:pi-subagents").as_deref(),
            Some("0.90.5")
        );
        // 对照：非内置包不记也不清。
        crate::agent::extensions_db::record_manual_version("npm:glimpseui", "1.2.3").unwrap();
        settle_builtin_version_after_install("glimpseui", "1.2.3");
        assert_eq!(
            crate::agent::extensions_db::manual_version_of("npm:glimpseui").as_deref(),
            Some("1.2.3"),
            "非内置包的记录不碰"
        );
    }

    /// 需求33 批次04（D8 修法②）：兜底一支——有手动记录、但装着 == 钉版 **且** 注册串 == 钉版
    /// （终端 `pi install` 装回钉版 / 旧版按钮改写出的钉版号记录）→ 视为已撤销：清记录、
    /// 意图回钉版；再判一次自愈仍停在钉版。
    #[test]
    fn manual_record_is_revoked_when_installed_and_registered_are_both_the_pin() {
        let _guard = HomeGuard::new();
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        crate::agent::extensions_db::ensure_schema().unwrap();
        crate::agent::extensions_db::record_manual_version("npm:pi-subagents", "0.90.5").unwrap();
        lay(root, "pi-subagents", "0.90.0");
        _guard.pi_settings(&["npm:pi-subagents@0.90.0"]);

        assert_eq!(
            intent_version_of("pi-subagents", Some("0.90.0")),
            BuiltinIntent {
                version: "0.90.0".to_string(),
                manual: false
            },
            "装着 == 钉版且注册串 == 钉版 → 视为已撤销，意图回钉版"
        );
        assert_eq!(
            crate::agent::extensions_db::manual_version_of("npm:pi-subagents"),
            None,
            "撤销 = 清记录"
        );
        assert!(
            up_to_date(&plan_builtin_package(root, "pi-subagents", SUBAGENTS)),
            "再触发一次自愈：装着 == 钉版 == 意图 → 不动"
        );
        assert_eq!(
            crate::agent::extensions_db::manual_version_of("npm:pi-subagents"),
            None,
            "第二次自愈不补记（装着 == 钉版不满足补记条件）"
        );
    }

    /// 需求33 批次04（D8 修法② 的护栏）：注册串仍是手动版（只是池目录被结算拖回钉版）——
    /// **不**判撤销，照旧按记录装回（自愈不降级不被兜底支破坏）。
    #[test]
    fn manual_record_stays_when_the_registry_still_points_at_the_manual_version() {
        let _guard = HomeGuard::new();
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        crate::agent::extensions_db::ensure_schema().unwrap();
        crate::agent::extensions_db::record_manual_version("npm:pi-subagents", "0.90.5").unwrap();
        lay(root, "pi-subagents", "0.90.0");
        _guard.pi_settings(&["npm:pi-subagents@0.90.5"]);

        assert_eq!(
            intent_version_of("pi-subagents", Some("0.90.0")),
            BuiltinIntent {
                version: "0.90.5".to_string(),
                manual: true
            },
            "注册串 ≠ 钉版 → 不判撤销，意图仍是手动记录"
        );
        assert_eq!(
            crate::agent::extensions_db::manual_version_of("npm:pi-subagents").as_deref(),
            Some("0.90.5"),
            "记录保留"
        );
        assert!(
            matches!(&plan_builtin_package(root, "pi-subagents", SUBAGENTS), BuiltinPlan::Install { spec, why }
                if spec == "npm:pi-subagents@0.90.5" && why.contains("不降级")),
            "被结算拖回钉版 → 按记录装回手动版：{:?}",
            plan_builtin_package(root, "pi-subagents", SUBAGENTS)
        );
    }

    /// 需求33：内置扩展绝不回落 latest——自愈要装的 spec 必须带精确版本；latest / 裸名 /
    /// 范围写法一律拒绝。
    #[test]
    fn assert_concrete_version_rejects_latest_and_ranges() {
        assert!(assert_concrete_version("npm:pi-subagents@0.90.0").is_ok());
        assert!(assert_concrete_version("npm:@juicesharp/rpiv-todo@2.11.0").is_ok());
        for bad in [
            "npm:pi-subagents@latest",
            "npm:pi-subagents",
            "npm:pi-subagents@*",
            "npm:pi-subagents@^0.90.0",
            "npm:pi-subagents@~0.90.0",
            "npm:pi-subagents@0.90.x",
            "npm:pi-subagents@0.90.0-beta.1",
        ] {
            let err = assert_concrete_version(bad).expect_err(bad);
            assert!(err.contains("绝不回落 latest"), "{bad}: {err}");
        }
        // 清单里五个内置包的钉定源全部过闸。
        for (source, _, _) in builtin_extensions() {
            assert_concrete_version(source).unwrap();
        }
    }

    /// 需求33 批次03：范围内最大正式版——latest 0.91.0 超上界时，目标应落在范围内那版
    /// （pi-subagents 现场：钉 0.90.0、max 0.91.0，范围内最新 0.90.x）。
    #[test]
    fn max_stable_in_range_picks_latest_below_max() {
        let versions: Vec<String> = ["0.72.0", "0.90.0", "0.90.7", "0.91.0"]
            .iter()
            .map(|s| s.to_string())
            .collect();
        assert_eq!(
            max_stable_in_range(&versions, "0.90.0", Some("0.91.0")),
            Some("0.90.7".to_string()),
            "latest 0.91.0 超上界，目标取范围内最大 0.90.7"
        );
        // 现场还有一形态：范围内只有钉版自己 → 目标 = 无可更新（None，调方回落钉版）。
        let only_pin: Vec<String> = ["0.72.0", "0.90.0", "0.91.0"]
            .iter()
            .map(|s| s.to_string())
            .collect();
        assert_eq!(
            max_stable_in_range(&only_pin, "0.90.0", Some("0.91.0")),
            None,
            "范围内没有高于钉版的版本 → None"
        );
    }

    /// 需求33 批次03（代定 E(需求33)-11）：没写 max 的内置包默认范围 = 同一 major
    /// （^钉版）——跨 major 的更新不进目标。
    #[test]
    fn max_stable_in_range_without_max_stays_in_same_major() {
        let versions: Vec<String> = ["1.4.0", "1.9.0", "1.10.0", "2.0.0", "2.5.0"]
            .iter()
            .map(|s| s.to_string())
            .collect();
        assert_eq!(
            max_stable_in_range(&versions, "1.4.0", None),
            Some("1.10.0".to_string()),
            "无 max 默认同 major：取 1.10.0，不跨到 2.x"
        );
    }

    /// 需求33 批次03：预发布一律不进目标（beta / rc 都排除）。
    #[test]
    fn max_stable_in_range_skips_prereleases() {
        let versions: Vec<String> = ["0.90.0", "0.90.5-beta.1", "0.91.0-rc.1", "0.91.0"]
            .iter()
            .map(|s| s.to_string())
            .collect();
        assert_eq!(
            max_stable_in_range(&versions, "0.90.0", Some("0.91.0")),
            None,
            "范围内高于钉版的只有预发布 → None（没有可更新）"
        );
        let versions: Vec<String> = ["0.90.0", "0.90.5-beta.1", "0.90.5"]
            .iter()
            .map(|s| s.to_string())
            .collect();
        assert_eq!(
            max_stable_in_range(&versions, "0.90.0", Some("0.91.0")),
            Some("0.90.5".to_string()),
            "同版本号的预发布不挡正式版"
        );
    }

    /// 需求33 批次03：可更新目标单一来源——内置包取允许范围内最新正式版（真清单），
    /// 非内置包 None（照旧 latest）；范围内空 → 回落钉版（= 没有可更新）。
    #[test]
    fn builtin_update_target_follows_allowed_range() {
        let versions: Vec<String> = ["0.72.0", "0.90.0", "0.90.7", "0.91.0"]
            .iter()
            .map(|s| s.to_string())
            .collect();
        assert_eq!(
            builtin_update_target_of("pi-subagents", &versions),
            Some("0.90.7".to_string()),
            "真清单：钉 0.90.0 × max 0.91.0 → 目标 0.90.7"
        );
        assert_eq!(
            builtin_update_target_of("left-pad", &versions),
            None,
            "非内置包不受清单管，照旧 npm latest"
        );
        let empty_range: Vec<String> = ["0.72.0", "0.91.0"].iter().map(|s| s.to_string()).collect();
        assert_eq!(
            builtin_update_target_of("pi-subagents", &empty_range),
            Some("0.90.0".to_string()),
            "范围内一个正式版都没有 → 钉版本身（视作没有可更新）"
        );
    }

    /// 需求33：市场更新 / 市场安装内置包的版本范围闸门——范围内放行，范围外拒绝并说清
    /// 范围；非内置包不管。
    #[test]
    fn builtin_update_refusal_enforces_the_allowed_range() {
        let _guard = HomeGuard::new();
        assert!(builtin_update_refusal("pi-subagents", "0.90.0").is_ok());
        assert!(builtin_update_refusal("pi-subagents", "0.90.7").is_ok());
        let err = builtin_update_refusal("pi-subagents", "0.91.0").unwrap_err();
        assert!(
            err.contains("[0.90.0 < 0.91.0]") && err.contains("0.91.0"),
            "{err}"
        );
        assert!(
            builtin_update_refusal("pi-subagents", "0.72.0").is_err(),
            "低于钉版也拒绝"
        );
        assert!(
            builtin_update_refusal("glimpseui", "99.0.0").is_ok(),
            "非内置包不拦"
        );
        // 经 hub 装到范围内别的版本才记手动记录；非内置包不记。
        settle_builtin_version_after_install("glimpseui", "99.0.0");
        settle_builtin_version_after_install("pi-subagents", "0.90.7");
        assert_eq!(
            crate::agent::extensions_db::manual_version_of("npm:glimpseui"),
            None
        );
        assert_eq!(
            crate::agent::extensions_db::manual_version_of("npm:pi-subagents").as_deref(),
            Some("0.90.7")
        );
    }

    /// 需求33：`pi install` 之后把池 package.json 里内置包的 `^x.y.z` 改写成精确版本
    /// （lock 根条目同步）；非内置条目不动；已经精确的再跑一遍什么都不改。池目录放在
    /// 临时 home 的真实位置（`<home>/.jishu-agent/agent/npm`），走生产入口。
    #[test]
    fn pin_builtin_pool_versions_exact_rewrites_only_builtins() {
        let _guard = HomeGuard::new();
        crate::agent::extensions_db::ensure_schema().unwrap();
        let npm_dir = std::path::Path::new(&pi_config_dir().unwrap()).join("npm");
        std::fs::create_dir_all(&npm_dir).unwrap();
        std::fs::write(
            npm_dir.join("package.json"),
            r#"{"name":"pi-extensions","dependencies":{"pi-lens":"^4.5.3","pi-subagents":"^0.90.0","@juicesharp/rpiv-todo":"~2.11.0","glimpseui":"^0.8.1","@juicesharp/rpiv-ask-user-question":"2.11.0","pi-web-access":"latest"}}"#,
        )
        .unwrap();
        std::fs::write(
            npm_dir.join("package-lock.json"),
            r#"{"packages":{"":{"dependencies":{"pi-lens":"^4.5.3","pi-subagents":"^0.90.0","glimpseui":"^0.8.1"}},"node_modules/pi-subagents":{"version":"0.90.0"}}}"#,
        )
        .unwrap();
        let rewritten = pin_builtin_pool_versions_exact();
        assert_eq!(
            rewritten,
            vec!["pi-subagents", "@juicesharp/rpiv-todo", "pi-lens"],
            "只改写三个带范围的内置条目，按清单顺序"
        );
        let pj: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(npm_dir.join("package.json")).unwrap())
                .unwrap();
        assert_eq!(
            pj["dependencies"]["pi-subagents"], "0.90.0",
            "lock 有精确版本 → 写 lock 的"
        );
        assert_eq!(
            pj["dependencies"]["pi-lens"], "4.5.3",
            "lock 没条目 → 取范围后面那段"
        );
        assert_eq!(
            pj["dependencies"]["@juicesharp/rpiv-todo"], "2.11.0",
            "~ 也改"
        );
        assert_eq!(
            pj["dependencies"]["@juicesharp/rpiv-ask-user-question"], "2.11.0",
            "已精确 → 不动"
        );
        assert_eq!(pj["dependencies"]["glimpseui"], "^0.8.1", "非内置条目不动");
        assert_eq!(
            pj["dependencies"]["pi-web-access"], "latest",
            "latest 改不了（非范围、lock 无条目）→ 不动"
        );
        let lock: serde_json::Value = serde_json::from_str(
            &std::fs::read_to_string(npm_dir.join("package-lock.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(
            lock["packages"][""]["dependencies"]["pi-subagents"], "0.90.0",
            "lock 根条目同步"
        );
        assert_eq!(
            lock["packages"][""]["dependencies"]["glimpseui"], "^0.8.1",
            "lock 非内置条目不动"
        );
        assert_eq!(
            lock["packages"]["node_modules/pi-subagents"]["version"], "0.90.0",
            "lock 的包条目不动"
        );
        // 幂等：再跑一遍什么都不改。
        assert!(pin_builtin_pool_versions_exact().is_empty());
        assert!(!pin_pool_dependency_exact(&npm_dir, "not-installed"));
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

/// v0.10.3 需求33：市场「更新」/「安装」把一个**内置包**换版本前的闸门——目标版本
/// 必须在允许范围 [钉版, max) 内：低于钉版会被自愈按钉版装回（白忙）、不低于上界
/// 是 hub 没适配过的形态（pi-subagents 0.91.0 九工具 breaking：bg_wait 消失、
/// jishu-subagent.toml 白名单失效）。非内置包不拦（用户自己的包随他）。通过 → Ok。
pub(crate) fn builtin_update_refusal(pkg: &str, version: &str) -> Result<(), String> {
    let Some(source) = JishuSelfAgent::pinned_source_for_package(pkg) else {
        return Ok(());
    };
    let pin = parse_npm_source(&source).1;
    let max = super::builtin_max_version_of(pkg);
    if version_in_range(version, &pin, max.as_deref()) {
        return Ok(());
    }
    let upper = max
        .as_deref()
        .map(|m| format!(" < {m}"))
        .unwrap_or_default();
    Err(format!(
        "{pkg} 是内置扩展，允许的版本范围是 [{pin}{upper}]；{version} 超出范围不装（低于钉版会被启动自愈装回，不低于上界是 hub 还没适配的形态）"
    ))
}

/// v0.10.3 需求33 批次03：**可更新目标单一来源**——内置包的「允许范围内的最大正式版」。
/// 输入包名 + npm 全量版本列表（镜像 `versions` 对象的键），输出 [`max_stable_in_range`]；
/// 范围内没有高于钉版的正式版 → 钉版本身（= 视作没有可更新，卡面与已是最新版同态）。
/// 非内置包 → None（调用方照旧用 npm latest，不受清单管）。
pub(crate) fn builtin_update_target_of(pkg: &str, npm_versions: &[String]) -> Option<String> {
    let source = JishuSelfAgent::pinned_source_for_package(pkg)?;
    let pin = parse_npm_source(source).1;
    let max = super::builtin_max_version_of(pkg);
    Some(max_stable_in_range(npm_versions, &pin, max.as_deref()).unwrap_or(pin))
}

/// 纯函数：版本列表里允许范围 [钉版, max) 内**严格高于钉版**的最大正式版。
/// - 预发布（带连字符后缀，如 0.91.0-beta.1）与非数字段一律排除；
/// - 没写 max 的内置包默认范围 = 同一 major 内（^钉版，代定 E(需求33)-11）；
/// - 范围内没有高于钉版的正式版 → None（没有可更新；调用方回落钉版 = 同态最新）。
pub(crate) fn max_stable_in_range(
    versions: &[String],
    pin: &str,
    max: Option<&str>,
) -> Option<String> {
    // ^钉版 的上界 = 下一 major 的 0.0（1.4.0 → [1.4.0, 2.0.0)）。
    let same_major_cap = || {
        let major = pin
            .trim()
            .split('.')
            .next()
            .and_then(|seg| seg.parse::<u64>().ok())?;
        Some(format!("{}.0.0", major.saturating_add(1)))
    };
    let cap = match max {
        Some(m) => Some(m.trim().to_string()),
        None => same_major_cap(),
    };
    // 严格高于钉版（数值序比较，两向）：钉版自身不算「可更新」。
    let strictly_above_pin = |v: &str| version_at_least(v, pin) && !version_at_least(pin, v);
    let mut best: Option<&String> = None;
    for v in versions {
        if is_stable_version(v) && strictly_above_pin(v) && version_in_range(v, pin, cap.as_deref())
        {
            let better = match best {
                None => true,
                Some(cur) => version_at_least(v, cur) && v.trim() != cur.trim(),
            };
            if better {
                best = Some(v);
            }
        }
    }
    best.cloned()
}

/// 正式版判定：剥掉构建元数据（+…）后没有连字符后缀（-…），且各段是纯数字。
/// 1.0.0、1.2 是正式；1.0.0-beta.1、next、abc 不是。
fn is_stable_version(version: &str) -> bool {
    let core = version.trim().split('+').next().unwrap_or("");
    if core.contains('-') || core.is_empty() {
        return false;
    }
    core.split('.')
        .all(|seg| !seg.is_empty() && seg.parse::<u64>().is_ok())
}

/// v0.10.3 需求33：用户经 hub（市场更新 / 市场安装 / 插件中心内置件的「卸载更新」）把内置包
/// 换到了 `version`——**装成功之后**的记账，它就是之后的意图版本（自愈不降级、修复优先按它）。
/// 非内置包不记。只在装成功后调。
///
/// 批次04（D8 修法①）：换到的是**钉版本身** = 「卸载更新」（还原钉版）——不记、反而**撤销**
/// 手动更新记录：清掉、意图回到清单钉版。修前这里无脑记：插件中心内置件的垃圾桶把钉版重装
/// 回去之后，记录被改写成钉版号，留一条「手动 == 钉版」的假记录——之后用户在终端换到范围内
/// 新版会被 `intent_version_of` 的「记录优先」支拦住、被自愈拽回钉版。经 hub 装回钉版就是撤销。
pub(crate) fn settle_builtin_version_after_install(pkg: &str, version: &str) {
    let Some(source) = JishuSelfAgent::pinned_source_for_package(pkg) else {
        return;
    };
    let version = version.trim();
    let pin = parse_npm_source(source).1;
    let pkg_key = format!("npm:{pkg}");
    if !version.is_empty() && version == pin.trim() {
        if crate::agent::extensions_db::manual_version_of(&pkg_key).is_some() {
            match crate::agent::extensions_db::clear_manual_version(&pkg_key) {
                Ok(()) => log::info!(
                    "[pi-ext] {pkg} 经 hub 装回钉版 {pin}——卸载更新 = 撤销手动更新记录，意图回到清单钉版"
                ),
                Err(e) => log::warn!(
                    "[pi-ext] {pkg} 装回钉版 {pin}，手动更新记录没清成（{e}）——下次自愈按兜底支（装着 == 钉版且注册串 == 钉版）清"
                ),
            }
        } else {
            log::info!(
                "[pi-ext] {pkg} 经 hub 装回钉版 {pin}（本就没有手动更新记录，意图仍是清单钉版）"
            );
        }
        return;
    }
    match crate::agent::extensions_db::record_manual_version(&pkg_key, version) {
        Ok(()) => log::info!("[pi-ext] {pkg} 记手动更新：{version}（之后自愈按它装回、不降级）"),
        Err(e) => log::warn!("[pi-ext] {pkg} 手动更新记录没写成（{e}）——下次按注册串补记"),
    }
}

/// 逐包结果汇总（纯函数）：装成的进 `installed`、失败的进 `failed`。
fn summarize_install_results(
    results: Vec<(String, Result<String, String>)>,
) -> PiExtensionsInstallOutcome {
    let mut outcome = PiExtensionsInstallOutcome::default();
    for (spec, result) in results {
        match result {
            Ok(_) => {
                log::info!("[pi-ext] installed {spec}");
                outcome.installed.push(spec);
            }
            Err(e) => {
                log::warn!("[pi-ext] install {spec} deferred: {e}");
                outcome.failed.push(format!("{spec}: {e}"));
            }
        }
    }
    outcome
}

// ── v0.10.3 需求33：内置包在池 package.json 里写精确版本 ──

/// `pi install` / `npm install` 把依赖写进池 `package.json` 时存成 `^x.y.z`（npm 的
/// save-prefix）——对 0.x 只允许 patch 漂移，对 ≥1.x 允许 minor / patch 漂移。池账本
/// 一浮动，任何一次 npm 结算（装别的包 / 卸别的包 / 完整性修复直装）都可能把内置包
/// 往别处拖（D5：12-22 两次装别的包让 npm 把 pi-subagents 从 0.90 拖回 0.72.0）。装完就地改写：内置包的条目一律写成**精确版本**
/// （与 lock 一致），其余条目不动。lock 根条目同步改，免得 npm 认为账本不同步。
/// 返回改写了哪些（包目录名）；已经精确的、读不出的、写不了的不算。幂等。
pub(crate) fn pin_builtin_pool_versions_exact() -> Vec<String> {
    let Some(agent_dir) = pi_config_dir() else {
        return Vec::new();
    };
    let npm_dir = std::path::Path::new(&agent_dir).join("npm");
    let mut rewritten = Vec::new();
    for (_, dir, _) in builtin_extensions() {
        if pin_pool_dependency_exact(&npm_dir, dir) {
            rewritten.push(dir.clone());
        }
    }
    if !rewritten.is_empty() {
        log::info!(
            "[pi-ext] 池 package.json 里内置包改写成精确版本：{}",
            rewritten.join(", ")
        );
    }
    rewritten
}

/// 把池 `npm/package.json` 与 `package-lock.json` 根条目里 `dir` 的依赖值从范围写法
/// （`^x.y.z` / `~x.y.z` / `>=x.y.z`）改成精确的 `x.y.z`（取范围后面那一段；lock 里
/// `node_modules/<dir>` 的 version 能读到就以它为准）。已是精确的、没有条目、或
/// 不是范围写法 → 不动、返回 false。
pub(crate) fn pin_pool_dependency_exact(npm_dir: &std::path::Path, dir: &str) -> bool {
    fn exact_of(range: &str, locked: Option<&str>) -> Option<String> {
        let body = range
            .trim()
            .trim_start_matches(|c: char| c == '^' || c == '~')
            .trim_start_matches(">=")
            .trim();
        // lock 里这个包的精确版本优先（lock 本就精确）；没有就用范围后面那一段。
        let exact = locked.unwrap_or(body);
        let numeric = exact
            .split('.')
            .all(|seg| !seg.is_empty() && seg.chars().all(|c| c.is_ascii_digit()));
        numeric.then(|| exact.to_string())
    }
    fn rewrite_value(
        path: &std::path::Path,
        get: impl Fn(&mut serde_json::Value) -> Option<&mut serde_json::Value>,
        exact: &str,
    ) -> bool {
        let Ok(content) = std::fs::read_to_string(path) else {
            return false;
        };
        let Ok(mut doc) = serde_json::from_str::<serde_json::Value>(&content) else {
            return false;
        };
        let Some(slot) = get(&mut doc) else {
            return false;
        };
        let Some(current) = slot.as_str() else {
            return false;
        };
        if current.trim() == exact {
            return false;
        }
        *slot = serde_json::Value::String(exact.to_string());
        match serde_json::to_string_pretty(&doc) {
            Ok(body) => match crate::util::atomic_write(path, body.as_bytes()) {
                Ok(()) => true,
                Err(e) => {
                    log::warn!("[pi-ext] 写 {} 失败: {e}", path.display());
                    false
                }
            },
            Err(e) => {
                log::warn!("[pi-ext] 序列化 {} 失败: {e}", path.display());
                false
            }
        }
    }
    // lock 里这个包的精确版本（lock 本就精确）。
    let locked = std::fs::read_to_string(npm_dir.join("package-lock.json"))
        .ok()
        .and_then(|c| serde_json::from_str::<serde_json::Value>(&c).ok())
        .and_then(|lock| {
            lock.get("packages")
                .and_then(|p| p.get(format!("node_modules/{dir}")))
                .or_else(|| lock.get("dependencies").and_then(|d| d.get(dir)))
                .and_then(|e| e.get("version"))
                .and_then(|v| v.as_str())
                .map(str::to_string)
        });
    let current = std::fs::read_to_string(npm_dir.join("package.json"))
        .ok()
        .and_then(|c| serde_json::from_str::<serde_json::Value>(&c).ok())
        .and_then(|pj| {
            pj.get("dependencies")
                .and_then(|d| d.get(dir))
                .and_then(|v| v.as_str())
                .map(str::to_string)
        });
    let Some(current) = current else {
        return false;
    };
    let Some(exact) = exact_of(&current, locked.as_deref()) else {
        return false;
    };
    let package_json = npm_dir.join("package.json");
    let changed = rewrite_value(
        &package_json,
        |doc| doc.get_mut("dependencies").and_then(|d| d.get_mut(dir)),
        &exact,
    );
    rewrite_value(
        &npm_dir.join("package-lock.json"),
        |doc| {
            doc.get_mut("packages")
                .and_then(|p| p.get_mut(""))
                .and_then(|root| root.get_mut("dependencies"))
                .and_then(|d| d.get_mut(dir))
        },
        &exact,
    );
    changed
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    /// v0.9.8 评审修复轮 R2：内置包自愈的结果把「装成了哪些」和「哪些失败了」
    /// 分开给。修前任一包失败就整体返回 Err——装成了的包随之丢失，调用方当作
    /// 什么都没装、跳过注册同步。
    #[test]
    fn partial_install_failure_still_reports_installed() {
        let spec = |s: &'static str| s.to_string();
        let outcome = summarize_install_results(vec![
            (spec("npm:a@1"), Ok("installed a".to_string())),
            (spec("npm:b@1"), Err("network down".to_string())),
            (spec("npm:c@1"), Ok(String::new())),
        ]);
        assert_eq!(
            outcome.installed,
            vec!["npm:a@1", "npm:c@1"],
            "装成的两个不能被失败的那个吞掉"
        );
        assert_eq!(outcome.failed, vec!["npm:b@1: network down".to_string()]);
        // 调用方的决策口径：装了任何包就要同步。
        assert!(!outcome.installed.is_empty() && !outcome.failed.is_empty());

        let all_failed = summarize_install_results(vec![(spec("npm:b@1"), Err("x".to_string()))]);
        assert!(all_failed.installed.is_empty());
        assert_eq!(all_failed.failed.len(), 1);
        let all_ok = summarize_install_results(vec![(spec("npm:a@1"), Ok(String::new()))]);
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
