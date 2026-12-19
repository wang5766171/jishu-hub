use super::normalized::{NormalizedEvent, TurnEndReason};
use super::{AgentCapabilities, AgentHealth, AgentInfo, ChatRequest};

pub struct ClaudeCodeAgent;

impl ClaudeCodeAgent {
    pub fn new() -> Self {
        Self
    }

    /// claude CLI 的默认候选安装位置（原 `discovery::default_candidates_for("claude")`，
    /// 随清单下沉进适配器——二进制名在这里是户口，不是按身份分支）。
    fn default_candidates() -> Vec<String> {
        #[cfg(not(target_os = "windows"))]
        let home = dirs::home_dir().unwrap_or_default();
        #[cfg(not(target_os = "windows"))]
        let home_str = home.to_string_lossy().to_string();

        #[cfg(target_os = "windows")]
        {
            let appdata = std::env::var("APPDATA").unwrap_or_default();
            let userprofile = std::env::var("USERPROFILE").unwrap_or_default();
            vec![
                format!("{}\\.local\\bin\\claude", userprofile),
                format!("{}\\npm\\claude.cmd", appdata),
                format!("{}\\.bun\\bin\\claude", userprofile),
            ]
        }

        #[cfg(not(target_os = "windows"))]
        {
            vec![
                format!("{}/.local/bin/claude", home_str),
                format!("{}/.bun/bin/claude", home_str),
                "/usr/local/bin/claude".to_string(),
            ]
        }
    }

    /// claude-agent-acp：包着 Claude Agent SDK 的 ACP 桥（claude-code 首选的 ACP 后端）
    /// 的默认候选安装位置（原 `discovery::default_candidates_for("claude-agent-acp")`，
    /// 随清单下沉）。npm 全局装出来是 `.cmd` shim（或经 bun 安装）。
    fn acp_bridge_default_candidates() -> Vec<String> {
        #[cfg(not(target_os = "windows"))]
        let home = dirs::home_dir().unwrap_or_default();
        #[cfg(not(target_os = "windows"))]
        let home_str = home.to_string_lossy().to_string();

        #[cfg(target_os = "windows")]
        {
            let appdata = std::env::var("APPDATA").unwrap_or_default();
            let userprofile = std::env::var("USERPROFILE").unwrap_or_default();
            vec![
                format!("{}\\npm\\claude-agent-acp.cmd", appdata),
                format!("{}\\.bun\\bin\\claude-agent-acp", userprofile),
            ]
        }

        #[cfg(not(target_os = "windows"))]
        {
            vec![
                format!("{}/.bun/bin/claude-agent-acp", home_str),
                "/usr/local/bin/claude-agent-acp".to_string(),
            ]
        }
    }

    /// Standalone async transport-bridge install — does not borrow &self, so it
    /// can be awaited without holding the AgentRegistry MutexGuard (mirrors
    /// `JishuSelfAgent::install_mcp_standalone`).
    pub async fn install_transport_bridge_standalone() -> Result<String, String> {
        install_claude_agent_acp().await
    }
}

pub fn normalize_stream_event(event: &serde_json::Value) -> Vec<NormalizedEvent> {
    match event.get("type").and_then(|v| v.as_str()) {
        Some("stream_event") => normalize_claude_stream_event(event),
        Some("assistant") => normalize_claude_assistant(event),
        Some("result") => normalize_claude_result(event),
        Some("system") => normalize_claude_system(event),
        _ => vec![NormalizedEvent::Raw {
            agent: "claude-code".to_string(),
            raw: event.clone(),
        }],
    }
}

fn normalize_claude_stream_event(event: &serde_json::Value) -> Vec<NormalizedEvent> {
    let inner = event.get("event").unwrap_or(event);
    let delta = inner.get("delta");

    if let Some(text) = delta.and_then(|d| d.get("text")).and_then(|v| v.as_str()) {
        return vec![NormalizedEvent::TextDelta {
            delta: text.to_string(),
        }];
    }

    if let Some(thinking) = delta
        .and_then(|d| d.get("thinking"))
        .and_then(|v| v.as_str())
    {
        return vec![NormalizedEvent::Thinking {
            delta: thinking.to_string(),
        }];
    }

    vec![NormalizedEvent::Raw {
        agent: "claude-code".to_string(),
        raw: event.clone(),
    }]
}

fn normalize_claude_assistant(event: &serde_json::Value) -> Vec<NormalizedEvent> {
    let content = event
        .get("message")
        .and_then(|m| m.get("content"))
        .or_else(|| event.get("content"))
        .and_then(|v| v.as_array());

    let Some(content) = content else {
        return vec![NormalizedEvent::Raw {
            agent: "claude-code".to_string(),
            raw: event.clone(),
        }];
    };

    let mut normalized = Vec::new();
    for block in content {
        // Only extract tool_use from assistant snapshots.
        // Text/thinking already arrive via stream_event deltas — emitting them
        // here would duplicate every piece of text.
        if block.get("type").and_then(|v| v.as_str()) == Some("tool_use") {
            let call_id = block
                .get("id")
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .to_string();
            let tool = block
                .get("name")
                .and_then(|v| v.as_str())
                .unwrap_or("tool")
                .to_string();
            let input = block
                .get("input")
                .cloned()
                .unwrap_or(serde_json::Value::Null);
            let view =
                crate::agent::tool_view::classify_tool_view_for("claude-code", &tool, &input);
            normalized.push(NormalizedEvent::ToolUseStart {
                call_id,
                tool,
                input,
                view: Some(view),
            });
        }
    }

    if normalized.is_empty() {
        vec![NormalizedEvent::Raw {
            agent: "claude-code".to_string(),
            raw: event.clone(),
        }]
    } else {
        normalized
    }
}

fn normalize_claude_result(event: &serde_json::Value) -> Vec<NormalizedEvent> {
    let mut normalized = Vec::new();
    if let Some(session_id) = event.get("session_id").and_then(|v| v.as_str()) {
        normalized.push(NormalizedEvent::SessionResolved {
            session_id: session_id.to_string(),
        });
    }

    let reason = match event.get("subtype").and_then(|v| v.as_str()) {
        Some("error") => TurnEndReason::Error,
        _ => TurnEndReason::Complete,
    };
    normalized.push(NormalizedEvent::TurnComplete {
        reason,
        usage: None,
    });
    normalized
}

fn normalize_claude_system(event: &serde_json::Value) -> Vec<NormalizedEvent> {
    if let Some(session_id) = event.get("session_id").and_then(|v| v.as_str()) {
        return vec![NormalizedEvent::SessionResolved {
            session_id: session_id.to_string(),
        }];
    }
    vec![NormalizedEvent::Raw {
        agent: "claude-code".to_string(),
        raw: event.clone(),
    }]
}

fn is_claude_internal_jsonl_record(v: &serde_json::Value) -> bool {
    if v.get("isMeta").and_then(|m| m.as_bool()).unwrap_or(false) {
        return true;
    }

    // Context continuation summaries injected by Claude Code on compaction.
    if v.get("isVisibleInTranscriptOnly")
        .and_then(|f| f.as_bool())
        .unwrap_or(false)
        || v.get("isCompactSummary")
            .and_then(|f| f.as_bool())
            .unwrap_or(false)
    {
        return true;
    }

    if v.get("type").and_then(|t| t.as_str()) != Some("user") {
        return false;
    }

    if v.get("origin")
        .and_then(|origin| origin.get("kind"))
        .and_then(|kind| kind.as_str())
        == Some("task-notification")
    {
        return true;
    }

    let content = v
        .get("message")
        .and_then(|message| message.get("content"))
        .unwrap_or(&serde_json::Value::Null);

    match content {
        serde_json::Value::String(s) => s.trim_start().starts_with("<task-notification>"),
        serde_json::Value::Array(items) => items.iter().any(|item| {
            item.get("type").and_then(|t| t.as_str()) == Some("text")
                && item
                    .get("text")
                    .and_then(|text| text.as_str())
                    .map(|text| text.trim_start().starts_with("<task-notification>"))
                    .unwrap_or(false)
        }),
        _ => false,
    }
}

