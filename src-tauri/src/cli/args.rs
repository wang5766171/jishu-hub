use clap::{Parser, Subcommand};

/// Jishu — jishu-self agent CLI.
#[derive(Parser, Debug)]
#[command(
    name = "jishu-cli",
    version = env!("CARGO_PKG_VERSION"),
    about = "Jishu agent"
)]
pub struct Cli {
    /// Output results as JSON-lines.
    #[arg(long, global = true)]
    pub json: bool,

    /// Set log level (trace, debug, info, warn, error).
    #[arg(long, global = true, value_name = "LEVEL")]
    pub log: Option<String>,

    #[command(subcommand)]
    pub command: Commands,
}

#[derive(Subcommand, Debug)]
pub enum Commands {
    /// Manage agents.
    Agents {
        #[command(subcommand)]
        action: AgentAction,
    },

    /// Chat with an agent.
    Chat {
        #[command(subcommand)]
        action: ChatAction,
    },

    /// Run diagnostics.
    Doctor {
        /// Attempt to fix issues automatically.
        #[arg(long)]
        fix: bool,

        /// Output format (text, json).
        #[arg(long, default_value = "text")]
        format: String,

        /// Only run a specific check.
        #[arg(long)]
        only: Option<String>,
    },

    /// Execute a single prompt (non-interactive).
    Run {
        /// The prompt to send.
        prompt: String,

        /// Agent to use.
        #[arg(long)]
        agent: Option<String>,

        /// Project path.
        #[arg(long, default_value = ".")]
        project: String,
    },

    /// Manage model configurations (read-only — full CRUD via GUI).
    Model {
        #[command(subcommand)]
        action: ModelAction,
    },

    /// ACP (Agent Communication Protocol) bridge.
    Acp {
        #[command(subcommand)]
        action: AcpAction,
    },

    /// Manage plugins (add/list/remove/enable/disable).
    Plugins {
        #[command(subcommand)]
        action: PluginAction,
    },

    /// Extension registry: list entries and record GUI-adaptation verdicts.
    Extensions {
        #[command(subcommand)]
        action: ExtensionAction,
    },

    /// Project memory shared across agents (key-value store).
    Memory {
        #[command(subcommand)]
        action: MemoryAction,
    },

    /// Manage layered long-term memory (global and project layers).
    Memo {
        #[command(subcommand)]
        action: MemoAction,
    },

    /// Hub MCP aggregation server and agent config injection
    /// (serve/inject/remove/status).
    Mcp {
        #[command(subcommand)]
        action: McpAction,
    },

    /// Skill distribution to agent skill dirs (deploy/remove/status).
    Skill {
        #[command(subcommand)]
        action: SkillAction,
    },

    /// Plugin and skill search for recommendations (search).
    Equip {
        #[command(subcommand)]
        action: EquipAction,
    },

    /// Project tags used by plugin recommendations (tags).
    Project {
        #[command(subcommand)]
        action: ProjectAction,
    },
}

// ── Agent ────────────────────────────────────────────────────────────────────

#[derive(Subcommand, Debug)]
pub enum AgentAction {
    /// List registered agents.
    List,

    /// Show agent health status.
    Health {
        /// Agent identifier.
        agent: Option<String>,
    },

    /// Probe an agent and refresh cached health.
    Probe {
        /// Agent identifier.
        agent: String,
    },
}

// ── Chat ─────────────────────────────────────────────────────────────────────

#[derive(Subcommand, Debug)]
pub enum ChatAction {
    /// Start an interactive chat session.
    Start {
        /// Agent identifier.
        #[arg(long, default_value = "jishu-self")]
        agent: String,

        /// Project path.
        #[arg(long, default_value = ".")]
        project: String,
    },

    /// Send a message to an agent.
    Send {
        /// Agent identifier.
        #[arg(long, default_value = "jishu-self")]
        agent: String,

        /// Project path.
        #[arg(long, default_value = ".")]
        project: String,

        /// Message text.
        #[arg(long)]
        message: Option<String>,

        /// Read message from file.
        #[arg(long)]
        message_file: Option<String>,

        /// Read message from stdin.
        #[arg(long)]
        message_stdin: bool,

        /// Session ID to resume.
        #[arg(long)]
        session: Option<String>,

        /// Stream output as JSON-lines.
        #[arg(long)]
        stream_json: bool,

        /// Don't wait for completion (print PID and exit).
        #[arg(long)]
        no_wait: bool,
    },

