use super::env_check::runtime_registry;

/// Whitelist for `install_agent_command`. The frontend only ever sends the
/// agents' built-in `install_hint` / `native_install_command` strings (and the
/// runtime install/update commands), all of which are fixed
/// `npm/winget/choco install <pkg>` or `winget upgrade <pkg>` patterns. Restricting to these patterns
/// closes the "execute arbitrary PowerShell" hole (K-HIGH-3 / original H1)
/// without affecting any current install flow.
fn is_allowed_install_command(cmd: &str) -> bool {
    fn safe_pkg(s: &str) -> bool {
        let s = s.trim();
        !s.is_empty()
            && !s.contains(char::is_whitespace)
            && s.chars().all(|c| {
                c.is_ascii_alphanumeric() || matches!(c, '@' | '/' | '.' | '_' | '-' | '+')
            })
    }
    if cmd == "jishu-hub-internal-install" {
        return true;
    }
    if runtime_registry()
        .iter()
        .any(|runtime| runtime.install_command == Some(cmd) || runtime.update_command == Some(cmd))
    {
        return true;
    }
    for prefix in [
        "npm install -g ",
        "winget install ",
        "winget upgrade ",
        "choco install ",
    ] {
        if let Some(rest) = cmd.strip_prefix(prefix) {
            return safe_pkg(rest);
        }
    }
    false
}

/// 该（已过白名单的）安装命令是否需要管理员权限。前端据此在触发
/// UAC 前弹应用内说明并征得用户同意（v0.7.4：升权原因先告知用户）。
#[tauri::command]
pub(crate) fn install_command_needs_elevation(command: String) -> Result<bool, String> {
    if !is_allowed_install_command(&command) {
        return Err(format!("Install command not allowed: {}", command));
    }
    Ok(crate::os_adapter::shell::command_requires_elevation(
        &command,
    ))
}

#[tauri::command]
pub(crate) async fn install_agent_command(
    app: tauri::AppHandle,
    command: String,
) -> Result<String, String> {
    if !is_allowed_install_command(&command) {
        return Err(format!("Install command not allowed: {}", command));
    }
    if command == "jishu-hub-internal-install" {
        return install_internal_jishu_agent(app).await;
    }
    let output = crate::os_adapter::shell::run_install_command(&command, None).await?;
    // v0.7.6 需求1：npm 全局安装成功后确保全局命令目录在用户 PATH——
    // Node 装到自定义路径的机器可能缺失该条目（Hub 显示已安装但命令行
    // 无法识别）。返回值带 [PATH_ADDED] 标记供前端弹提示；补全失败静默
    // 降级，不阻断安装结果。
    if command.starts_with("npm install -g") {
        if let Some(dir) = crate::os_adapter::path_env::ensure_npm_global_bin_on_user_path().await {
            return Ok(format!("{output}\n[PATH_ADDED]{dir}"));
        }
    }
    Ok(output)
}

// ── v0.9.7 需求1 T4：agent 运行时状态/初始化 IPC（引导页门控与版本横幅消费）──

/// 状态查询（无副作用）：`{state: ready|init_running|mismatch, recorded, expected, last_error}`。
/// `init-running` 表示启动钩子（或一键更新）正在跑；`last_error` 是最近一次
/// 安装失败的原因（需求8 装包后反馈：横幅据此告诉用户为什么没装上）。
#[tauri::command]
pub(crate) fn agent_runtime_status() -> Result<serde_json::Value, String> {
    let mut value = serde_json::to_value(crate::agent_runtime_init::current_state())
        .map_err(|e| e.to_string())?;
    if let serde_json::Value::Object(map) = &mut value {
        map.insert(
            "expected".to_string(),
            serde_json::json!(crate::agent::jishu_self::PI_AGENT_VERSION),
        );
        map.insert(
            "last_error".to_string(),
            serde_json::json!(crate::agent_runtime_init::last_error()),
        );
    }
    Ok(value)
}

/// 手动触发/失败重试（幂等；内部 ensure_agent_runtime——启动钩子在跑时返回
/// init-running 语义而非并发重入）。进度走 `agent-runtime-progress` 事件。
#[tauri::command]
pub(crate) async fn agent_runtime_init(app: tauri::AppHandle) -> Result<String, String> {
    let state = crate::agent_runtime_init::ensure_agent_runtime(&app).await?;
    match state {
        crate::agent_runtime_init::AgentRuntimeState::Ready => Ok("ready".to_string()),
        crate::agent_runtime_init::AgentRuntimeState::InitRunning { .. } => {
            Ok("init-running".to_string())
        }
        crate::agent_runtime_init::AgentRuntimeState::Mismatch { .. } => {
            // 安装序列刚完成（记录已写入）；下一次 status 查询即 ready。
            Ok("installed".to_string())
        }
    }
}

fn copy_dir_recursive(src: &std::path::Path, dst: &std::path::Path) -> std::io::Result<()> {
    if !dst.exists() {
        std::fs::create_dir_all(dst)?;
    }
    for entry in std::fs::read_dir(src)? {
        let entry = entry?;
        let src_path = entry.path();
        let dst_path = dst.join(entry.file_name());
        // Bundled npm workspaces contain directory junctions on Windows.
        // `DirEntry::file_type()` reports those as links, so follow the link
        // before deciding whether to recurse instead of passing a directory to
        // `fs::copy`, which fails with access denied (os error 5).
        if std::fs::metadata(&src_path)?.is_dir() {
            copy_dir_recursive(&src_path, &dst_path)?;
        } else {
            std::fs::copy(&src_path, &dst_path).map_err(|error| {
                std::io::Error::new(
                    error.kind(),
                    format!(
                        "failed to copy {} to {}: {error}",
                        src_path.display(),
                        dst_path.display()
                    ),
                )
            })?;
        }
    }
    Ok(())
}