use crate::agent::traits::{
    AgentManifest, ConfigAdapter, EventNormalizer, ProjectAdapter, SessionAdapter, TerminalAdapter,
    TransportAdapter,
};
impl AgentManifest for ClaudeCodeAgent {
    fn config_dir(&self) -> Option<std::path::PathBuf> {
        crate::config::claude_dir().ok()
    }

    fn info(&self) -> AgentInfo {
        AgentInfo {
            id: "claude-code".to_string(),
            display_name: "Claude Code".to_string(),
            version: "1.0".to_string(),
            icon: "terminal".to_string(),
            logo_path: Some("claude.svg".to_string()),
            enabled: true,
        }
    }

    fn capabilities(&self) -> AgentCapabilities {
        use AgentCapabilities as C;
        C::RESUME_BY_ID
            | C::SESSION_LIST
            // v0.7.4 需求1 B4：常规会话删除（projects 目录下的会话 JSONL）。
            | C::SESSION_DELETE
            | C::IMAGE_INPUT
            | C::FILE_INPUT
            | C::STREAM_TEXT_DELTA
            | C::STREAM_TOOL_CALLS
            | C::STREAM_THINKING
            | C::PARTIAL_MESSAGE
            | C::ABORT
            | C::CONFIG_GLOBAL
            | C::CONFIG_PROJECT
            | C::CONFIG_BACKUP
            | C::CONFIG_TEMPLATES
    }

    fn install_hint(&self) -> Option<String> {
        Some("npm install -g @anthropic-ai/claude-code".to_string())
    }

    /// v0.7.6 需求3：官方直连认证——Windows 凭证文件 `~/.claude/.credentials.json`
    /// 存在即视为已认证；Linux/macOS 凭证在 keychain 探测不到（返回未认证
    /// 并给登录入口，不误报）。claude 无独立 login 子命令，登录入口 = 终端
    /// 启动 `claude` 后在 REPL 内执行 /login（OAuth 浏览器流程）。
    fn official_auth(&self) -> Option<crate::agent::OfficialAuthStatus> {
        let cred_file = dirs::home_dir()?.join(".claude").join(".credentials.json");
        let authenticated = std::fs::metadata(&cred_file)
            .map(|m| m.len() > 0)
            .unwrap_or(false);
        Some(crate::agent::OfficialAuthStatus {
            authenticated,
            login_command: "claude".to_string(),
        })
    }

    fn native_install_command(&self) -> Option<String> {
        Some("winget install Anthropic.ClaudeCode".to_string())
    }

    fn install_package_manager(&self) -> Option<String> {
        Some("winget".to_string())
    }

    fn probe_sync(&self) -> AgentHealth {
        let candidates = Self::default_candidates();
        let cands: Vec<&str> = candidates.iter().map(|s| s.as_str()).collect();
        match super::discovery::probe_binary_sync("claude", &cands) {
            Some(path) => {
                let version = super::discovery::version_of_sync(&path);
                AgentHealth {
                    installed: true,
                    version,
                    error: None,
                    binary_path: Some(path.to_string_lossy().to_string()),
                    last_checked_at: now_ms(),
                }
            }
            None => AgentHealth {
                installed: false,
                version: None,
                error: Some("claude not found in PATH".to_string()),
                binary_path: None,
                last_checked_at: now_ms(),
            },
        }
    }
}

/// Resolve the `claude-agent-acp` bridge binary path if present **and runnable** (None when
/// absent, or when only a dead launcher shim is left). Shared by the transport probe and
/// the env-check status check so they agree on exactly what "installed" means.
fn probe_claude_acp_bridge() -> Option<std::path::PathBuf> {
    let candidates = ClaudeCodeAgent::acp_bridge_default_candidates();
    let cands: Vec<&str> = candidates.iter().map(|s| s.as_str()).collect();
    let path = super::discovery::probe_binary_sync("claude-agent-acp", &cands)?;
    if bridge_shim_is_intact(&path) {
        return Some(path);
    }
    note_broken_bridge_once(&path);
    None
}

/// 启动快捷方式还在、要运行的程序文件却不在了：记一次日志（每次启动只记一条——这个探针每次发话都会跑）。
fn note_broken_bridge_once(shim: &std::path::Path) {
    static NOTED: std::sync::Once = std::sync::Once::new();
    NOTED.call_once(|| {
        log::warn!(
            "[claude-code] 桥接程序的启动快捷方式还在，但它要运行的程序文件不在了（{}）：按未安装处理，\
             Claude Code 改用命令行方式启动；重新安装 @agentclientprotocol/claude-agent-acp 可以恢复",
            shim.display()
        );
    });
}

/// 启动快捷方式要跑的程序文件还在不在（v0.10.0 终审 Z-P1-9）。
///
/// npm 全局包在 Windows 上留下的是 `.cmd` 快捷方式；包目录被删了，快捷方式不会跟着消失。只看
/// 「命令找不找得到」会把一个跑不起来的桥接程序当成装了：启动时收一串原始报错，也不退回命令行方式，
/// 问「桥接程序装了没」的那条答复也说装了。快捷方式里写着它要跑的脚本（`"%dp0%\node_modules\…\index.js"`，
/// `%dp0%` 是快捷方式所在的目录）——认得出这个格式就核对那个文件在不在。
///
/// 只看**最后一个** `"%dp0%\…"`：npm 的快捷方式里这样的引用有两处，前面那个是「自己旁边有没有
/// node.exe」——有就用它、没有就用 PATH 上的 node，不在是正常的（装包验证时在这里误判过一次：正常的
/// 安装被报成没装）；最后一处才是要运行的脚本。
///
/// 只拦「确定坏了」的：认不出格式（别的安装器生成的、不是 `.cmd`、读不了、不是 Windows）一律不拦，
/// 照旧算装了。
fn bridge_shim_is_intact(shim: &std::path::Path) -> bool {
    #[cfg(target_os = "windows")]
    {
        const LEAD: &str = "\"%dp0%\\";
        if shim
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("cmd"))
        {
            if let Ok(text) = std::fs::read_to_string(shim) {
                let target = text
                    .rmatch_indices(LEAD)
                    .next()
                    .map(|(at, _)| {
                        text[at + LEAD.len()..]
                            .split('"')
                            .next()
                            .unwrap_or_default()
                            .trim()
                            .to_string()
                    })
                    .filter(|relative| !relative.is_empty());
                if let Some(relative) = target {
                    if let Some(dir) = shim.parent() {
                        return dir.join(relative).is_file();
                    }
                }
            }
        }
    }
    #[cfg(not(target_os = "windows"))]
    let _ = shim;
    true
}

/// Whether the `claude-agent-acp` bridge binary is resolvable on PATH. This
/// gates claude_code's effective transport (design R4 "探针 + 降级"): present →
/// AcpPreferred (mid-turn `elicitation/create` business questions), absent → Cli
/// fallback so ordinary chat keeps working exactly as before.
fn claude_acp_bridge_available() -> bool {
    probe_claude_acp_bridge().is_some()
}