    /// Resume an interactive session.
    Resume {
        /// Session ID.
        id: String,
    },

    /// Abort a running session.
    Abort {
        /// Session ID.
        id: String,
    },

    /// Tail session output.
    Tail {
        /// Session ID.
        id: String,
    },
}

// ── Model ────────────────────────────────────────────────────────────────────

#[derive(Subcommand, Debug)]
pub enum ModelAction {
    /// List configured models.
    List,

    /// Test a model connection.
    Test {
        /// Target model as `<provider>/<model>` (see `list`).
        target: String,
    },
}

// ── ACP ──────────────────────────────────────────────────────────────────────

#[derive(Subcommand, Debug)]
pub enum AcpAction {
    /// Start an ACP session.
    Start {
        /// Working directory for the session.
        #[arg(long)]
        cwd: Option<String>,

        /// Model to use.
        #[arg(long)]
        model: Option<String>,

        /// Path to log file.
        #[arg(long)]
        log_file: Option<String>,
    },

    /// Stop an ACP session.
    Stop {
        /// Session ID.
        session_id: String,
    },

    /// List active ACP sessions.
    List,
}

// ── Plugins & extensions（v0.8.1 需求4 / v0.9.8 需求4 D4-8/D4-7）──────────────
// 帮助文案（`///` 文档注释）是给用户看的：只写功能是什么，统一英文；出处与
// 内部编号留在普通 `//` 注释里。

#[derive(Subcommand, Debug)]
pub enum ExtensionAction {
    /// List the extension registry (builtin flag, state, adapters, verdicts).
    List,

    /// Record the GUI-adaptation verdict for an extension ("noneeded" = a
    /// low-level tool that needs no UI; "pending" = reset to undecided).
    Verdict {
        /// Version-independent package key (e.g. npm:pi-smart-fetch).
        pkg_key: String,
        /// "pending" or "noneeded".
        verdict: String,
        /// One-line reason (optional).
        #[arg(long = "note")]
        note: Option<String>,
    },
}

#[derive(Subcommand, Debug)]
pub enum PluginAction {
    // agent 创建插件前可经此查全部开放能力，与 jishu-plugin-authoring 技能的
    // API.md 单源同文（二十三轮，用户裁决的说明机制）。
    /// Print the plugin API reference (open capabilities for component code).
    Api,

    /// Install a plugin from a local TOML manifest file (validated on install).
    Add {
        /// Path to the plugin manifest TOML.
        path: String,
    },

    /// Install a hybrid plugin from a local directory (plugin.toml +
    /// component.js; installed disabled, GUI confirmation card enables it).
    #[command(name = "add-hybrid")]
    AddHybrid {
        /// Path to the plugin directory (holding plugin.toml + component.js).
        path: String,
    },

    /// Print the full manifest (TOML) of an installed plugin.
    Get {
        /// Plugin identifier.
        id: String,
    },

    /// Overwrite-update an installed plugin from a TOML file (id must match).
    Update {
        /// Plugin identifier (must equal the manifest's info.id).
        id: String,

        /// Path to the new plugin manifest TOML.
        path: String,
    },

    /// Edit an installed plugin in place: targeted field assignment
    /// (--field section.key=value) or open the manifest location in the
    /// file manager (--open; apply changes afterwards via update).
    Edit {
        /// Plugin identifier.
        id: String,

        /// Targeted assignment, repeatable: `--field section.key=value`
        /// (dotted path, last segment is the key; value parsed as TOML,
        /// falling back to string). Array items not addressable.
        #[arg(long = "field")]
        field: Vec<String>,

        /// Reveal the manifest in the system file manager (no write).
        #[arg(long = "open", default_value_t = false)]
        open: bool,
    },

    /// List all plugins (builtin + manifest agents + tool plugins).
    List,

    /// Remove a non-core plugin by id.
    Remove {
        /// Plugin identifier.
        id: String,
    },

    /// Enable a plugin.
    Enable {
        /// Plugin identifier.
        id: String,
    },

    /// Disable a plugin.
    Disable {
        /// Plugin identifier.
        id: String,
    },

    /// Validate a plugin directory (or a single manifest TOML) without
    /// installing: basic structural checks locally + full validation via the
    /// running hub's TS validators (same implementation as the GUI wizard;
    /// falls back to basic-only with a warning when the hub is not running).
    Validate {
        /// Path to the plugin directory (holding plugin.toml [+ component.js])
        /// or a single plugin.toml file.
        path: String,
    },