/// v0.9.7 需求8 修复A：修复 zip 链路写坏的 npm workspace 链接（存量自愈）。
///
/// 坏形态 = `node_modules/<scope>/<pkg>`（或顶层 `<pkg>`）是一个**普通文件**，
/// 内容为指向 `packages/<X>` 的相对路径文本——pack-pi 早期 zip 把 workspace
/// junction 存成 symlink 条目，`extract_zip_to_temp` 不识别 symlink 把「目标
/// 路径文本」当文件内容写出、`copy_dir_recursive` 原样搬运所致。subagent 的
/// `dist/core` 散模块 import 这些包即 `Cannot find package`。修复 = 删坏文件，
/// 从 `packages/<X>` 实体拷贝回该位置。幂等：修过的位置是目录，判定自然不中。
/// 返回修复的条目数。
pub(crate) fn heal_workspace_links(agent_dir: &std::path::Path) -> Result<usize, String> {
    let node_modules = agent_dir.join("node_modules");
    if !node_modules.is_dir() {
        return Ok(0);
    }
    // 顶层与 @scope/ 两层（npm workspace 链接只出现在这两层；.bin 的
    // cmd-shim 是真文件，不在 healing 范围）。
    let mut scan_dirs: Vec<std::path::PathBuf> = vec![node_modules.clone()];
    for entry in std::fs::read_dir(&node_modules).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let p = entry.path();
        if p.is_dir() && entry.file_name().to_string_lossy().starts_with('@') {
            scan_dirs.push(p);
        }
    }
    let mut fixed = 0usize;
    for dir in scan_dirs {
        let entries = match std::fs::read_dir(&dir) {
            Ok(entries) => entries,
            Err(_) => continue,
        };
        for entry in entries.flatten() {
            let link_path = entry.path();
            let Some(target) = broken_link_target(&link_path, agent_dir) else {
                continue;
            };
            std::fs::remove_file(&link_path)
                .map_err(|e| format!("remove broken link {}: {e}", link_path.display()))?;
            copy_dir_recursive(&target, &link_path).map_err(|e| {
                format!(
                    "heal {} from {}: {e}",
                    link_path.display(),
                    target.display()
                )
            })?;
            fixed += 1;
            log::info!(
                "[agent-install] healed workspace link {} ← {}",
                link_path.display(),
                target.display()
            );
        }
    }
    Ok(fixed)
}

/// 判定「坏链接文件」并解出实体目标目录：内容是 <100 字节、无换行、以 `..`
/// 开头的相对路径（Windows zip 存反斜杠 / macOS 存正斜杠，统一按 `/` 解析），
/// 且按该文件所在目录解析后落在 agent_dir 内的现存目录（防穿越——workspace
/// 链接只指向自家 packages/）。真包不可能是百字节内的纯相对路径文本，四条件
/// 防误伤。
fn broken_link_target(
    link_path: &std::path::Path,
    agent_dir: &std::path::Path,
) -> Option<std::path::PathBuf> {
    let meta = std::fs::metadata(link_path).ok()?;
    if !meta.is_file() || meta.len() >= 100 {
        return None;
    }
    let content = std::fs::read_to_string(link_path).ok()?;
    let content = content.trim();
    if content.contains('\n') || content.contains('\r') || !content.starts_with("..") {
        return None;
    }
    let base = link_path.parent()?;
    let target = base.join(content.replace('\\', "/"));
    let canonical_target = target.canonicalize().ok()?;
    let canonical_base = agent_dir.canonicalize().ok()?;
    if !canonical_target.starts_with(&canonical_base) || !canonical_target.is_dir() {
        return None;
    }
    Some(canonical_target)
}