/// 命令行方式的一轮：`claude -p <消息> --output-format stream-json --verbose --include-partial-messages`
/// `--resume <会话号>`（续聊时）。
///
/// Windows 上要经过 `cmd /C claude …`，消息在命令行参数里。cmd 只认它自己的引号规则——消息里的双引号、
/// 百分号、`& | < > ^ ( )` 不处理，会被它当成引号边界、变量名、管道和重定向（v0.10.0 终审包上验证发现：
/// 随消息拼进去的推荐说明块带双引号和竖线，命令行方式每一轮都发不出去）。所以消息用 [`cmd_escape::quote`]
/// 按 cmd 的规则写，再经 `raw_arg` 原样放进命令行（不套 Rust 自己的引号规则）；`/V:OFF` 关掉延迟扩展，
/// `!` 不被当成变量。参数本身不变——claude 认这些参数（`claude --help` 列着，实跑退出码 0）。
///
/// `batch_shim`：`cmd /C claude` 在这个目录下启动的是不是批处理快捷方式（.bat / .cmd）。是的话快捷方式里
/// `%*` 那一行还会把参数再解析一遍，要多做一层转义。
fn build_claude_chat_command(
    req: ChatRequest,
    batch_shim: impl Fn(&str, &std::path::Path) -> bool,
) -> tokio::process::Command {
    let message = req.message.replace('\r', "").replace('\n', "\\n");

    #[cfg(target_os = "windows")]
    {
        let through_batch_shim = batch_shim("claude", std::path::Path::new(&req.project_path));
        let mut cmd = tokio::process::Command::new("cmd");
        cmd.arg("/V:OFF").arg("/C").arg("claude").arg("-p");
        cmd.raw_arg(cmd_escape::quote(&message, through_batch_shim));
        cmd.arg("--output-format")
            .arg("stream-json")
            .arg("--verbose")
            .arg("--include-partial-messages");
        if let Some(ref sid) = req.session_id {
            cmd.arg("--resume").arg(sid);
        }
        cmd.current_dir(&req.project_path);
        crate::process_command::tokio_no_window(&mut cmd);
        cmd
    }

    #[cfg(not(target_os = "windows"))]
    {
        let _ = batch_shim;
        let mut args: Vec<String> = vec![
            "-p".into(),
            message,
            "--output-format".into(),
            "stream-json".into(),
            "--verbose".into(),
            "--include-partial-messages".into(),
        ];
        if let Some(ref sid) = req.session_id {
            args.push("--resume".into());
            args.push(sid.clone());
        }
        let mut cmd = tokio::process::Command::new("claude");
        cmd.args(&args).current_dir(&req.project_path);
        cmd
    }
}

/// Windows 上命令行方式的消息要经过 `cmd /C claude -p <消息> …`：这里管「怎么写，cmd 才会把它原样送到」。
/// 规则是拿小程序把它实际收到的命令行打出来逐字对出来的（16 组样本两种安装方式全一致）。
#[cfg(target_os = "windows")]
mod cmd_escape {
    use std::path::Path;

    /// cmd 在引号外当成命令分隔符、管道、重定向、转义符、括号块的字符。
    const CMD_SPECIALS: [char; 7] = ['&', '|', '<', '>', '^', '(', ')'];

    /// 把一段文字写成「经过 cmd 仍逐字不变」的参数。
    ///
    /// 文字按双引号、百分号切成若干段，每段用双引号包住——段里除了引号和百分号全是字面量
    /// （`& | < > ^ ( )`、空格都不用管；`!` 配合命令上的 `/V:OFF`）。
    /// - 双引号写成 `\^"`：对 cmd 是被 `^` 转义的引号，不改变它「在不在引号里」；对目标程序是 `\"`。
    /// - 百分号写成 `^%`：两个百分号之间隔着引号，cmd 不会把中间的文字当变量名展开。
    /// - 段后面紧跟着一个引号，所以段末尾的反斜杠要加倍（目标程序按 Windows 规则解析引号前的反斜杠）。
    ///
    /// `batch_shim`：目标是不是批处理快捷方式（npm 装出来的 `.cmd`）。快捷方式里 `%*` 那一行会把参数
    /// 再解析一遍，那一遍的引号开关和第一遍差一位——消息里出现过奇数个双引号之后的那些段，对它是「在引号外」。
    /// 这些段里的 cmd 特殊字符前面补一个 `^`（第一遍在引号里，`^` 是字面量；第二遍在引号外，正好被它吃掉）。
    pub fn quote(text: &str, batch_shim: bool) -> String {
        fn push_run(out: &mut String, run: &str, exposed: bool) {
            out.push('"');
            for c in run.chars() {
                if exposed && CMD_SPECIALS.contains(&c) {
                    out.push('^');
                }
                out.push(c);
            }
            let trailing = run.chars().rev().take_while(|c| *c == '\\').count();
            out.push_str(&"\\".repeat(trailing));
            out.push('"');
        }

        let mut out = String::with_capacity(text.len() + 8);
        let mut run = String::new();
        let mut quotes_before = 0usize;
        for c in text.chars() {
            match c {
                '"' | '%' => {
                    push_run(&mut out, &run, batch_shim && quotes_before % 2 == 1);
                    run.clear();
                    if c == '"' {
                        out.push_str("\\^\"");
                        quotes_before += 1;
                    } else {
                        out.push_str("^%");
                    }
                }
                _ => run.push(c),
            }
        }
        push_run(&mut out, &run, batch_shim && quotes_before % 2 == 1);
        out
    }

    /// `cmd /C <程序>` 在这个目录下启动的是不是批处理快捷方式（.bat / .cmd）。
    pub fn launches_batch_shim(program: &str, cwd: &Path) -> bool {
        classify(
            program,
            cwd,
            &std::env::var("PATH").unwrap_or_default(),
            &std::env::var("PATHEXT").unwrap_or_default(),
        )
    }