    /// Import a pi extension (.ts) into the agent extensions dir (disabled
    /// by default; enable via the hub GUI card or pi_extension_enable).
    #[command(name = "import-extension")]
    ImportExtension {
        /// Path to the extension .ts file.
        path: String,
    },
}

// ── Memory（v0.8.1 需求8 P1：项目记忆 KV）────────────────────────────────────

#[derive(Subcommand, Debug)]
pub enum MemoryAction {
    /// Set a key-value pair for a project.
    Set {
        /// Project path (absolute, or "." for cwd).
        #[arg(long, default_value = ".")]
        project: String,

        /// Key.
        #[arg(long)]
        key: String,

        /// Value.
        #[arg(long)]
        value: String,
    },

    /// Get a value by key (prints the value, or null).
    Get {
        /// Project path.
        #[arg(long, default_value = ".")]
        project: String,

        /// Key.
        #[arg(long)]
        key: String,
    },

    /// List all entries for a project.
    List {
        /// Project path.
        #[arg(long, default_value = ".")]
        project: String,
    },

    /// Delete a key.
    Delete {
        /// Project path.
        #[arg(long, default_value = ".")]
        project: String,

        /// Key.
        #[arg(long)]
        key: String,
    },
}

// ── Memo（v0.10.0 需求1：分层记忆，自动化写入面）──────────────────────────────
// 帮助文案（`///` 文档注释）只写英文（help_text_carries_no_internal_notes 守卫）；
// 出处与内部编号留在普通 `//` 注释里。

#[derive(Subcommand, Debug)]
pub enum MemoAction {
    /// Add a topic memory file and append its overview row.
    Add {
        /// Use the global layer.
        #[arg(long)]
        global: bool,

        /// Project root path (default: JISHU_PROJECT_PATH, then auto-detected
        /// from the current directory).
        #[arg(long)]
        project: Option<String>,

        /// Topic file name (the ".md" suffix is optional).
        #[arg(long)]
        file: String,

        /// One-line summary.
        #[arg(long)]
        summary: String,

        /// Tag (repeatable).
        #[arg(long = "tag")]
        tag: Vec<String>,

        /// Memory content as plain text.
        #[arg(long)]
        content: Option<String>,

        /// Read the content from a file.
        #[arg(long)]
        from_file: Option<String>,

        /// Overwrite an existing file with the same name.
        #[arg(long)]
        force: bool,
    },

    /// Append a timestamped section to an existing topic file.
    Append {
        /// Use the global layer.
        #[arg(long)]
        global: bool,

        /// Project root path.
        #[arg(long)]
        project: Option<String>,

        /// Topic file name.
        #[arg(long)]
        file: String,

        /// Text to append.
        #[arg(long)]
        content: Option<String>,

        /// Read the text from a file.
        #[arg(long)]
        from_file: Option<String>,
    },

    /// List memory entries as an overview table.
    List {
        /// Use the global layer.
        #[arg(long)]
        global: bool,

        /// Project root path.
        #[arg(long)]
        project: Option<String>,
    },

    /// Print the full content of one topic file.
    Show {
        /// Use the global layer.
        #[arg(long)]
        global: bool,

        /// Project root path.
        #[arg(long)]
        project: Option<String>,

        /// Topic file name.
        #[arg(long)]
        file: String,
    },

    /// Search file names, summaries, tags and content.
    Search {
        /// Use the global layer.
        #[arg(long)]
        global: bool,

        /// Project root path.
        #[arg(long)]
        project: Option<String>,

        /// Keyword (case-insensitive substring).
        #[arg(long)]
        keyword: String,
    },

    /// Delete a topic file and its overview row.
    Delete {
        /// Use the global layer.
        #[arg(long)]
        global: bool,

        /// Project root path.
        #[arg(long)]
        project: Option<String>,

        /// Topic file name.
        #[arg(long)]
        file: String,
    },

    /// Rename a topic file and its overview row.
    Rename {
        /// Use the global layer.
        #[arg(long)]
        global: bool,

        /// Project root path.
        #[arg(long)]
        project: Option<String>,

        /// Current topic file name.
        #[arg(long)]
        file: String,

        /// New topic file name.
        #[arg(long)]
        to: String,
    },

    /// Reconcile files and overview rows (adds missing rows, reports stale
    /// ones; exits non-zero when stale rows remain).
    Check {
        /// Use the global layer.
        #[arg(long)]
        global: bool,

        /// Project root path.
        #[arg(long)]
        project: Option<String>,
    },
}

