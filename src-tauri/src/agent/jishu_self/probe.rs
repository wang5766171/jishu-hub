use crate::agent::capability::AgentHealth;

pub fn probe_self() -> AgentHealth {
    // 需求8 装包后反馈：运行时文件正在替换（备份 → 复制 → 回滚的窗口）时不起
    // 引擎——半装的目录上探活必败，起进程还会占住 `bin\` 下的引擎可执行文件
    // （jishu-engine.exe）反过来挡安装。
    // 先按编译期版本报「已安装」，装完后的健康刷新会真探一次。
    if crate::agent_runtime_init::runtime_swapping() {
        return AgentHealth {
            installed: true,
            version: Some(crate::agent::jishu_self::PI_AGENT_VERSION.to_string()),
            error: None,
            binary_path: None,
            last_checked_at: now_ms(),
        };
    }
    let pi_cmd = match super::pi_runtime::resolve_pi_runtime() {
        Ok(cmd) => cmd,
        Err(err) => {
            return AgentHealth {
                installed: false,
                version: None,
                error: Some(err),
                binary_path: None,
                last_checked_at: now_ms(),
            }
        }
    };

    let mut version = crate::agent::jishu_self::PI_AGENT_VERSION.to_string();

    let mut args = pi_cmd.base_args.clone();
    args.push("--version".to_string());

    let mut cmd = std::process::Command::new(&pi_cmd.program);
    cmd.args(&args);
    crate::process_command::std_no_window(&mut cmd);

    if let Ok(output) = cmd.output() {
        if output.status.success() {
            let out_str = String::from_utf8_lossy(&output.stdout);
            let parsed = out_str.trim().to_string();
            if !parsed.is_empty() {
                // clap outputs "<name> <version>" (e.g. "jishu 0.79.1-3").
                // Extract just the version part.
                version = parsed
                    .rsplit_once(' ')
                    .map(|(_, v)| v.to_string())
                    .unwrap_or(parsed);
            }
        }
    }

    AgentHealth {
        installed: true,
        version: Some(version),
        error: None,
        binary_path: Some(pi_cmd.program.to_string_lossy().to_string()),
        last_checked_at: now_ms(),
    }
}

fn now_ms() -> i64 {
    crate::util::now_ms()
}

#[cfg(test)]
mod tests {
    use super::probe_self;

    /// CF-8（v0.10.0 需求8 装包后反馈）：运行时替换窗口内探活不起进程——
    /// `JISHU_PI_BIN` 指向不存在的路径，平时应判「未安装」；替换中不起进程、
    /// 直接报编译期版本；复原后又回到「未安装」。
    #[test]
    fn probe_skips_spawn_while_runtime_swapping() {
        let _guard = crate::agent::manifest::env_test_lock()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        std::env::set_var("JISHU_PI_BIN", "Z:/definitely-missing/jishu-pi.exe");
        struct Reset;
        impl Drop for Reset {
            fn drop(&mut self) {
                std::env::remove_var("JISHU_PI_BIN");
                crate::agent_runtime_init::test_hooks::set_runtime_swapping(false);
            }
        }
        let _reset = Reset;

        assert!(
            !probe_self().installed,
            "平时：JISHU_PI_BIN 不存在 → 未安装"
        );

        crate::agent_runtime_init::test_hooks::set_runtime_swapping(true);
        let health = probe_self();
        assert!(health.installed);
        assert_eq!(
            health.version.as_deref(),
            Some(crate::agent::jishu_self::PI_AGENT_VERSION)
        );
        assert!(health.binary_path.is_none(), "没起进程，也就没有程序路径");

        crate::agent_runtime_init::test_hooks::set_runtime_swapping(false);
        assert!(!probe_self().installed, "复原后：又回到未安装");
    }
}