    /// 照 cmd 的查找顺序问 where：当前目录 → PATH 逐个目录，每个目录里按 PATHEXT 的顺序。
    /// 第一个带 PATHEXT 扩展名的结果就是 cmd 会启动的文件。
    fn classify(program: &str, cwd: &Path, path_env: &str, pathext_env: &str) -> bool {
        let pathext = if pathext_env.trim().is_empty() {
            ".COM;.EXE;.BAT;.CMD".to_string()
        } else {
            pathext_env.to_string()
        };
        let extensions: Vec<String> = pathext
            .split(';')
            .filter(|s| !s.trim().is_empty())
            .map(|s| format!(".{}", s.trim().trim_start_matches('.').to_ascii_uppercase()))
            .collect();
        let mut command = std::process::Command::new("where");
        command
            .arg(program)
            .env("PATH", path_env)
            .env("PATHEXT", pathext)
            .current_dir(cwd);
        crate::process_command::std_no_window(&mut command);
        let Ok(output) = command.output() else {
            return false;
        };
        if !output.status.success() {
            return false;
        }
        for line in String::from_utf8_lossy(&output.stdout).lines() {
            let Some(ext) = Path::new(line.trim())
                .extension()
                .map(|e| e.to_string_lossy().to_ascii_uppercase())
            else {
                continue;
            };
            if !extensions.iter().any(|e| e == &format!(".{ext}")) {
                continue;
            }
            return ext == "BAT" || ext == "CMD";
        }
        false
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        use crate::agent::ChatRequest;

        fn temp_dir(tag: &str) -> std::path::PathBuf {
            let dir = std::env::temp_dir().join(format!(
                "jishu-cmd-escape-{}-{}",
                tag,
                std::process::id()
            ));
            std::fs::create_dir_all(&dir).expect("temp dir");
            dir
        }

        fn path_with_first(dir: &Path) -> String {
            format!(
                "{};{}",
                dir.display(),
                std::env::var("PATH").unwrap_or_default()
            )
        }

        /// 经真实的 cmd 把消息送到一个会回显参数的程序（exe 这一层用 echo，快捷方式那一层用只回显参数的 .cmd），
        /// 返回它收到的文字。回显走控制台代码页，样本只用 ASCII。
        fn received_through_cmd(batch: bool, text: &str) -> String {
            use std::os::windows::process::CommandExt;
            let mut command = std::process::Command::new("cmd");
            command.arg("/V:OFF").arg("/C");
            if batch {
                let dir = temp_dir("echo");
                std::fs::write(dir.join("shim.cmd"), b"@echo %*\r\n").expect("shim");
                command.current_dir(&dir).arg("shim.cmd");
            } else {
                command.arg("echo");
            }
            command.arg("-p").raw_arg(quote(text, batch));
            let out = command.output().expect("cmd runs");
            let text = String::from_utf8_lossy(&out.stdout).trim_end().to_string();
            if batch {
                let _ =
                    std::fs::remove_dir_all(command.get_current_dir().expect("cwd").to_path_buf());
            }
            text
        }

        /// 目标程序收到的命令行文字：和 [`quote`] 同样的分段，只是不带插进去的转义符——收到的和它一样，
        /// 说明插进去的 `^` 全被 cmd（和快捷方式那一层）吃掉了、消息里自带的 `^` 都还在。
        fn received_form(text: &str) -> String {
            fn push_run(out: &mut String, run: &str) {
                out.push('"');
                out.push_str(run);
                let trailing = run.chars().rev().take_while(|c| *c == '\\').count();
                out.extend(std::iter::repeat('\\').take(trailing));
                out.push('"');
            }
            let mut out = String::new();
            let mut run = String::new();
            for c in text.chars() {
                match c {
                    '"' => {
                        push_run(&mut out, &run);
                        run.clear();
                        out.push_str("\\\"");
                    }
                    '%' => {
                        push_run(&mut out, &run);
                        run.clear();
                        out.push('%');
                    }
                    _ => run.push(c),
                }
            }
            push_run(&mut out, &run);
            out
        }

        #[test]
        fn a_plain_message_is_just_quoted() {
            assert_eq!(
                quote("不要调用任何工具，只回复两个字", false),
                "\"不要调用任何工具，只回复两个字\""
            );
            assert_eq!(quote("", true), "\"\"");
        }

        #[test]
        fn a_double_quote_is_hidden_from_cmd_and_left_for_the_program() {
            assert_eq!(quote("a\"b", false), "\"a\"\\^\"\"b\"");
            assert_eq!(quote("甲\"乙\"丙", false), "\"甲\"\\^\"\"乙\"\\^\"\"丙\"");
        }

        #[test]
        fn a_percent_sign_is_not_taken_as_a_variable_name() {
            assert_eq!(quote("%PATH%", false), "\"\"^%\"PATH\"^%\"\"");
            assert_eq!(quote("100%", false), "\"100\"^%\"\"");
        }

        #[test]
        fn a_backslash_before_the_closing_quote_is_doubled() {
            assert_eq!(quote("C:\\dir\\", false), "\"C:\\dir\\\\\"");
            assert_eq!(quote("a\\\"b", false), "\"a\\\\\"\\^\"\"b\"");
        }

        #[test]
        fn through_a_batch_shim_the_stretches_after_an_odd_number_of_quotes_carry_carets() {
            assert_eq!(quote("甲\"乙 & 丙", true), "\"甲\"\\^\"\"乙 ^& 丙\"");
            assert_eq!(
                quote("甲\"乙\"丙 & 丁", true),
                "\"甲\"\\^\"\"乙\"\\^\"\"丙 & 丁\""
            );
            assert_eq!(quote("乙 & 丙", true), "\"乙 & 丙\"");
        }

        #[test]
        fn cmd_hands_the_message_to_an_exe_unchanged() {
            for text in [
                "plain message",
                "say \"hi\" there",
                "%PATH% and %cd% and 100%",
                "a & b | c < d > e ^ f (g)",
                "back\\slash\\ \\\\\"q\"",
            ] {
                assert_eq!(
                    received_through_cmd(false, text),
                    format!("-p {}", received_form(text)),
                    "sample: {text:?}"
                );
            }
        }

        #[test]
        fn cmd_hands_the_message_through_a_batch_shim_unchanged() {
            for text in [
                "plain message",
                "say \"hi\" there",
                "%PATH% and %cd% and 100%",
                "a\"b & c | d < e > f ^ g (h)",
                "a\"b\"c & d | e",
                "back\\slash\\ \\\\\"q\"",
            ] {
                assert_eq!(
                    received_through_cmd(true, text),
                    format!("-p {}", received_form(text)),
                    "sample: {text:?}"
                );
            }
        }

        #[test]
        fn the_launch_check_follows_cmds_search_order() {
            let dir = temp_dir("launch");
            for sub in ["batch", "exe", "none"] {
                std::fs::create_dir_all(dir.join(sub)).expect("sub dir");
            }
            std::fs::write(dir.join("batch").join("claude.cmd"), b"@echo off\r\n").expect("shim");
            std::fs::write(dir.join("exe").join("claude.exe"), b"").expect("exe");
            let none = dir.join("none");
            let path = |first: &Path| path_with_first(first);
            assert!(classify("claude", &none, &path(&dir.join("batch")), ""));
            assert!(!classify("claude", &none, &path(&dir.join("exe")), ""));
            // PATH 的先后说了算：exe 的目录排在前面的，cmd 启动的是 exe
            assert!(!classify(
                "claude",
                &none,
                &format!(
                    "{};{};{}",
                    dir.join("exe").display(),
                    dir.join("batch").display(),
                    std::env::var("PATH").unwrap_or_default()
                ),
                "",
            ));
            // 当前目录优先于 PATH
            assert!(classify(
                "claude",
                &dir.join("batch"),
                &path(&dir.join("exe")),
                ""
            ));
            assert!(!classify(
                "no-such-program-xyz",
                &none,
                &path(&dir.join("batch")),
                ""
            ));
            let _ = std::fs::remove_dir_all(&dir);
        }

        #[test]
        fn the_chat_command_hands_the_whole_message_and_every_flag_to_the_program() {
            let dir = temp_dir("chat");
            std::fs::write(dir.join("claude.cmd"), b"@echo %*\r\n").expect("shim");
            let req = ChatRequest {
                project_path: dir.to_string_lossy().to_string(),
                session_id: Some("sid-1".to_string()),
                message: "say \"hi %PATH% & (x)\nline 2".to_string(),
                model_override: None,
                task_session: false,
            };
            let mut cmd = super::super::build_claude_chat_command(req, |_, _| true);
            cmd.env("PATH", path_with_first(&dir));
            let out = cmd.into_std().output().expect("cmd runs");
            let got = String::from_utf8_lossy(&out.stdout).trim_end().to_string();
            let expected = format!(
                "-p {} --output-format stream-json --verbose --include-partial-messages --resume sid-1",
                received_form("say \"hi %PATH% & (x)\\nline 2")
            );
            assert_eq!(
                got,
                expected,
                "stderr: {}",
                String::from_utf8_lossy(&out.stderr)
            );
            let _ = std::fs::remove_dir_all(&dir);
        }
    }
}

/// Install the `claude-agent-acp` bridge globally via npm. The published npm
/// package is `@agentclientprotocol/claude-agent-acp`; its `bin` field exposes
/// the `claude-agent-acp` command the probe above looks for (verified against
/// the upstream package.json at agentclientprotocol/claude-agent-acp).
async fn install_claude_agent_acp() -> Result<String, String> {
    let mut cmd = crate::os_adapter::shell::shell_command(
        "npm",
        vec![
            "install".to_string(),
            "-g".to_string(),
            "@agentclientprotocol/claude-agent-acp".to_string(),
        ],
    );

    #[cfg(target_os = "windows")]
    crate::process_command::tokio_no_window(&mut cmd);

    let output = cmd
        .output()
        .await
        .map_err(|e| format!("Failed to run npm install: {e}"))?;

    if output.status.success() {
        Ok(String::from_utf8_lossy(&output.stdout).to_string())
    } else {
        Err(format!(
            "npm install failed: {}",
            String::from_utf8_lossy(&output.stderr)
        ))
    }
}

/// Pure resolution decision, factored out so the logic is unit-testable without
/// depending on the host PATH: AcpPreferred when the bridge is present, Cli
/// otherwise (identical to the pre-migration behavior).
fn resolve_transport_given(bridge_available: bool) -> crate::agent::TransportSurface {
    if bridge_available {
        crate::agent::TransportSurface::AcpPreferred
    } else {
        crate::agent::TransportSurface::Cli
    }
}