// ── Mcp（v0.9.0 需求1 P2）────────────────────────────────────────────────────

#[derive(Subcommand, Debug)]
pub enum McpAction {
    /// Run the hub MCP aggregation server over stdio (spawned by agents).
    Serve,

    /// Ensure the `jishu-hub` entry exists in all four agents' MCP configs
    /// (only when MCP-declaring plugins are enabled; same logic as app sync).
    Inject,

    /// Remove the `jishu-hub` entry from all four agents' MCP configs.
    Remove,

    /// Show current sync status (plugin declarations + four-agent entries).
    Status,
}

// ── Skill（v0.9.0 需求20）────────────────────────────────────────────────────

#[derive(Subcommand, Debug)]
pub enum SkillAction {
    /// Force-deploy enabled [skill] plugins to agent skill dirs
    /// (explicit command bypasses the resolver gate).
    Deploy,

    /// Remove all hub-deployed skill dirs from agent skill roots.
    Remove,

    /// Show skill resolver state, targets, and deployed list.
    Status,
}

// ── Equip（插件与技能检索）/ Project（项目标签）──────────────────────────────
// 帮助文案（`///` 文档注释）是给智能体和人看的：只写功能是什么、什么时候用，
// 统一英文（help_text_carries_no_internal_notes 守卫）；出处与内部编号留在普通
// `//` 注释里。`--json` 是全局参数，两个子命令都认。

#[derive(Subcommand, Debug)]
pub enum EquipAction {
    /// Search official plugins, the skill market and the extension catalog in one go.
    /// Use it when a task needs a capability that is not installed yet and the
    /// candidate list you were given does not cover it. Refs in the results
    /// (curated:<id>, skillhub:<slug>, pi:<source>) go straight into a
    /// recommendation block. Results are cached for 10 minutes.
    ///
    /// Results are ranked by relevance: a keyword in the name of an item comes
    /// before one mentioned only in its description, and items matching several
    /// of the keywords come first. At most the 3 best matches per keyword are
    /// kept from each source.
    #[command(arg_required_else_help = true)]
    Search {
        /// Keywords to search for (1-5 keywords, at least 2 characters each,
        /// separated by spaces). A few words that are also ordinary English are
        /// asked to the skill market in their specific form (go as golang, next
        /// as nextjs, make as makefile, express as express.js); echo, fiber and
        /// rocket are refused because the market mixes them up.
        #[arg(value_name = "KEYWORD", required = true, num_args = 1..=5)]
        keywords: Vec<String>,

        /// Where to search: all, skillhub or piindex (official plugins are
        /// always searched).
        #[arg(long, default_value = "all")]
        source: String,

        /// Maximum number of results (1-20).
        #[arg(long, default_value_t = crate::agent::equip_search::DEFAULT_LIMIT, value_name = "N")]
        limit: u8,
    },
}

#[derive(Subcommand, Debug)]
pub enum ProjectAction {
    /// Show the tags of a project and where each tag came from (file / agent /
    /// manual). Tags are what plugin recommendations for a new conversation are
    /// matched against.
    Tags {
        #[command(subcommand)]
        action: Option<ProjectTagsAction>,

        /// Project path (absolute, or "." for the current directory).
        #[arg(long)]
        project: Option<String>,
    },
}

#[derive(Subcommand, Debug)]
pub enum ProjectTagsAction {
    /// Add tags to a project. Use it while working, once you have confirmed what
    /// the project is for or which domain it belongs to and its tags do not say
    /// so yet. Tags can only be added, never removed. Specific tags help
    /// ("rust", "video editing"); vague ones do not ("project", "stuff").
    Add {
        /// Tags to add, separated by spaces (no commas).
        #[arg(value_name = "TAG", required = true)]
        tags: Vec<String>,

        /// Project path (defaults to the current directory). Quote a path that
        /// contains spaces: --project "D:\my project".
        #[arg(long)]
        project: Option<String>,
    },
}

#[cfg(test)]
mod tests {
    use super::*;
    use clap::CommandFactory;

    /// 形如 `v0.8.1` 的版本标记。
    fn has_version_tag(text: &str) -> bool {
        let chars: Vec<char> = text.chars().collect();
        chars.windows(2).enumerate().any(|(i, w)| {
            w[0] == 'v' && w[1].is_ascii_digit() && {
                let mut dots = 0;
                for c in chars[i + 1..].iter().take(12) {
                    if *c == '.' {
                        dots += 1;
                    } else if !c.is_ascii_digit() {
                        break;
                    }
                }
                dots >= 2
            }
        })
    }