fn backup_managed_pi_runtime(target: &std::path::Path) -> Result<std::path::PathBuf, String> {
    let backup = target.join(format!(".runtime-backup-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&backup).map_err(|error| error.to_string())?;
    for name in ["packages", "node_modules"] {
        let current = target.join(name);
        if current.exists() {
            if let Err(error) = std::fs::rename(&current, backup.join(name)) {
                // 需求9 #7：逐项 rename 中途失败必须还原——否则前项（如
                // packages）只存在于隐藏 backup 目录，`~/.jishu-agent` 残缺，
                // probe 永败且重试恒败（0.9.6→0.9.7 卸载重装「提示未安装」
                // 候选 B）。restore 兼容部分还原（backup 里有什么还原什么）。
                let _ = restore_managed_pi_runtime(target, &backup);
                return Err(format!("Failed to back up {}: {error}", current.display()));
            }
        }
    }
    Ok(backup)
}

fn restore_managed_pi_runtime(
    target: &std::path::Path,
    backup: &std::path::Path,
) -> Result<(), String> {
    use crate::safe_delete::{DeleteOrigin, DeleteOptions, Outcome};
    // 安装回滚：把 hub 自己的运行时目录换回备份——随包 zip 可整份重装的东西，永久删（显式 opt-in）；
    // 根钉在运行时目录，阈值按运行时级（见 agent_runtime_init::RUNTIME_LIMITS），审计里记。
    let roots = [target.to_path_buf()];
    let opts = DeleteOptions::new(&roots, DeleteOrigin::system("运行时安装回滚"))
        .permanent()
        .limits(crate::agent_runtime_init::RUNTIME_LIMITS);
    let clear = |dir: &std::path::Path| match crate::safe_delete::delete(dir, &opts) {
        Outcome::NotFound | Outcome::Deleted(_) => Ok(()),
        Outcome::NeedsReview(r) => Err(r.describe()),
        Outcome::Rejected(r) => Err(r.describe()),
    };
    for name in ["packages", "node_modules"] {
        let current = target.join(name);
        if current.exists() {
            clear(&current).map_err(|error| error.to_string())?;
        }
        let previous = backup.join(name);
        if previous.exists() {
            std::fs::rename(&previous, &current).map_err(|error| error.to_string())?;
        }
    }
    let _ = clear(backup);
    Ok(())
}

async fn install_internal_jishu_agent(app: tauri::AppHandle) -> Result<String, String> {
    // 需求8 装包后反馈：有会话在跑就不换运行时（理由见
    // agent_runtime_init::install_runtime_locked）。
    if let Some(reason) = crate::pi_rpc_runtime::live_pi_session_block_reason() {
        return Err(reason);
    }
    // v0.9.7 需求1 T3（P0-2 附带修复）：手动安装改走 zip 解压入口，与启动钩子
    // 共用 extract——原硬编码散目录（res/third_party/pi-bundle）在 resources
    // 单 zip 化后必然报「bundled pi-bundle not found」。
    let temp_bundle = crate::agent_runtime_init::extract_bundled_runtime_for_manual_install(&app)?;
    let output = install_pi_bundle_from(&temp_bundle);
    let _ = crate::agent_runtime_init::clear_temp_bundle(&temp_bundle);
    let output = output?;
    // v0.9.5 需求11（pi 1.1.0）：MCP 接入改为 pi 原生 mcp.json 条目自愈
    //（幂等；失败不阻断——启动自愈与环境检测页手动安装兜底）。adapter
    // 扩展已退役，残留清理一并在 ensure 内完成。
    // 需求5：4 个 pi 扩展包同款确保 + 运行时配置 + packages 对齐。
    let mut summary =
        match crate::agent::jishu_self::JishuSelfAgent::ensure_native_mcp_entry().await {
            Ok(msg) => format!("{output}\n{msg}"),
            Err(e) => format!("{output}\nMCP native entry ensure skipped: {e}"),
        };
    match crate::agent::jishu_self::JishuSelfAgent::ensure_pi_extensions_installed().await {
        Ok(outcome) => {
            if !outcome.installed.is_empty() {
                summary = format!(
                    "{summary}\npi extensions installed: {:?}",
                    outcome.installed
                );
            }
            if !outcome.failed.is_empty() {
                summary = format!(
                    "{summary}\npi extensions install partially deferred: {}",
                    outcome.failed.join("; ")
                );
            }
            // 评审修复轮 R2：只要装上了包就同步（部分包失败不再让装成了的那
            // 几个跳过注册同步）。
            crate::agent::jishu_self::JishuSelfAgent::apply_install_outcome(&outcome);
        }
        Err(e) => summary = format!("{summary}\npi extensions install skipped: {e}"),
    }
    // v0.9.7 需求1：手动安装成功即写版本记录（状态命令立刻 Ready）。
    // 需求8 装包后反馈：与启动钩子 / CLI 共用写记录（带 healed 与运行时包指纹），
    // 先把这次用的 zip 的指纹算出来，否则写出的记录缺指纹、下次启动又重装。
    if let Some(record) = crate::agent_runtime_init::runtime_record_path() {
        let healed = record
            .parent()
            .and_then(|dir| heal_workspace_links(dir).ok())
            .is_some();
        if let Err(e) = crate::agent_runtime_init::write_record(&record, healed) {
            summary = format!("{summary}\nwrite runtime record failed: {e}");
        }
    }
    Ok(summary)
}

/// 核心：把 pi-bundle 源目录（散目录形态——zip 已先行解压到临时目录）安装到
/// ~/.jishu-agent（备份+覆盖+回滚）。
/// v0.7.2 需求 5 起 GUI 与 CLI 共用此内核；v0.9.7 需求1 起三方共用（启动钩子
/// ensure_agent_runtime / 环境检测页手动安装 / --install-agent CLI），保证安装
/// /更新 hub 时 agent 一致地落到用户目录。
pub(crate) fn install_pi_bundle_from(source: &std::path::Path) -> Result<String, String> {
    let target = crate::agent::jishu_self::pi_agent_dir().ok_or("Failed to get target dir")?;
    let message = install_pi_bundle_to(source, std::path::Path::new(&target))?;
    register_jishu_cli_shim(std::path::Path::new(&target));
    Ok(message)
}

/// [`install_pi_bundle_from`] 的内核，目标目录显式传入（单测用临时目录；
/// 生产入口都经 `install_pi_bundle_from`）。
/// 序列：备份 `packages` / `node_modules` → 引擎可执行文件改名挪开 → 复制 →
/// 成功删备份并清扫挪开的旧文件；失败把三样都放回去。只做文件操作——
/// `jishu` 命令 shim 的登记在生产入口里。
///
/// 改名挪开（v0.10.0 需求8 装包后反馈）：Windows 上正在运行的 exe 映像不能覆盖也
/// 不能删除，但可以改名。挪开的两份（v0.10.1 需求3 起）：新名字那一份
/// `bin/jishu-engine.exe`（正在运行的引擎），和改名前留下的 `bin/node.exe`——这次
/// 升级把它清掉。还在用它们的进程不打断，文件等它们退了再删（清扫）。规则在
/// `agent::jishu_self::engine_bin`。
pub(crate) fn install_pi_bundle_to(
    source: &std::path::Path,
    target: &std::path::Path,
) -> Result<String, String> {
    use crate::agent::jishu_self::engine_bin;
    if !source.exists() {
        return Err(format!(
            "bundled pi-bundle not found at {}",
            source.display()
        ));
    }
    if let Err(e) = std::fs::create_dir_all(target) {
        return Err(format!("Failed to create target directory: {}", e));
    }
    let _swap = crate::agent_runtime_init::enter_runtime_swap();
    // 需求9 #7：backup 自身失败时内部还原（见 backup_managed_pi_runtime），
    // 此处恢复 `?` 直传——旧残缺点已消除。
    let backup = backup_managed_pi_runtime(target)?;
    let parked = match engine_bin::park_running(target) {
        Ok(parked) => parked,
        Err(e) => {
            let _ = restore_managed_pi_runtime(target, &backup);
            return Err(e);
        }
    };
    if let Err(e) = copy_dir_recursive(source, target) {
        let _ = restore_managed_pi_runtime(target, &backup);
        engine_bin::unpark(parked);
        return Err(format!("Failed to copy bundled pi agent files: {}", e));
    }
    let _ = clear_backup_after_install(target, &backup);
    engine_bin::sweep_parked(target);
    Ok("Bundled Jishu Agent runtime installed.".to_string())
}

/// 装好后的运行时备份目录清掉（hub 自己刚建的、从随包 zip 可再生的东西：永久删，显式 opt-in，根 = 运行时目录）。
fn clear_backup_after_install(target: &std::path::Path, backup: &std::path::Path) -> Result<(), String> {
    crate::safe_delete::remove_under_permanently(
        backup,
        std::slice::from_ref(&target.to_path_buf()),
        crate::agent_runtime_init::RUNTIME_LIMITS,
        crate::safe_delete::DeleteOrigin::system("运行时安装后的备份清理"),
    )
    .map(|_| ())
}

/// 在 hub 安装目录创建 `jishu` CLI shim，指向 ~/.jishu-agent 的 pi cli.js。
/// hub 安装目录由 NSIS 加入 PATH（installer.nsh -AddToPath），故 `jishu` 命令行可用，
/// 替代 lite 版的 npm bin 全局注册。Windows 用 jishu.cmd，macOS/Linux 用无扩展脚本 +x。
fn register_jishu_cli_shim(agent_dir: &std::path::Path) {
    // v0.85.0 起产物为 dist/bundle/cli.js（上游 bundle 布局），旧安装为 dist/cli.js。
    let dist = agent_dir.join("packages").join("coding-agent").join("dist");
    let cli_js = [dist.join("bundle").join("cli.js"), dist.join("cli.js")]
        .into_iter()
        .find(|p| p.exists());
    let Some(cli_js) = cli_js else {
        return;
    };
    let exe_dir = match std::env::current_exe()
        .ok()
        .and_then(|e| e.parent().map(|p| p.to_path_buf()))
    {
        Some(d) => d,
        None => return,
    };
    let cli_display = cli_js.display();
    #[cfg(target_os = "windows")]
    {
        let shim = exe_dir.join("jishu.cmd");
        let content =
            format!("@echo off\r\nset PI_SKIP_VERSION_CHECK=1\r\nnode \"{cli_display}\" %*\r\n");
        let _ = std::fs::write(&shim, content);
    }
    #[cfg(not(target_os = "windows"))]
    {
        let shim = exe_dir.join("jishu");
        let content = format!("#!/bin/sh\nexec node \"{cli_display}\" \"$@\"\n");
        if std::fs::write(&shim, content).is_ok() {
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                if let Ok(meta) = std::fs::metadata(&shim) {
                    let mut perm = meta.permissions();
                    perm.set_mode(0o755);
                    let _ = std::fs::set_permissions(&shim, perm);
                }
            }
        }
    }
}

/// CLI 模式入口（v0.7.2 需求 5）：`Jishu Hub --install-agent`。v0.9.7 需求1 T2 起
/// NSIS POSTINSTALL 已删除，本入口保留为手动/边缘兜底；源改为 exe 旁的
/// pi-runtime.zip（与启动钩子同一资源形态），解压→安装→确保→写记录。
pub fn run_install_agent_cli() -> i32 {
    let exe = match std::env::current_exe() {
        Ok(e) => e,
        Err(e) => {
            eprintln!("[install-agent] current_exe failed: {e}");
            return 1;
        }
    };
    let exe_dir = exe.parent().unwrap_or(std::path::Path::new("."));
    let zip_candidates = [
        exe_dir.join("third_party").join("pi-runtime.zip"),
        exe_dir
            .join("_up_")
            .join("third_party")
            .join("pi-runtime.zip"),
    ];
    let Some(zip_path) = zip_candidates.into_iter().find(|p| p.exists()) else {
        eprintln!("[install-agent] FAILED: pi-runtime.zip not found next to exe");
        return 1;
    };
    let temp_bundle = match crate::agent_runtime_init::extract_zip_to_temp(&zip_path) {
        Ok(dir) => dir,
        Err(e) => {
            eprintln!("[install-agent] FAILED: {e}");
            return 1;
        }
    };
    let result = install_pi_bundle_from(&temp_bundle);
    let _ = crate::agent_runtime_init::clear_temp_bundle(&temp_bundle);
    match result {
        Ok(_) => {
            // v0.9.5 需求11：确保 pi 原生 mcp.json 条目（幂等；失败仅告警——
            // 首启后台与环境检测页手动安装兜底）。
            match tauri::async_runtime::block_on(
                crate::agent::jishu_self::JishuSelfAgent::ensure_native_mcp_entry(),
            ) {
                Ok(_) => {}
                Err(e) => eprintln!("[install-agent] MCP native entry ensure skipped: {e}"),
            }
            // v0.9.5 需求5：4 个 pi 扩展包同款确保（失败仅告警）。
            match tauri::async_runtime::block_on(
                crate::agent::jishu_self::JishuSelfAgent::ensure_pi_extensions_installed(),
            ) {
                Ok(outcome) => {
                    if !outcome.installed.is_empty() {
                        eprintln!(
                            "[install-agent] pi extensions installed: {:?}",
                            outcome.installed
                        );
                    }
                    if !outcome.failed.is_empty() {
                        eprintln!(
                            "[install-agent] pi extensions install partially deferred: {}",
                            outcome.failed.join("; ")
                        );
                    }
                    // 评审修复轮 R2：只要装上了包就同步。
                    crate::agent::jishu_self::JishuSelfAgent::apply_install_outcome(&outcome);
                }
                Err(e) => eprintln!("[install-agent] pi extensions install skipped: {e}"),
            }
            // v0.9.7 需求1：写版本记录（与 GUI 链路一致）。
            // 需求8 修复A：写记录前 heal 一次（老 zip 兜底），healed 落盘。
            // 需求8 装包后反馈：记录带运行时包指纹（先把这次用的 zip 的指纹算出来）。
            crate::agent_runtime_init::cache_fingerprint_for_zip(&zip_path);
            if let Some(record) = crate::agent_runtime_init::runtime_record_path() {
                let healed = record
                    .parent()
                    .and_then(|dir| heal_workspace_links(dir).ok())
                    .is_some();
                if let Err(e) = crate::agent_runtime_init::write_record(&record, healed) {
                    eprintln!("[install-agent] write runtime record failed: {e}");
                }
            }
            0
        }
        Err(e) => {
            eprintln!("[install-agent] FAILED: {e}");
            1
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // 需求8 修复A：坏链接文件（内容=指向 packages/<X> 的相对路径文本）被
    // heal 成实体目录；反例（长内容/非路径/目标不存在/真目录）不动；幂等。
    #[test]
    fn heal_workspace_links_fixes_broken_link_files() {
        let root =
            std::env::temp_dir().join(format!("jishu-heal-links-test-{}", uuid::Uuid::new_v4()));
        let scope = root.join("node_modules/@earendil-works");
        std::fs::create_dir_all(&scope).unwrap();
        std::fs::create_dir_all(root.join("packages/ai/dist")).unwrap();
        std::fs::write(root.join("packages/ai/package.json"), r#"{"name":"pi-ai"}"#).unwrap();
        std::fs::write(root.join("packages/ai/dist/retry.js"), "export const R=1;").unwrap();
        // 坏件：Windows zip 形态（反斜杠、无换行）。
        std::fs::write(scope.join("pi-ai"), "..\\..\\packages\\ai").unwrap();
        // 坏件：macOS zip 形态（正斜杠）。
        std::fs::write(scope.join("pi-tui"), "../../packages/ai").unwrap();

        let fixed = heal_workspace_links(&root).unwrap();
        assert_eq!(fixed, 2);
        for pkg in ["pi-ai", "pi-tui"] {
            let p = scope.join(pkg);
            assert!(
                p.join("package.json").is_file(),
                "{pkg} 应已 heal 成实体目录"
            );
        }
        // 幂等：再跑一遍无新修复。
        assert_eq!(heal_workspace_links(&root).unwrap(), 0);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn heal_workspace_links_leaves_non_targets_alone() {
        let root =
            std::env::temp_dir().join(format!("jishu-heal-links-neg-{}", uuid::Uuid::new_v4()));
        let scope = root.join("node_modules/@scope");
        std::fs::create_dir_all(&scope).unwrap();
        // 长内容（真包的形态不可能是这个，但保护性反例）。
        std::fs::write(scope.join("long"), vec![b'.'; 120]).unwrap();
        // 相对路径但目标不存在。
        std::fs::write(scope.join("ghost"), "../../packages/ghost").unwrap();
        // 非路径文本。
        std::fs::write(scope.join("text"), "hello world not a path").unwrap();
        // 尝试穿越出 agent_dir。
        std::fs::write(scope.join("escape"), "../../../../../windows").unwrap();
        // 真目录（真包）。
        std::fs::create_dir_all(scope.join("real-pkg")).unwrap();
        std::fs::write(scope.join("real-pkg/package.json"), "{}").unwrap();

        assert_eq!(heal_workspace_links(&root).unwrap(), 0);
        assert!(scope.join("long").is_file());
        assert!(scope.join("ghost").is_file());
        assert!(scope.join("text").is_file());
        assert!(scope.join("escape").is_file());
        assert!(scope.join("real-pkg/package.json").is_file());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn allows_git_winget_update_command() {
        assert!(super::is_allowed_install_command(
            "winget install --id Git.Git -e --source winget --accept-package-agreements --accept-source-agreements"
        ));
        assert!(super::is_allowed_install_command(
            "winget upgrade --id Git.Git -e --source winget --accept-package-agreements --accept-source-agreements"
        ));
        assert!(!super::is_allowed_install_command(
            "winget upgrade Git.Git; whoami"
        ));
    }

    #[test]
    fn pi_runtime_backup_preserves_user_data_and_can_restore_managed_directories() {
        let root = std::env::temp_dir().join(format!(
            "jishu-runtime-backup-test-{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(root.join("packages")).unwrap();
        std::fs::create_dir_all(root.join("node_modules")).unwrap();
        std::fs::create_dir_all(root.join("sessions")).unwrap();
        std::fs::write(root.join("packages/old.txt"), "old package").unwrap();
        std::fs::write(root.join("node_modules/old.txt"), "old dependency").unwrap();
        std::fs::write(root.join("settings.json"), "{}").unwrap();
        std::fs::write(root.join("sessions/keep.jsonl"), "session").unwrap();

        let backup = super::backup_managed_pi_runtime(&root).unwrap();
        assert!(!root.join("packages").exists());
        assert!(!root.join("node_modules").exists());
        assert!(root.join("settings.json").exists());
        assert!(root.join("sessions/keep.jsonl").exists());

        std::fs::create_dir_all(root.join("packages")).unwrap();
        std::fs::create_dir_all(root.join("node_modules")).unwrap();
        std::fs::write(root.join("packages/new.txt"), "new package").unwrap();
        super::restore_managed_pi_runtime(&root, &backup).unwrap();

        assert!(root.join("packages/old.txt").exists());
        assert!(root.join("node_modules/old.txt").exists());
        assert!(!root.join("packages/new.txt").exists());
        assert!(root.join("settings.json").exists());
        assert!(root.join("sessions/keep.jsonl").exists());
        let _ = std::fs::remove_dir_all(root);
    }

    // ── 装包后反馈（CF-1 / CF-2 / CF-3 / CF-11）──
    // v0.10.1 需求3 起引擎可执行文件叫 jishu-engine.exe（下称「引擎」），改名前留下的
    // node.exe 在升级时清掉（B01-CU-3 / B01-CU-4）。

    use crate::agent::jishu_self::engine_bin::{self, ENGINE_FILE_NAME, LEGACY_ENGINE_FILE_NAME};

    fn test_dir(tag: &str) -> std::path::PathBuf {
        let dir =
            std::env::temp_dir().join(format!("jishu-install-{tag}-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn bin_names(target: &std::path::Path) -> Vec<String> {
        let mut names: Vec<String> = std::fs::read_dir(target.join("bin"))
            .unwrap()
            .flatten()
            .map(|e| e.file_name().to_string_lossy().to_string())
            .collect();
        names.sort();
        names
    }

    /// `bin/` 下改名挪开的旧文件（`<名字>.old-*`，两类都算）。
    fn parked_names(target: &std::path::Path) -> Vec<String> {
        bin_names(target)
            .into_iter()
            .filter(|n| n.contains(".old-"))
            .collect()
    }

    fn parked_of(target: &std::path::Path, prefix: &str) -> Vec<String> {
        parked_names(target)
            .into_iter()
            .filter(|n| n.starts_with(prefix))
            .collect()
    }

    /// 跑到清扫成功为止（进程刚被杀时映像释放有零点几秒延迟），最多 5 秒。
    fn sweep_until(target: &std::path::Path, expect: usize) -> usize {
        let mut removed = 0;
        for _ in 0..50 {
            removed = engine_bin::sweep_parked(target);
            if removed >= expect {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(100));
        }
        removed
    }

    /// 造一个「运行中的可执行文件」：把系统自带的 ping.exe 复制成
    /// `target/bin/<name>` 并用它起一个常驻进程——真正的 exe 映像，Windows
    /// 不许覆盖/删除，与预热池占住引擎是同一种占用。drop 时杀掉。
    #[cfg(target_os = "windows")]
    struct RunningExe(std::process::Child);

    #[cfg(target_os = "windows")]
    impl RunningExe {
        fn spawn(target: &std::path::Path, name: &str) -> (Self, Vec<u8>) {
            let exe = target.join("bin").join(name);
            std::fs::create_dir_all(exe.parent().unwrap()).unwrap();
            let ping = std::env::var("SystemRoot")
                .map(|root| {
                    std::path::PathBuf::from(root)
                        .join("System32")
                        .join("ping.exe")
                })
                .unwrap();
            let original = std::fs::read(&ping).unwrap();
            std::fs::copy(&ping, &exe).unwrap();
            let mut cmd = std::process::Command::new(&exe);
            cmd.args(["-n", "120", "127.0.0.1"])
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null());
            crate::process_command::std_no_window(&mut cmd);
            (RunningExe(cmd.spawn().unwrap()), original)
        }
    }

    #[cfg(target_os = "windows")]
    impl Drop for RunningExe {
        fn drop(&mut self) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }

    /// 最小源目录（解包之后的样子）：`bin/jishu-engine.exe`（与旧文件内容不同）+ 一个包文件。
    fn write_source(source: &std::path::Path) {
        std::fs::create_dir_all(source.join("bin")).unwrap();
        std::fs::create_dir_all(source.join("packages").join("coding-agent")).unwrap();
        std::fs::write(source.join("bin").join(ENGINE_FILE_NAME), b"new engine").unwrap();
        std::fs::write(
            source.join("packages").join("coding-agent").join("new.js"),
            b"new",
        )
        .unwrap();
    }

    /// CF-1 + CF-2 / B01-CU-3：旧的引擎正在运行——直接覆盖会败，安装照样成功；
    /// 旧文件改名成 `jishu-engine.exe.old-*` 留在原地，进程退出后清扫删除。
    #[cfg(target_os = "windows")]
    #[test]
    fn install_succeeds_while_the_engine_is_running() {
        let base = test_dir("running");
        let (source, target) = (base.join("source"), base.join("target"));
        write_source(&source);
        let (mut running, original) = RunningExe::spawn(&target, ENGINE_FILE_NAME);
        let engine = target.join("bin").join(ENGINE_FILE_NAME);

        // 前提：直接覆盖运行中的 exe 会败——否则这个用例没复现到问题。
        let direct = std::fs::copy(source.join("bin").join(ENGINE_FILE_NAME), &engine);
        assert!(direct.is_err(), "覆盖运行中的 exe 本该失败: {direct:?}");

        let message = super::install_pi_bundle_to(&source, &target).unwrap();
        assert!(message.contains("installed"), "{message}");
        assert_eq!(
            std::fs::read(&engine).unwrap(),
            b"new engine",
            "新引擎应落位"
        );
        assert!(target.join("packages/coding-agent/new.js").is_file());
        let parked = parked_of(&target, &format!("{ENGINE_FILE_NAME}.old-"));
        assert_eq!(parked.len(), 1, "旧引擎应改名留在 bin: {parked:?}");
        assert_eq!(
            std::fs::read(target.join("bin").join(&parked[0])).unwrap(),
            original,
            "挪开的旧文件内容不变"
        );
        assert!(running.0.try_wait().unwrap().is_none(), "旧进程不该被打断");
        assert_eq!(
            engine_bin::sweep_parked(&target),
            0,
            "进程没退，旧文件删不掉"
        );

        drop(running);
        assert_eq!(sweep_until(&target, 1), 1, "进程退出后旧文件应被清扫");
        assert_eq!(bin_names(&target), [ENGINE_FILE_NAME.to_string()]);
        assert_eq!(engine_bin::sweep_parked(&target), 0, "再清扫应幂等");
        let _ = std::fs::remove_dir_all(base);
    }

    /// v0.10.1 需求3 / B01-CU-3（老安装升级）：盘上还是改名前的样子——引擎就一份
    /// `bin/node.exe`，而且正在运行。升级之后：新引擎落在新名字上，`bin/node.exe` 不再
    /// 有（改名挪开、等用它的进程退出后清扫）；还在用旧文件的进程不被打断。
    #[cfg(target_os = "windows")]
    #[test]
    fn upgrading_from_the_old_name_cleans_it_up_without_interrupting_it() {
        let base = test_dir("legacy-upgrade");
        let (source, target) = (base.join("source"), base.join("target"));
        write_source(&source);
        let (mut running, original) = RunningExe::spawn(&target, LEGACY_ENGINE_FILE_NAME);

        super::install_pi_bundle_to(&source, &target).unwrap();

        let bin = target.join("bin");
        let engine = bin.join(ENGINE_FILE_NAME);
        assert_eq!(
            std::fs::read(&engine).unwrap(),
            b"new engine",
            "新引擎落在新名字上"
        );
        assert!(
            !bin.join(LEGACY_ENGINE_FILE_NAME).exists(),
            "改名前留下的 {} 不该再有",
            LEGACY_ENGINE_FILE_NAME
        );
        let parked = parked_of(&target, &format!("{LEGACY_ENGINE_FILE_NAME}.old-"));
        assert_eq!(
            parked.len(),
            1,
            "旧的 {} 应改名挪开: {parked:?}",
            LEGACY_ENGINE_FILE_NAME
        );
        assert_eq!(
            std::fs::read(bin.join(&parked[0])).unwrap(),
            original,
            "挪开的旧文件内容不变"
        );
        assert!(parked_of(&target, &format!("{ENGINE_FILE_NAME}.old-")).is_empty());
        assert!(
            running.0.try_wait().unwrap().is_none(),
            "还在用旧文件的进程不该被打断"
        );

        drop(running);
        assert_eq!(sweep_until(&target, 1), 1, "进程退出后旧文件应被清扫");
        assert_eq!(bin_names(&target), [ENGINE_FILE_NAME.to_string()]);
        let _ = std::fs::remove_dir_all(base);
    }

    /// 老安装升级、旧 node.exe 没有进程在用：升级当场就把它清掉（改名挪开后立刻清扫）。
    #[cfg(target_os = "windows")]
    #[test]
    fn upgrading_an_idle_old_install_removes_the_old_name_right_away() {
        let base = test_dir("legacy-idle");
        let (source, target) = (base.join("source"), base.join("target"));
        write_source(&source);
        let bin = target.join("bin");
        std::fs::create_dir_all(&bin).unwrap();
        std::fs::write(bin.join(LEGACY_ENGINE_FILE_NAME), b"old engine").unwrap();

        super::install_pi_bundle_to(&source, &target).unwrap();

        assert_eq!(
            bin_names(&target),
            [ENGINE_FILE_NAME.to_string()],
            "只剩新名字那一份"
        );
        assert_eq!(
            std::fs::read(bin.join(ENGINE_FILE_NAME)).unwrap(),
            b"new engine"
        );
        let _ = std::fs::remove_dir_all(base);
    }

    /// v0.10.0 那一版安装自己挪开的 `node.exe.old-*`（当时有进程占着没删成）与自愈复制
    /// 留下的半截文件（早就留下的那种）：启动 / 安装时的清扫一并收走（B01-CU-4）。
    #[test]
    fn leftovers_from_the_previous_installs_are_swept() {
        let base = test_dir("sweep");
        let bin = base.join("bin");
        std::fs::create_dir_all(&bin).unwrap();
        let staging = bin.join(format!(
            "{ENGINE_FILE_NAME}.new-33333333-3333-3333-3333-333333333333"
        ));
        for name in [
            format!("{ENGINE_FILE_NAME}.old-11111111-1111-1111-1111-111111111111"),
            format!("{LEGACY_ENGINE_FILE_NAME}.old-22222222-2222-2222-2222-222222222222"),
            "npm.cmd".to_string(),
        ] {
            std::fs::write(bin.join(&name), b"leftover").unwrap();
        }
        std::fs::write(&staging, b"leftover").unwrap();
        // 半截文件刚写的那个不收（另一个同时启动的实例可能正在写）；这是一小时前留下的
        std::fs::OpenOptions::new()
            .write(true)
            .open(&staging)
            .unwrap()
            .set_modified(std::time::SystemTime::now() - std::time::Duration::from_secs(3600))
            .unwrap();

        assert_eq!(engine_bin::sweep_parked(&base), 3);
        assert_eq!(bin_names(&base), ["npm.cmd".to_string()]);
        assert_eq!(engine_bin::sweep_parked(&base), 0);
        let _ = std::fs::remove_dir_all(base);
    }

    /// CF-3：复制中途失败 → `packages` / `node_modules` / 挪开的引擎文件全部回到原样
    /// （新名字那一份、改名前留下的 node.exe 都正在运行）。
    #[cfg(target_os = "windows")]
    #[test]
    fn failed_copy_restores_everything_including_parked_engine() {
        let base = test_dir("rollback");
        let (source, target) = (base.join("source"), base.join("target"));
        write_source(&source);
        std::fs::create_dir_all(source.join("docs")).unwrap();
        std::fs::write(source.join("docs").join("readme.md"), b"doc").unwrap();

        std::fs::create_dir_all(target.join("packages")).unwrap();
        std::fs::create_dir_all(target.join("node_modules")).unwrap();
        std::fs::write(target.join("packages").join("old.txt"), b"old package").unwrap();
        std::fs::write(target.join("node_modules").join("old.txt"), b"old dep").unwrap();
        // 目标里的 `docs` 是文件、源里是目录 → 复制到这里必败。
        std::fs::write(target.join("docs"), b"in the way").unwrap();
        let (mut running, engine_original) = RunningExe::spawn(&target, ENGINE_FILE_NAME);
        let (mut legacy_running, legacy_original) =
            RunningExe::spawn(&target, LEGACY_ENGINE_FILE_NAME);

        let error = super::install_pi_bundle_to(&source, &target).unwrap_err();
        assert!(error.contains("Failed to copy"), "{error}");

        assert_eq!(
            std::fs::read(target.join("packages").join("old.txt")).unwrap(),
            b"old package"
        );
        assert!(!target.join("packages/coding-agent").exists());
        assert_eq!(
            std::fs::read(target.join("node_modules").join("old.txt")).unwrap(),
            b"old dep"
        );
        assert_eq!(std::fs::read(target.join("docs")).unwrap(), b"in the way");
        let bin = target.join("bin");
        assert_eq!(
            std::fs::read(bin.join(ENGINE_FILE_NAME)).unwrap(),
            engine_original,
            "旧引擎应回到原名原内容"
        );
        assert_eq!(
            std::fs::read(bin.join(LEGACY_ENGINE_FILE_NAME)).unwrap(),
            legacy_original,
            "改名前留下的 {} 也应回到原处",
            LEGACY_ENGINE_FILE_NAME
        );
        assert!(parked_names(&target).is_empty(), "不应留下 .old-*");
        let leftovers: Vec<String> = std::fs::read_dir(&target)
            .unwrap()
            .flatten()
            .map(|e| e.file_name().to_string_lossy().to_string())
            .filter(|n| n.starts_with(".runtime-backup-"))
            .collect();
        assert!(leftovers.is_empty(), "不应留下备份目录: {leftovers:?}");
        assert!(
            running.0.try_wait().unwrap().is_none(),
            "回滚后旧进程应还活着"
        );
        assert!(legacy_running.0.try_wait().unwrap().is_none());
        drop(running);
        drop(legacy_running);
        let _ = std::fs::remove_dir_all(base);
    }

    /// CF-11（显式跑）：真实 `third_party/pi-runtime.zip` + 真实引擎常驻。
    /// 安装成功，装好的引擎能跑、装好的 cli 报 `PI_AGENT_VERSION`；进程退出
    /// 后清扫掉旧文件。zip 不存在（没跑过 pack-pi）时直接返回。
    /// v0.10.1 需求3：zip 里仍叫 `bin/node.exe`，解包后落成 `bin/jishu-engine.exe`。
    #[cfg(target_os = "windows")]
    #[test]
    #[ignore = "需要 third_party/pi-runtime.zip（构建产物），约 30 秒；cargo test -- --ignored 显式跑"]
    fn real_runtime_zip_installs_while_portable_node_is_running() {
        let zip = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("third_party")
            .join("pi-runtime.zip");
        if !zip.is_file() {
            eprintln!("[CF-11] skip: {} not found", zip.display());
            return;
        }
        let source = crate::agent_runtime_init::extract_zip_to_temp(&zip).unwrap();
        assert!(
            !source.join("bin").join(LEGACY_ENGINE_FILE_NAME).exists(),
            "解包之后不该再有 bin/{}",
            LEGACY_ENGINE_FILE_NAME
        );
        let target = test_dir("real");
        let engine = target.join("bin").join(ENGINE_FILE_NAME);
        std::fs::create_dir_all(engine.parent().unwrap()).unwrap();
        std::fs::copy(source.join("bin").join(ENGINE_FILE_NAME), &engine).unwrap();
        let mut cmd = std::process::Command::new(&engine);
        cmd.args(["-e", "setInterval(() => {}, 1000)"])
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null());
        crate::process_command::std_no_window(&mut cmd);
        let running = RunningExe(cmd.spawn().unwrap());

        let started = std::time::Instant::now();
        super::install_pi_bundle_to(&source, &target).unwrap();
        eprintln!("[CF-11] install took {:?}", started.elapsed());
        assert_eq!(
            parked_of(&target, &format!("{ENGINE_FILE_NAME}.old-")).len(),
            1
        );
        assert!(
            !target.join("bin").join(LEGACY_ENGINE_FILE_NAME).exists(),
            "装好的运行时里引擎不该叫 {}",
            LEGACY_ENGINE_FILE_NAME
        );

        // 装好的 cli（用装好的引擎）报编译期版本；agent 目录指到临时目录，不碰真实配置。
        let agent_dir = target.join("sandbox-agent");
        std::fs::create_dir_all(&agent_dir).unwrap();
        let mut version = std::process::Command::new(&engine);
        version.args([
            target
                .join("packages")
                .join("coding-agent")
                .join("dist")
                .join("bundle")
                .join("cli.js")
                .to_string_lossy()
                .as_ref(),
            "--version",
        ]);
        version.env("JISHU_CODING_AGENT_DIR", &agent_dir);
        version.env("PI_SKIP_VERSION_CHECK", "1");
        let out = version.output().unwrap();
        let text = String::from_utf8_lossy(&out.stdout).trim().to_string();
        assert!(
            out.status.success(),
            "cli --version 失败: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        assert!(
            text.contains(crate::agent::jishu_self::PI_AGENT_VERSION),
            "装好的 cli 应报 {}，实际 {text:?}",
            crate::agent::jishu_self::PI_AGENT_VERSION
        );
        eprintln!("[CF-11] installed cli --version: {text}");

        // 需求8 装包后反馈（第二个，2026-12-03 晚）：装好的 pi 必须还是 jishu 的身份。
        // 用一个假提供方验证：`--list-models` 列得出它，说明 pi 读的是我们指定的配置
        // 目录——`JISHU_CODING_AGENT_DIR` 只在 jishu 身份下生效；zip 白名单漏了
        // `packages/coding-agent/package.json` 时身份会回落成上游 pi，改读 ~/.pi/agent，
        // hub 传的 --provider 就「Unknown provider」（08:23 / 08:56 两个包就是这么坏的）。
        let cli = target
            .join("packages")
            .join("coding-agent")
            .join("dist")
            .join("bundle")
            .join("cli.js");
        assert!(
            target
                .join("packages")
                .join("coding-agent")
                .join("package.json")
                .is_file(),
            "装好的运行时必须带 packages/coding-agent/package.json（pi 靠它认身份）"
        );
        std::fs::write(
            agent_dir.join("models.json"),
            serde_json::json!({
                "providers": { "zipcheck": {
                    "baseUrl": "http://127.0.0.1:9/",
                    "apiKey": "zipcheck-key",
                    "api": "anthropic-messages",
                    "authHeader": false,
                    "models": [{
                        "id": "zipcheck-model", "name": "Zipcheck model", "reasoning": false,
                        "input": ["text"],
                        "cost": {"input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0},
                        "contextWindow": 128000, "maxTokens": 8192
                    }]
                }}
            })
            .to_string(),
        )
        .unwrap();
        let mut listed = std::process::Command::new(&engine);
        listed
            .arg(&cli)
            .args(["--list-models"])
            .env("JISHU_CODING_AGENT_DIR", &agent_dir)
            .env("PI_SKIP_VERSION_CHECK", "1")
            .env("PI_OFFLINE", "1");
        let out = listed.output().unwrap();
        let listed_text = String::from_utf8_lossy(&out.stdout);
        assert!(
            out.status.success() && listed_text.contains("zipcheck") && listed_text.contains("zipcheck-model"),
            "装好的 pi 应列出假提供方（身份应是 jishu、读指定目录）\nstdout: {listed_text}\nstderr: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        eprintln!("[CF-11] installed cli --list-models lists zipcheck/zipcheck-model");

        drop(running);
        assert_eq!(sweep_until(&target, 1), 1);
        let _ = std::fs::remove_dir_all(&source);
        let _ = std::fs::remove_dir_all(&target);
    }

    /// 非 Windows 上改名挪开是空操作（编译面覆盖）。
    #[cfg(not(target_os = "windows"))]
    #[test]
    fn park_is_noop_elsewhere() {
        let base = test_dir("noop");
        assert!(engine_bin::park_running(&base).unwrap().is_empty());
        let _ = std::fs::remove_dir_all(base);
    }
}