impl TransportAdapter for ClaudeCodeAgent {
    fn transport_surface(&self) -> crate::agent::TransportSurface {
        // Declarative target (design R4): claude_code speaks ACP via the
        // claude-agent-acp bridge, which routes AskUserQuestion to
        // `elicitation/create` for mid-turn business questions (unstable,
        // capability-gated, no fork). The EFFECTIVE transport — probed at
        // dispatch — is `resolve_transport()`; this stays AcpPreferred so the
        // dispatch upgrades claude_code to ACP whenever the bridge is installed.
        crate::agent::TransportSurface::AcpPreferred
    }

    fn resolve_transport(&self) -> crate::agent::TransportSurface {
        resolve_transport_given(claude_acp_bridge_available())
    }

    fn build_acp_command(
        &self,
        _req: &ChatRequest,
    ) -> Result<crate::agent::AcpCommandSpec, String> {
        // claude-agent-acp is a stdio JSON-RPC server launched with no args
        // (it reads ACP requests from stdin). On Windows the npm bin is a `.cmd`
        // shim that CreateProcess cannot resolve directly, so wrap it in
        // `cmd /C` — mirroring build_chat_command's Windows handling.
        #[cfg(target_os = "windows")]
        {
            Ok(crate::agent::AcpCommandSpec {
                program: "cmd".to_string(),
                args: vec!["/C".to_string(), "claude-agent-acp".to_string()],
                envs: Vec::new(),
            })
        }
        #[cfg(not(target_os = "windows"))]
        {
            Ok(crate::agent::AcpCommandSpec {
                program: "claude-agent-acp".to_string(),
                args: Vec::new(),
                envs: Vec::new(),
            })
        }
    }

    fn build_chat_command(&self, req: ChatRequest) -> tokio::process::Command {
        #[cfg(target_os = "windows")]
        return build_claude_chat_command(req, cmd_escape::launches_batch_shim);
        #[cfg(not(target_os = "windows"))]
        build_claude_chat_command(req, |_, _| false)
    }

    fn abort_chat_sequence(&self) -> Option<&'static [u8]> {
        Some(b"\x1b")
    }
}

impl ConfigAdapter for ClaudeCodeAgent {
    fn permission_modes(&self) -> Option<(Vec<String>, crate::agent::PermissionModeProvider)> {
        // P-3：值与 project_settings_surface.access_modes 一致，读写仍走项目设置。
        Some((
            vec![
                "default".to_string(),
                "bypassPermissions".to_string(),
                "plan".to_string(),
            ],
            crate::agent::PermissionModeProvider::ProjectSettings,
        ))
    }

    fn config_surface(&self) -> crate::agent::ConfigSurface {
        crate::agent::ConfigSurface::Structured {
            schema_id: "claude-config".to_string(),
            supports_model_picker: true,
            supports_small_model: true,
            supports_large_model: true,
            supports_api_provider: true,
            supports_proxy_setup: true,
            supports_config_test: true,
            model_catalog: Some("claude".to_string()),
            supports_custom_providers: false,
            supports_model_providers: false,
            supports_thinking_budget: true,
            supports_reasoning_effort: false,
        }
    }

    fn load_config(&self) -> Result<serde_json::Value, String> {
        let config = crate::config::load_config().map_err(|e| e.to_string())?;
        serde_json::to_value(config).map_err(|e| e.to_string())
    }

    fn save_config(&self, config: &serde_json::Value) -> Result<(), String> {
        let typed: crate::config::ClaudeConfig =
            serde_json::from_value(config.clone()).map_err(|e| format!("Invalid config: {}", e))?;
        crate::config::save_config(&typed).map_err(|e| e.to_string())
    }

    fn config_templates(&self) -> Vec<crate::hub::ConfigTemplate> {
        // v0.7.4 审查 A4：模版内容是 claude 私有知识，从 hub 层迁回 adapter
        //（对比 jishu 模版内聚在 jishu_self），hub 层只留 ConfigTemplate 契约类型。
        vec![
            crate::hub::ConfigTemplate {
                id: "native-api".into(),
                name: "原生 API (Native)".into(),
                description: "使用 Anthropic 官方 API，直接触发原生授权引导。".into(),
                config: anthropic_official_config(),
                requires_fill: true,
                model_store_patch: None,
            },
            crate::hub::ConfigTemplate {
                id: "proxy-config".into(),
                name: "中转配置 (Proxy)".into(),
                description: "使用国内主流模型供应商（如智谱、阿里、Minimax）进行中转。".into(),
                config: third_party_proxy_config(),
                requires_fill: true,
                model_store_patch: None,
            },
        ]
    }

    fn as_raw_config(&self) -> Option<&dyn crate::agent::config_roles::RawConfigStore> {
        Some(self)
    }

    fn as_backup_store(&self) -> Option<&dyn crate::agent::config_roles::ConfigBackupStore> {
        Some(self)
    }

    fn as_transport_bridge(
        &self,
    ) -> Option<&dyn crate::agent::config_roles::TransportBridgeDependency> {
        Some(self)
    }
}

impl crate::agent::config_roles::RawConfigStore for ClaudeCodeAgent {
    fn config_format(&self) -> Option<String> {
        Some("json".to_string())
    }

    fn load_raw_config(&self) -> Result<String, String> {
        let path = crate::config::config_path().map_err(|e| e.to_string())?;
        if !path.exists() {
            return Ok(String::new());
        }
        std::fs::read_to_string(&path).map_err(|e| e.to_string())
    }

    fn save_raw_config(&self, content: &str) -> Result<(), String> {
        // Validate JSON before saving
        let _: serde_json::Value =
            serde_json::from_str(content).map_err(|e| format!("Invalid JSON: {}", e))?;
        crate::config::backup_config().map_err(|e| e.to_string())?;
        let path = crate::config::config_path().map_err(|e| e.to_string())?;
        crate::util::atomic_write(&path, content.as_bytes()).map_err(|e| e.to_string())
    }
}

impl crate::agent::config_roles::ConfigBackupStore for ClaudeCodeAgent {
    fn list_backups(&self) -> Result<Vec<crate::config::BackupEntry>, String> {
        crate::config::list_backups().map_err(|e| e.to_string())
    }

    fn restore_backup(&self, path: &str) -> Result<(), String> {
        crate::config::restore_backup(path).map_err(|e| e.to_string())
    }

    fn export_config(&self, path: &str) -> Result<(), String> {
        crate::config::export_config(path).map_err(|e| e.to_string())
    }

    fn import_config(&self, path: &str) -> Result<serde_json::Value, String> {
        let config = crate::config::import_config(path).map_err(|e| e.to_string())?;
        serde_json::to_value(config).map_err(|e| e.to_string())
    }

    // ── Transport-bridge methods ──
    // claude_code's effective transport is AcpPreferred only when the external
    // `claude-agent-acp` bridge is installed (probe-gated, design R4). The
    // env-check page surfaces this dependency and installs it on demand, the
    // same way jishu agent handles the pi-mcp-adapter.
}

impl crate::agent::config_roles::TransportBridgeDependency for ClaudeCodeAgent {
    fn check_transport_bridge(&self) -> Result<serde_json::Value, String> {
        // Same probe that gates resolve_transport(): the effective transport
        // upgrades to AcpPreferred only when this binary is resolvable.
        let path = probe_claude_acp_bridge();
        let installed = path.is_some();
        let version = path.as_ref().and_then(super::discovery::version_of_sync);
        Ok(serde_json::json!({
            "installed": installed,
            "version": version,
            "name": "claude-agent-acp",
        }))
    }