    fn is_internal_note(text: &str) -> bool {
        text.contains("需求")
            || has_version_tag(text)
            || text.chars().any(|c| ('\u{4e00}'..='\u{9fff}').contains(&c))
    }

    /// 帮助文案是给用户看的：不得夹带内部开发备注（需求编号、版本号），
    /// 也不得中英夹杂——命令行帮助统一用英文。遍历全部子命令与参数的
    /// about / help，防止再把 `///` 注释里的内部说明带进 `--help`。
    #[test]
    fn help_text_carries_no_internal_notes() {
        fn collect(cmd: &clap::Command, path: &mut Vec<String>, bad: &mut Vec<String>) {
            let where_ = if path.is_empty() {
                "(root)".to_string()
            } else {
                path.join(" ")
            };
            for text in [cmd.get_about(), cmd.get_long_about()]
                .into_iter()
                .flatten()
                .map(|t| t.to_string())
            {
                if is_internal_note(&text) {
                    bad.push(format!("{where_} — about: {text}"));
                }
            }
            for arg in cmd.get_arguments() {
                for (kind, text) in [("help", arg.get_help()), ("long_help", arg.get_long_help())] {
                    if let Some(t) = text {
                        let t = t.to_string();
                        if is_internal_note(&t) {
                            bad.push(format!("{where_} --{} {kind}: {t}", arg.get_id()));
                        }
                    }
                }
            }
            for sub in cmd.get_subcommands() {
                path.push(sub.get_name().to_string());
                collect(sub, path, bad);
                path.pop();
            }
        }

        let mut bad = Vec::new();
        collect(&Cli::command(), &mut Vec::new(), &mut bad);
        assert!(
            bad.is_empty(),
            "帮助文案里有内部备注或中文：\n{}",
            bad.join("\n")
        );
    }

    /// 两个新子命令的写法（B01-CU-12）：标签是位置参数可以多个、中文标签、
    /// `--project` 带空格的路径不被拆开、不带 `--project` 取当前目录、全局 `--json`。
    #[test]
    fn equip_and_project_commands_parse() {
        let cli = Cli::try_parse_from([
            "jishu-cli",
            "project",
            "tags",
            "add",
            "rust",
            "记账工具",
            "--project",
            r"C:\work\my project",
            "--json",
        ])
        .unwrap();
        assert!(cli.json, "--json 是全局参数，子命令后面也认");
        match cli.command {
            Commands::Project {
                action:
                    ProjectAction::Tags {
                        action: Some(ProjectTagsAction::Add { tags, project }),
                        ..
                    },
            } => {
                assert_eq!(tags, ["rust", "记账工具"]);
                assert_eq!(
                    project.as_deref(),
                    Some(r"C:\work\my project"),
                    "带空格的路径不被拆开"
                );
            }
            other => panic!("{other:?}"),
        }
        // 只看标签：不带 add；--project 缺省为当前目录。
        match Cli::try_parse_from(["jishu-cli", "project", "tags", "--json"])
            .unwrap()
            .command
        {
            Commands::Project {
                action:
                    ProjectAction::Tags {
                        action: None,
                        project,
                    },
            } => {
                assert!(project.is_none());
            }
            other => panic!("{other:?}"),
        }
        // 检索：1–5 个关键词、--source、--limit。
        match Cli::try_parse_from([
            "jishu-cli",
            "equip",
            "search",
            "rust",
            "tauri",
            "--source",
            "skillhub",
            "--limit",
            "12",
        ])
        .unwrap()
        .command
        {
            Commands::Equip {
                action:
                    EquipAction::Search {
                        keywords,
                        source,
                        limit,
                    },
            } => {
                assert_eq!(keywords, ["rust", "tauri"]);
                assert_eq!(source, "skillhub");
                assert_eq!(limit, 12);
            }
            other => panic!("{other:?}"),
        }
        // 不带关键词、超过 5 个关键词：命令行层面就拒。
        assert!(Cli::try_parse_from(["jishu-cli", "equip", "search"]).is_err());
        assert!(Cli::try_parse_from([
            "jishu-cli",
            "equip",
            "search",
            "a1",
            "a2",
            "a3",
            "a4",
            "a5",
            "a6"
        ])
        .is_err());
    }
}