    fn install_transport_bridge(
        &self,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<String, String>> + Send + '_>>
    {
        Box::pin(async { Self::install_transport_bridge_standalone().await })
    }
}

/// Claude Code 给项目建的文件夹叫什么（v0.10.0 终审 Z-NEW-1）。
///
/// 它把项目路径里**所有**不是字母、数字的字符都换成横线；hub 的项目编码
/// （[`crate::project::encode_project_path`]）只换斜杠、冒号和空格，点、括号这些原样留着。路径里没有这类
/// 字符时两个名字一样；有就不一样——hub 拿自己的编码去找 Claude 的文件夹，找不到，会话读不出来（实测：
/// 路径里带点的目录下 Claude Code 的会话，侧栏「常规会话 (0)」、打开是空白；任务指挥台的默认空间
/// `…\.jishu-hub\JishuProjects` 正是这样一个目录）。
///
/// 从 hub 的编码推 Claude 的名字：把剩下的非字母数字都换成横线（两家对斜杠、`:\`、空格的输出相同，
/// 所以推出来的就是 Claude 的名字）。拿不准的按文件夹在不在定：推出来的在就用它；不在、而按 hub 编码
/// 命名的文件夹在（Claude Code 哪天换了规则），就用那个；都不在返回推出来的那个（调用方照旧报找不到）。
fn claude_project_dir(projects_dir: &std::path::Path, encoded_name: &str) -> std::path::PathBuf {
    let claude_name = claude_project_dir_name(encoded_name);
    let claude_dir = projects_dir.join(&claude_name);
    if claude_dir.exists() || claude_name == encoded_name {
        return claude_dir;
    }
    let as_encoded = projects_dir.join(encoded_name);
    if as_encoded.exists() {
        return as_encoded;
    }
    claude_dir
}

/// [`claude_project_dir`] 里的那一步换算：非字母数字的字符一律换成横线。
fn claude_project_dir_name(encoded_name: &str) -> String {
    encoded_name
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect()
}

impl SessionAdapter for ClaudeCodeAgent {
    fn list_sessions(&self, encoded_name: &str) -> Result<Vec<crate::session::Session>, String> {
        let home = dirs::home_dir().ok_or("Cannot find home directory")?;
        let projects_dir = home.join(".claude").join("projects");
        let project_dir = claude_project_dir(&projects_dir, encoded_name);
        if !project_dir.exists() {
            return Err(format!("Project directory not found: {}", encoded_name));
        }

        let mut all_sessions = crate::session::list_sessions_with_filter(
            &project_dir,
            is_claude_internal_jsonl_record,
        );

        if let Ok(secondaries) = crate::hub::get_merged_secondaries(encoded_name) {
            for sec in secondaries {
                let sec_dir = claude_project_dir(&projects_dir, &sec);
                if sec_dir.exists() {
                    let mut sec_sessions = crate::session::list_sessions_with_filter(
                        &sec_dir,
                        is_claude_internal_jsonl_record,
                    );
                    all_sessions.append(&mut sec_sessions);
                }
            }
        }

        all_sessions.sort_by_key(|s| std::cmp::Reverse(s.started_at));
        // v0.7.0 需求一：回填 agent_id（通用 load_session 不知 agent，adapter 补齐）。
        for session in &mut all_sessions {
            session.agent_id = Some("claude-code".to_string());
        }
        Ok(all_sessions)
    }

    fn delete_session(&self, session_id: &str, encoded_name: &str) -> Result<(), String> {
        // Session ids are UUIDs; reject anything that could escape the
        // project directory via path separators.
        if session_id.is_empty() || session_id.contains(['/', '\\']) || session_id.contains("..") {
            return Err(format!("Invalid session id: {session_id}"));
        }
        let home = dirs::home_dir().ok_or("Cannot find home directory")?;
        let projects_dir = home.join(".claude").join("projects");
        let path =
            claude_project_dir(&projects_dir, encoded_name).join(format!("{session_id}.jsonl"));
        if !path.is_file() {
            return Err(format!("Session file not found: {session_id}"));
        }
        std::fs::remove_file(&path).map_err(|e| format!("Failed to delete session file: {e}"))
    }

    fn get_session_messages(
        &self,
        session_id: &str,
        encoded_name: &str,
    ) -> Result<Vec<crate::session::Message>, String> {
        let home = dirs::home_dir().ok_or("Cannot find home directory")?;
        let projects_dir = home.join(".claude").join("projects");
        let session_path =
            claude_project_dir(&projects_dir, encoded_name).join(format!("{}.jsonl", session_id));
        if !session_path.exists() {
            return Err(format!("Session file not found: {session_id}"));
        }
        crate::session::load_session_with_filter(&session_path, is_claude_internal_jsonl_record)
            .map(|s| s.messages)
            .ok_or_else(|| format!("Failed to parse session: {}", session_id))
    }

    fn persist_interaction_blocks(
        &self,
        session_path: Option<&str>,
        session_id: Option<&str>,
        encoded_name: Option<&str>,
        interactions: Vec<serde_json::Value>,
    ) -> Result<(), String> {
        let path = if let Some(path) = session_path.filter(|path| path.ends_with(".jsonl")) {
            std::path::PathBuf::from(path)
        } else if let (Some(session_id), Some(encoded_name)) = (session_id, encoded_name) {
            self.list_sessions(encoded_name)?
                .into_iter()
                .find(|session| session.id == session_id)
                .map(|session| session.path)
                .ok_or_else(|| format!("Session not found in adapter listing: {session_id}"))?
        } else {
            log::warn!(
                "persist_interaction_blocks: claude_code cannot resolve session path without session id and encoded project"
            );
            return Ok(());
        };

        crate::session::persist_interaction_blocks_to_jsonl_path(&path, interactions)
    }

    fn persist_partial_assistant(
        &self,
        session_path: Option<&str>,
        session_id: Option<&str>,
        encoded_name: Option<&str>,
        text: &str,
        thinking: &str,
    ) -> Result<(), String> {
        // Resolve the claude transcript JSONL the same way interaction blocks
        // do: prefer an explicit .jsonl path, else look the session up by id.
        let path = if let Some(path) = session_path.filter(|path| path.ends_with(".jsonl")) {
            std::path::PathBuf::from(path)
        } else if let (Some(session_id), Some(encoded_name)) = (session_id, encoded_name) {
            self.list_sessions(encoded_name)?
                .into_iter()
                .find(|session| session.id == session_id)
                .map(|session| session.path)
                .ok_or_else(|| format!("Session not found in adapter listing: {session_id}"))?
        } else {
            log::warn!(
                "persist_partial_assistant: claude_code cannot resolve session path without a .jsonl path or (session id, encoded project)"
            );
            return Ok(());
        };

        crate::session::persist_partial_assistant_to_jsonl_path(&path, text, thinking)
    }

    fn load_history(&self) -> Vec<crate::history::HistoryEntry> {
        crate::history::load_history()
    }
}

impl TerminalAdapter for ClaudeCodeAgent {
    fn open_in_terminal(
        &self,
        project_path: &str,
        resume_session_id: Option<&str>,
    ) -> Result<u32, Box<dyn std::error::Error>> {
        let command = resume_session_id
            .map(|sid| self.build_resume_command(sid))
            .unwrap_or_else(|| self.build_launch_command());
        let window_id = resume_session_id
            .map(|sid| crate::agent::command_config::terminal_window_id("claude-code", sid));
        crate::command::open_agent_terminal(project_path, &command, window_id.as_deref())
    }

    fn open_in_terminal_with_command(
        &self,
        project_path: &str,
        command: &str,
    ) -> Result<u32, Box<dyn std::error::Error>> {
        crate::command::open_in_terminal_with_command(project_path, command)
    }

    fn build_resume_command(&self, session_id: &str) -> String {
        format!("claude --resume {session_id}")
    }

    fn build_launch_command(&self) -> String {
        "claude".to_string()
    }

    fn built_in_commands(&self) -> Vec<crate::agent::command_config::AgentCommandPreset> {
        use crate::agent::command_config::AgentCommandPreset;
        vec![
            AgentCommandPreset {
                name: "claude --version".into(),
                command: "claude --version".into(),
            },
            AgentCommandPreset {
                name: "claude mcp list".into(),
                command: "claude mcp list".into(),
            },
        ]
    }
}

impl ProjectAdapter for ClaudeCodeAgent {
    fn project_settings_surface(&self) -> crate::agent::ProjectSettingsSurface {
        crate::agent::ProjectSettingsSurface::Supported {
            scopes: vec![
                crate::agent::ProjectSettingsScope::Shared,
                crate::agent::ProjectSettingsScope::Local,
            ],
            access_modes: vec![
                "default".to_string(),
                "bypassPermissions".to_string(),
                "plan".to_string(),
            ],
            fields: vec![
                "permissions".to_string(),
                "env".to_string(),
                "model".to_string(),
                "hooks".to_string(),
            ],
        }
    }

    fn scan_projects(&self) -> Vec<crate::project::Project> {
        crate::project::scan_projects()
    }

    fn add_project(&self, path: &str) -> Option<crate::project::Project> {
        crate::project::add_project(path)
    }

    fn decode_project_path(&self, encoded: &str) -> String {
        crate::project::decode_project_path(encoded)
    }

    fn encode_project_path(&self, path: &str) -> String {
        crate::project::encode_project_path(path)
    }

    fn get_level1_dir(&self, path: &str) -> Option<String> {
        crate::project::get_level1_dir(path)
    }

    fn init_project(&self, project_path: &str) -> Result<bool, String> {
        let command = self.build_init_command();
        crate::command::open_in_terminal_with_command(project_path, &command)
            .map(|_| true)
            .map_err(|e| e.to_string())
    }

    fn load_project_settings(
        &self,
        path: &str,
    ) -> Result<crate::project_config::ProjectSettings, String> {
        crate::project_config::load_project_settings(path).map_err(|e| e.to_string())
    }

    fn load_project_settings_local(
        &self,
        path: &str,
    ) -> Result<crate::project_config::ProjectSettings, String> {
        crate::project_config::load_project_settings_local(path).map_err(|e| e.to_string())
    }

    fn save_project_settings(
        &self,
        path: &str,
        settings: &crate::project_config::ProjectSettings,
    ) -> Result<(), String> {
        crate::project_config::save_project_settings(path, settings).map_err(|e| e.to_string())
    }

    fn save_project_settings_local(
        &self,
        path: &str,
        settings: &crate::project_config::ProjectSettings,
    ) -> Result<(), String> {
        crate::project_config::save_project_settings_local(path, settings)
            .map_err(|e| e.to_string())
    }

    fn load_claude_md(&self, path: &str) -> Result<Option<String>, String> {
        crate::project_config::load_claude_md(path).map_err(|e| e.to_string())
    }

    // v0.10.0 需求1（实施细化 M-r）：项目指令文件路径表——Claude Code 读项目根的
    // CLAUDE.md 与 .claude/CLAUDE.md。
    fn instruction_files(
        &self,
        project_path: &str,
    ) -> Result<Vec<crate::agent::InstructionFile>, String> {
        Ok(crate::agent::instruction_files_in(
            project_path,
            &["CLAUDE.md", ".claude/CLAUDE.md"],
        ))
    }
}

impl EventNormalizer for ClaudeCodeAgent {
    fn stream_event_normalizer(&self) -> super::StreamEventNormalizer {
        normalize_stream_event
    }

    fn parse_stream_event(&self, event: &serde_json::Value) -> String {
        match event.get("type").and_then(|v| v.as_str()) {
            Some("system") => event
                .get("subtype")
                .and_then(|v| v.as_str())
                .unwrap_or("system"),
            Some("stream_event") => "delta",
            Some("result") => "result",
            Some("assistant") => "message",
            Some(t) => t,
            None => "unknown",
        }
        .to_string()
    }
}

fn now_ms() -> i64 {
    crate::util::now_ms()
}

/// 「原生 API」模版配置：Anthropic 官方直连（v0.7.4 审查 A4 从 hub 层迁入；
/// v0.7.5 需求6 迭代三补 permissions.defaultMode 行为字段——claude settings
/// 真实字段，与模型配置一同构成完整模版）。
fn anthropic_official_config() -> serde_json::Value {
    let config = crate::config::ClaudeConfig {
        api_provider: Some("anthropic".into()),
        model: Some("claude-sonnet-4-6".into()),
        permissions: Some(crate::config::PermissionsConfig {
            allow: None,
            deny: None,
            default_mode: Some("default".into()),
            additional_directories: None,
        }),
        env: Some({
            let mut env = std::collections::HashMap::new();
            env.insert("ANTHROPIC_AUTH_TOKEN".into(), String::new());
            env
        }),
        ..Default::default()
    };
    serde_json::to_value(config).unwrap_or_default()
}

/// 「中转配置」模版配置：国内中转供应商（baseURL/token/model 三项补填）。
fn third_party_proxy_config() -> serde_json::Value {
    let config = crate::config::ClaudeConfig {
        api_provider: Some("anthropic".into()),
        permissions: Some(crate::config::PermissionsConfig {
            allow: None,
            deny: None,
            default_mode: Some("default".into()),
            additional_directories: None,
        }),
        env: Some({
            let mut env = std::collections::HashMap::new();
            env.insert("ANTHROPIC_BASE_URL".into(), String::new());
            env.insert("ANTHROPIC_AUTH_TOKEN".into(), String::new());
            env.insert("ANTHROPIC_MODEL".into(), String::new());
            env
        }),
        ..Default::default()
    };
    serde_json::to_value(config).unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent::normalized::{NormalizedEvent, TurnEndReason};

    #[test]
    fn normalizes_claude_text_delta() {
        let event = serde_json::json!({
            "type": "stream_event",
            "event": {
                "type": "content_block_delta",
                "delta": { "type": "text_delta", "text": "hello" }
            }
        });

        assert_eq!(
            normalize_stream_event(&event),
            vec![NormalizedEvent::TextDelta {
                delta: "hello".to_string()
            }]
        );
    }

    #[test]
    fn normalizes_claude_tool_use_message() {
        let event = serde_json::json!({
            "type": "assistant",
            "message": {
                "content": [{
                    "type": "tool_use",
                    "id": "toolu_1",
                    "name": "Read",
                    "input": { "file_path": "README.md" }
                }]
            }
        });

        assert_eq!(
            normalize_stream_event(&event),
            vec![NormalizedEvent::ToolUseStart {
                call_id: "toolu_1".to_string(),
                tool: "Read".to_string(),
                input: serde_json::json!({ "file_path": "README.md" }),
                view: Some(crate::agent::tool_view::ToolView {
                    kind: crate::agent::tool_view::ToolViewKind::FileRead,
                    locations: vec![crate::agent::tool_view::ViewLocation {
                        path: "README.md".to_string(),
                        line: None,
                    }],
                }),
            }]
        );
    }

    #[test]
    fn normalizes_claude_result() {
        let event = serde_json::json!({
            "type": "result",
            "session_id": "abc123",
            "subtype": "success"
        });

        assert_eq!(
            normalize_stream_event(&event),
            vec![
                NormalizedEvent::SessionResolved {
                    session_id: "abc123".to_string()
                },
                NormalizedEvent::TurnComplete {
                    reason: TurnEndReason::Complete,
                    usage: None,
                },
            ]
        );
    }

    #[test]
    fn filters_claude_meta_skill_context_records() {
        let record = serde_json::json!({
            "type": "user",
            "isMeta": true,
            "sourceToolUseID": "call_skill",
            "message": {
                "role": "user",
                "content": [{
                    "type": "text",
                    "text": "Base directory for this skill: C:\\Users\\me\\.claude\\skills\\graphify"
                }]
            }
        });

        assert!(is_claude_internal_jsonl_record(&record));
    }

    #[test]
    fn filters_claude_task_notification_records() {
        let record = serde_json::json!({
            "type": "user",
            "origin": { "kind": "task-notification" },
            "message": {
                "role": "user",
                "content": "<task-notification>\n<task-id>a24c09786e84bbcda</task-id>\n</task-notification>"
            }
        });

        assert!(is_claude_internal_jsonl_record(&record));
    }

    #[test]
    fn keeps_normal_claude_user_records() {
        let record = serde_json::json!({
            "type": "user",
            "message": {
                "role": "user",
                "content": "Please run /graphify . --update"
            }
        });

        assert!(!is_claude_internal_jsonl_record(&record));
    }

    // --- transport migration: Cli → AcpPreferred (probe-gated, design R4) -----

    #[test]
    fn declarative_transport_surface_is_acp_preferred() {
        // The design target is AcpPreferred (claude-agent-acp bridge). The
        // EFFECTIVE transport is probed separately by resolve_transport().
        let agent = ClaudeCodeAgent::new();
        assert_eq!(
            agent.transport_surface(),
            crate::agent::TransportSurface::AcpPreferred
        );
    }

    #[test]
    fn resolve_transport_upgrades_to_acp_when_bridge_present() {
        assert_eq!(
            resolve_transport_given(true),
            crate::agent::TransportSurface::AcpPreferred
        );
    }

    #[test]
    fn resolve_transport_falls_back_to_cli_when_bridge_absent() {
        // Bridge absent (the common case without claude-agent-acp installed) →
        // Cli, identical to the pre-migration behavior. This is the safety
        // guarantee: no regression when the bridge is missing.
        assert_eq!(
            resolve_transport_given(false),
            crate::agent::TransportSurface::Cli
        );
    }

    #[test]
    fn build_acp_command_targets_claude_agent_acp() {
        let agent = ClaudeCodeAgent::new();
        let spec = agent
            .build_acp_command(&ChatRequest {
                project_path: "/p".to_string(),
                session_id: None,
                message: "hi".to_string(),
                model_override: None,
                task_session: false,
            })
            .expect("claude_code supports ACP");

        // claude-agent-acp is a no-arg stdio server. On Windows the npm `.cmd`
        // shim is wrapped in `cmd /C`; elsewhere it is invoked directly.
        #[cfg(target_os = "windows")]
        {
            assert_eq!(spec.program, "cmd");
            assert_eq!(
                spec.args,
                vec!["/C".to_string(), "claude-agent-acp".to_string()]
            );
        }
        #[cfg(not(target_os = "windows"))]
        {
            assert_eq!(spec.program, "claude-agent-acp");
            assert!(spec.args.is_empty());
        }
        assert!(spec.envs.is_empty());
    }

    // --- transport-bridge detection (claude-agent-acp, design R4) ---

    #[test]
    fn claude_code_supports_transport_bridge() {
        // v0.8.1 M1：supports_mcp/supports_transport_bridge 布尔双轨删除，
        // 改判 as_transport_bridge() 是否 Some。
        let agent = ClaudeCodeAgent::new();
        assert!(agent.as_transport_bridge().is_some());
    }

    #[test]
    fn check_transport_bridge_reports_claude_agent_acp() {
        // The `installed`/`version` fields depend on the host PATH, but the
        // `name` (the human-facing binary label the env-check page shows) is a
        // fixed contract: it must match what the probe looks for.
        let agent = ClaudeCodeAgent::new();
        let status = agent
            .as_transport_bridge()
            .expect("bridge role declared")
            .check_transport_bridge()
            .expect("bridge status should resolve");
        assert_eq!(status["name"], serde_json::json!("claude-agent-acp"));
        assert!(status["installed"].is_boolean());
    }

    /// v0.10.0 终审 Z-P1-9：包目录被删、只剩 npm 的启动快捷方式时，桥接程序算没装——「装了」得是真的
    /// 跑得起来。认不出快捷方式的格式时不拦。
    #[cfg(target_os = "windows")]
    #[test]
    fn a_leftover_launcher_shim_whose_program_is_gone_counts_as_not_installed() {
        let dir = tempfile::tempdir().expect("临时目录");
        let shim = dir.path().join("claude-agent-acp.cmd");
        // npm 生成快捷方式的写法（照真实的抄）：先看自己旁边有没有 node.exe——有就用、没有用 PATH 上的，
        // 所以这一行引的 node.exe 不在是正常的；要运行的脚本写在最后一行，在 `%dp0%`（快捷方式所在目录）下面。
        std::fs::write(
            &shim,
            "@ECHO off\n\
             SETLOCAL\n\
             IF EXIST \"%dp0%\\node.exe\" (\n\
               SET \"_prog=%dp0%\\node.exe\"\n\
             ) ELSE (\n\
               SET \"_prog=node\"\n\
             )\n\
             endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & \"%_prog%\"  \"%dp0%\\node_modules\\@agentclientprotocol\\claude-agent-acp\\dist\\index.js\" %*\n",
        )
        .expect("写下快捷方式");
        assert!(
            !super::bridge_shim_is_intact(&shim),
            "脚本文件不在：这个快捷方式跑不起来"
        );
        let script = dir
            .path()
            .join("node_modules")
            .join("@agentclientprotocol")
            .join("claude-agent-acp")
            .join("dist")
            .join("index.js");
        std::fs::create_dir_all(script.parent().unwrap()).expect("建包目录");
        std::fs::write(&script, "").expect("写下脚本");
        assert!(
            super::bridge_shim_is_intact(&shim),
            "脚本文件在就是装了——旁边没有 node.exe 不算坏（它用 PATH 上的）"
        );

        // 认不出格式的（不是 npm 生成的、不是 .cmd、文件不在）：不拦，照旧算装了。
        let other = dir.path().join("other-launcher.cmd");
        std::fs::write(&other, "@ECHO off\r\nnode something.js %*\r\n").expect("写下别的快捷方式");
        assert!(super::bridge_shim_is_intact(&other));
        assert!(super::bridge_shim_is_intact(
            &dir.path().join("claude-agent-acp")
        ));
        assert!(super::bridge_shim_is_intact(
            &dir.path().join("missing.cmd")
        ));
    }

    /// v0.10.0 终审 Z-NEW-1：读 Claude Code 的会话要去它自己命名的文件夹——路径里非字母数字的字符它全换成
    /// 横线，hub 的编码留着点、括号这些。从 hub 的编码推；拿不准的按文件夹在不在定。
    #[test]
    fn the_claude_project_folder_follows_claude_codes_own_naming() {
        use super::{claude_project_dir, claude_project_dir_name};
        assert_eq!(
            claude_project_dir_name("C--Users-u-.config-demo"),
            "C--Users-u--config-demo"
        );
        assert_eq!(
            claude_project_dir_name("D--My Codes-app(1)"),
            "D--My-Codes-app-1-"
        );
        // 路径里没有这类字符：两个名字一样。
        assert_eq!(
            claude_project_dir_name("D--MyCodes-jishu-hub"),
            "D--MyCodes-jishu-hub"
        );

        let dir = tempfile::tempdir().expect("临时目录");
        std::fs::create_dir(dir.path().join("C--Users-u--config-demo"))
            .expect("建 Claude 的文件夹");
        // Claude 的文件夹在（hub 编码的那个不在）：用它。
        assert_eq!(
            claude_project_dir(dir.path(), "C--Users-u-.config-demo"),
            dir.path().join("C--Users-u--config-demo")
        );
        // 两个都不在：返回推出来的那个，调用方照旧报「找不到」。
        assert_eq!(
            claude_project_dir(dir.path(), "D--none-x.y"),
            dir.path().join("D--none-x-y")
        );
        // 按 hub 编码命名的文件夹在、推出来的不在（规则和已知的不同）：用那个在的。
        std::fs::create_dir(dir.path().join("E--other-a.b")).expect("建另一个文件夹");
        assert_eq!(
            claude_project_dir(dir.path(), "E--other-a.b"),
            dir.path().join("E--other-a.b")
        );
    }

    /// 终审 Z-P1-9 的接线：探针说「装了」之前得先看快捷方式跑不跑得起来——只认命令在不在，就是这次出的事。
    #[test]
    fn the_bridge_probe_checks_the_launcher_before_saying_installed() {
        let source = include_str!("claude_code.rs").replace("\r\n", "\n");
        let probe = source
            .split("fn probe_claude_acp_bridge()")
            .nth(1)
            .and_then(|rest| rest.split("\n}\n").next())
            .expect("找到桥接程序的探针");
        assert!(
            probe.contains("if bridge_shim_is_intact(&path)"),
            "探针要先核对快捷方式：{probe}"
        );
    }
}
