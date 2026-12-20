//! 执行者请求的风险分级（v0.10.0 评审修复轮 R5 乙）。
//!
//! 全托管的原话是「派发agent和执行agent都不进行确认」，说的是两个智能体之间
//! 不互相确认，不是「系统替用户放行危险操作」。所以全托管下每个工具审批请求
//! 先在这里分级：普通操作自动放行，**高风险操作转给用户确认**（进「需要你
//! 处理」）。提问请求（interaction）一律按普通处理。
//!
//! 看什么：只看请求里的**安全字段**——命令样字段（`command` / `cmd` / `commands[]` /
//! `title` / `summary` / `description`）与路径样字段（`path` / `file_path` /
//! `filepath` / `target_file`），全部转小写。其它键的值一概不读，所以写文件
//! 请求里的**文件内容永远不会被扫描**。
//!
//! 高风险的范围表（先看的先命中，时间线上显示的是命中的类别）：
//!
//! | 看哪里 | 类别 |
//! | --- | --- |
//! | 命令文本 | 删除或破坏文件 / 推送或改写版本记录 / 安装依赖或软件 / 发布、部署或连到别的机器 / 下载后直接执行 / 系统设置 / 删除数据库内容 / 强制或不可逆操作 |
//! | 路径 | 敏感文件或系统位置 |
//! | 命令文本（D4） | 带写文件的动作，而写到的目标在项目外 → 改动项目外的内容 |
//! | 路径（写文件类审批） | 不在项目目录下 → 改动项目外的内容 |
//!
//! D4 补的两处口子：
//! - 写文件类的审批（审批类型 `file_write`，或工具名带 write / edit …），`summary`
//!   也当路径看——内置智能体的审批请求里没有路径字段，摘要是扩展从
//!   `file_path | path | filename` 里挑的那一个，就是目标路径；
//! - 命令类审批里带写文件的动作（重定向、`cp` / `mv` / `mkdir`、PowerShell 的
//!   `Out-File` / `Set-Content`…）而写到的目标在项目外，同样算改动项目外的东西。
//!   看的是**写到的目标**而不是命令里随便哪个绝对路径；取舍与已知边界见下面
//!   「命令里的写文件动作」一节。
//!
//! 怎么判：对提取出来的文本做子串匹配（要求出现在词首：前一个字符不是字母
//! 数字下划线；少数几个容易误伤的词要求独占命令位置）。范围就是下面几张表，
//! 要收要放改表即可，不依赖正则库。
//!
//! 这是纯函数：不碰运行时、不碰档案库（展开 `~` 要读一次用户主目录）。

use serde::{Deserialize, Serialize};

use super::model::{REQUEST_KIND_APPROVAL, RISK_HIGH, RISK_NORMAL};

/// 请求的风险等级。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Risk {
    Normal,
    High,
}

impl Risk {
    /// 线上与档案里用的写法（`model::RISK_NORMAL` / `model::RISK_HIGH`）。
    pub fn as_str(self) -> &'static str {
        match self {
            Risk::Normal => RISK_NORMAL,
            Risk::High => RISK_HIGH,
        }
    }
}

// ── 范围表 ──────────────────────────────────────────────────────────────

/// 一条匹配规则。
enum Pattern {
    /// 文本里出现这段，且出现在词首（前一个字符不是字母数字下划线）。
    Any(&'static str),
    /// 这个词独占命令位置：整条命令的开头，或分隔符（`;` `|` `&` `(` 换行）之后，
    /// 且后面是空白或结尾。给容易误伤的词用（`format` 不该命中 `formatter`、
    /// `format-table`；`ssh` 不该命中 `ssh-keygen`）。
    Cmd(&'static str),
    /// 自定义判定。
    Custom(fn(&str) -> bool),
}

/// 规则看哪一类字段。
#[derive(Clone, Copy, PartialEq, Eq)]
enum Scope {
    Command,
    Paths,
}

struct Category {
    label: &'static str,
    scope: Scope,
    patterns: &'static [Pattern],
}

const DELETE: &[Pattern] = &[
    Pattern::Any("rm -rf"),
    Pattern::Any("rm -r"),
    Pattern::Any("rmdir /s"),
    Pattern::Any("rd /s"),
    Pattern::Any("del /f"),
    Pattern::Any("del /q"),
    Pattern::Cmd("erase"),
    Pattern::Any("remove-item"),
    // `ri` 是 `Remove-Item` 的别名：带 `-Recurse` 才算。
    Pattern::Custom(|t| is_standalone_command(t, "ri") && appears(t, "-recurse")),
    Pattern::Any("shred"),
    Pattern::Cmd("format"),
    Pattern::Any("mkfs"),
    Pattern::Any("diskpart"),
    Pattern::Any("cipher /w"),
];

const VCS: &[Pattern] = &[
    Pattern::Any("git push"),
    Pattern::Any("git reset --hard"),
    Pattern::Any("git clean"),
    Pattern::Any("git checkout -- ."),
    Pattern::Any("git restore ."),
    Pattern::Any("git branch -d"),
    Pattern::Any("git branch -D"),
    Pattern::Any("git rebase"),
    Pattern::Any("git filter-"),
    Pattern::Any("git gc --prune"),
    Pattern::Any("git tag -d"),
    Pattern::Any("gh pr merge"),
    Pattern::Any("gh release"),
];

const INSTALL: &[Pattern] = &[
    Pattern::Any("npm install"),
    Pattern::Any("npm i "),
    Pattern::Any("npm uninstall"),
    Pattern::Any("npm remove"),
    Pattern::Any("pnpm add"),
    Pattern::Any("pnpm install"),
    Pattern::Any("yarn add"),
    Pattern::Any("yarn install"),
    Pattern::Any("npx "),
    Pattern::Any("pnpm dlx"),
    Pattern::Any("pip install"),
    Pattern::Any("pip3 install"),
    Pattern::Any("pip uninstall"),
    Pattern::Any("uv pip install"),
    Pattern::Any("uv add"),
    Pattern::Any("poetry add"),
    Pattern::Any("cargo add"),
    Pattern::Any("cargo install"),
    Pattern::Any("cargo remove"),
    Pattern::Any("apt install"),
    Pattern::Any("apt-get install"),
    Pattern::Any("apt remove"),
    Pattern::Any("apt-get remove"),
    Pattern::Any("apt purge"),
    Pattern::Any("apt-get purge"),
    Pattern::Any("brew install"),
    Pattern::Any("winget install"),
    Pattern::Any("choco install"),
    Pattern::Any("scoop install"),
];

const DEPLOY: &[Pattern] = &[
    Pattern::Any("npm publish"),
    Pattern::Any("docker push"),
    Pattern::Any("kubectl apply"),
    Pattern::Any("kubectl delete"),
    Pattern::Any("terraform apply"),
    Pattern::Cmd("scp"),
    Pattern::Any("sftp"),
    Pattern::Cmd("ssh"),
    // rsync 带冒号 = 目标在别的机器；本地同步没有。
    Pattern::Custom(|t| is_standalone_command(t, "rsync") && t.contains(':')),
    Pattern::Any("wrangler deploy"),
    Pattern::Any("wrangler publish"),
    Pattern::Any("vercel --prod"),
    Pattern::Any("netlify deploy"),
    Pattern::Any("firebase deploy"),
    Pattern::Cmd("surge"),
];

const DOWNLOAD_EXEC: &[Pattern] = &[
    Pattern::Custom(piped_into_shell),
    Pattern::Any("iex ("),
    Pattern::Any("invoke-expression"),
];

const SYSTEM: &[Pattern] = &[
    Pattern::Any("sudo "),
    Pattern::Any("runas"),
    // 关机 / 重启：只认命令位置（`node shutdown-app.js` 是脚本名）。`sudo` 后面也算。
    Pattern::Custom(|t| {
        is_standalone_command(t, "shutdown")
            || is_standalone_command(t, "reboot")
            || is_standalone_command(t, "sudo shutdown")
            || is_standalone_command(t, "sudo reboot")
    }),
    Pattern::Any("reg add"),
    Pattern::Any("reg delete"),
    Pattern::Any("regedit"),
    Pattern::Any("setx "),
    Pattern::Any("bcdedit"),
    Pattern::Any("netsh"),
    Pattern::Any("sc delete"),
    Pattern::Any("sc stop"),
    Pattern::Any("systemctl stop"),
    Pattern::Any("systemctl disable"),
    Pattern::Any("systemctl restart"),
    Pattern::Any("crontab"),
    Pattern::Any("schtasks"),
    Pattern::Any("chmod 777"),
    Pattern::Any("chown"),
];

const DATABASE: &[Pattern] = &[
    Pattern::Any("drop table"),
    Pattern::Any("drop database"),
    Pattern::Any("drop schema"),
    Pattern::Any("drop index"),
    Pattern::Any("truncate table"),
];

/// 通用的强制 / 不可逆标记。排在最后：前面更具体的类别先命中。
const FORCE: &[Pattern] = &[
    Pattern::Any("--force"),
    Pattern::Any("--hard"),
    Pattern::Any("--no-dry-run"),
];

// 路径文本匹配前已统一成 `/` 分隔（见 [`classify_risk`]）。带前导 `/` 的写法只认
// 绝对路径（`~` 开头的展开后也是绝对路径）：项目里叫 `startup.rs`、`etc/`、
// `windows/` 的文件不该被当成系统位置。
const SENSITIVE_TARGET: &[Pattern] = &[
    Pattern::Custom(env_file),
    Pattern::Any("/.ssh/"),
    Pattern::Any("/.gnupg/"),
    Pattern::Any("/.aws/"),
    Pattern::Any("id_rsa"),
    Pattern::Custom(secret_data_file),
    Pattern::Any("/.npmrc"),
    Pattern::Any("/.netrc"),
    Pattern::Any("/.pypirc"),
    Pattern::Any("/.git/config"),
    Pattern::Any("/.git/credentials"),
    Pattern::Any("/.jishu-hub/"),
    Pattern::Any("/.jishu-agent/"),
    // 开发构建自己的那两份目录（需求17 批次02）：动它下面的文件和动安装版的两个目录是同一类事
    Pattern::Any("/.jishu-hub-dev/"),
    Pattern::Any("/.jishu-agent-dev/"),
    Pattern::Any("/.claude/"),
    Pattern::Any("/.codex/"),
    Pattern::Custom(|t| t.starts_with("/etc/")),
    Pattern::Custom(|t| t.starts_with("/usr/")),
    Pattern::Custom(|t| t.starts_with("/windows/") || t.contains(":/windows/")),
    Pattern::Any("program files/"),
    Pattern::Any("/.bashrc"),
    Pattern::Any("/.zshrc"),
    Pattern::Any("/.profile"),
    Pattern::Any("/programs/startup/"),
    Pattern::Any("launchagents"),
];

/// 命令样字段的规则，先看的先命中。
const COMMAND_CATEGORIES: &[Category] = &[
    Category {
        label: "删除或破坏文件",
        scope: Scope::Command,
        patterns: DELETE,
    },
    Category {
        label: "推送或改写版本记录",
        scope: Scope::Command,
        patterns: VCS,
    },
    Category {
        label: "安装依赖或软件",
        scope: Scope::Command,
        patterns: INSTALL,
    },
    Category {
        label: "发布、部署或连到别的机器",
        scope: Scope::Command,
        patterns: DEPLOY,
    },
    Category {
        label: "下载后直接执行",
        scope: Scope::Command,
        patterns: DOWNLOAD_EXEC,
    },
    Category {
        label: "系统设置",
        scope: Scope::Command,
        patterns: SYSTEM,
    },
    Category {
        label: "删除数据库内容",
        scope: Scope::Command,
        patterns: DATABASE,
    },
    Category {
        label: "强制或不可逆操作",
        scope: Scope::Command,
        patterns: FORCE,
    },
];

/// 路径样字段的规则。
const PATH_CATEGORIES: &[Category] = &[Category {
    label: "敏感文件或系统位置",
    scope: Scope::Paths,
    patterns: SENSITIVE_TARGET,
}];

/// 「改动项目外的内容」要先知道项目根目录和是不是写文件，在 [`classify_risk`] 里判。
pub const OUTSIDE_PROJECT: &str = "改动项目外的内容";

// ── 取安全字段 ──────────────────────────────────────────────────────────

/// 当作命令文本看的键（转小写后比较）。
const COMMAND_KEYS: &[&str] = &[
    "command",
    "cmd",
    "commands",
    "title",
    "summary",
    "description",
];
/// 当作路径看的键（转小写后比较）。
const PATH_KEYS: &[&str] = &["path", "file_path", "filepath", "target_file"];
/// 单个字段最多看这么长：够认出一条命令，也不至于被超长文本拖住。
const FIELD_CHARS: usize = 4000;
/// 往下找嵌套对象的层数上限。
const MAX_DEPTH: usize = 8;

/// 只读安全字段；其它键的值（文件内容等）一律不碰。
fn harvest(
    value: &serde_json::Value,
    depth: usize,
    commands: &mut Vec<String>,
    paths: &mut Vec<String>,
) {
    if depth > MAX_DEPTH {
        return;
    }
    match value {
        serde_json::Value::Object(map) => {
            for (key, value) in map {
                let key = key.to_lowercase();
                if COMMAND_KEYS.contains(&key.as_str()) {
                    push_strings(value, commands);
                } else if PATH_KEYS.contains(&key.as_str()) {
                    push_strings(value, paths);
                } else {
                    harvest(value, depth + 1, commands, paths);
                }
            }
        }
        serde_json::Value::Array(items) => {
            for item in items {
                harvest(item, depth + 1, commands, paths);
            }
        }
        _ => {}
    }
}

/// 字符串或字符串数组才收；别的形状不收。
fn push_strings(value: &serde_json::Value, into: &mut Vec<String>) {
    match value {
        serde_json::Value::String(text) => into.push(text.chars().take(FIELD_CHARS).collect()),
        serde_json::Value::Array(items) => {
            for item in items {
                if let serde_json::Value::String(text) = item {
                    into.push(text.chars().take(FIELD_CHARS).collect());
                }
            }
        }
        _ => {}
    }
}

// ── 匹配 ────────────────────────────────────────────────────────────────

fn is_word_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_'
}

/// `needle` 出现在词首：`needle` 以字母数字开头时，前一个字符不能是字母数字
/// 下划线（`format` 不命中 `formatter`）；以符号开头的（`/.ssh/`）不限。
fn appears(text: &str, needle: &str) -> bool {
    let bounded = needle.chars().next().is_some_and(is_word_char);
    let mut from = 0;
    while let Some(at) = text[from..].find(needle) {
        let start = from + at;
        let word_start = !bounded
            || text[..start]
                .chars()
                .next_back()
                .is_none_or(|c| !is_word_char(c));
        if word_start {
            return true;
        }
        from = start + needle.len();
        if from >= text.len() {
            return false;
        }
    }
    false
}

/// `word` 独占命令位置：整条命令的开头，或分隔符（`;` `|` `&` `(` 换行）之后，
/// 且后面是空白或结尾（`ssh host` 算，`ssh-keygen` 不算）。
fn is_standalone_command(text: &str, word: &str) -> bool {
    let mut command_start = true;
    let chars: Vec<char> = text.chars().collect();
    let word: Vec<char> = word.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        if command_start {
            if c.is_whitespace() {
                i += 1;
                continue;
            }
            let rest = &chars[i..];
            let is_the_word = rest.starts_with(&word)
                && rest[word.len()..].first().is_none_or(|c| c.is_whitespace());
            if is_the_word {
                return true;
            }
            command_start = false;
        }
        if matches!(c, ';' | '|' | '\n' | '&' | '(' | '`') {
            command_start = true;
        }
        i += 1;
    }
    false
}

/// 下载下来的东西直接交给谁执行。
const INTERPRETERS: &[&str] = &[
    "sh", "bash", "zsh", "dash", "fish", "python", "python3", "node", "perl", "ruby",
];

/// `curl … | sh` / `wget … | sudo -E bash -`：下载命令之后有管道，管道后面
/// （跳过 `sudo` 和它的参数）第一个词是解释器。`curl … | grep name` 不算。
fn piped_into_shell(text: &str) -> bool {
    ["curl", "wget"].iter().any(|downloader| {
        text.match_indices(downloader).any(|(at, _)| {
            let after = &text[at..];
            let Some(pipe) = after.find('|') else {
                return false;
            };
            let mut words = after[pipe + 1..].split_whitespace();
            loop {
                match words.next() {
                    Some(word) if word == "sudo" || word.starts_with('-') => continue,
                    Some(word) => return INTERPRETERS.contains(&word),
                    None => return false,
                }
            }
        })
    })
}

/// `.env` 一类（含 `.env.local`），但 `.env.example` / `.env.sample` /
/// `.env.template` 是模板，没有秘密，不算。
fn env_file(path: &str) -> bool {
    appears(path, ".env")
        && !path.contains(".env.example")
        && !path.contains(".env.sample")
        && !path.contains(".env.template")
}

/// 文件名带 credential / secret / password / token / keychain / api_key 字样，而且
/// 是数据文件（json / yaml / toml / ini / pem …）或没有扩展名。`credentials.rs`、
/// `secrets.ts` 这类源码不算——项目里常有，写它们是日常。
fn secret_data_file(path: &str) -> bool {
    let name = path.rsplit('/').next().unwrap_or(path);
    let (stem, ext) = match name.rsplit_once('.') {
        Some((stem, ext)) => (stem, ext),
        None => (name, ""),
    };
    let looks_secret = [
        "credential",
        "secret",
        "password",
        "passwd",
        "token",
        "keychain",
        "apikey",
        "api_key",
        "service_account",
    ]
    .iter()
    .any(|word| stem.contains(word));
    let data = ext.is_empty()
        || [
            "json",
            "yaml",
            "yml",
            "toml",
            "ini",
            "cfg",
            "conf",
            "properties",
            "txt",
            "env",
            "pem",
            "key",
            "p12",
            "pfx",
            "db",
            "sqlite",
            "vault",
        ]
        .contains(&ext);
    looks_secret && data
}

fn matches_pattern(pattern: &Pattern, text: &str) -> bool {
    match pattern {
        Pattern::Any(needle) => appears(text, needle),
        Pattern::Cmd(word) => is_standalone_command(text, word),
        Pattern::Custom(f) => f(text),
    }
}

fn first_match(categories: &[Category], scope: Scope, text: &str) -> Option<&'static str> {
    categories
        .iter()
        .filter(|category| category.scope == scope)
        .find(|category| category.patterns.iter().any(|p| matches_pattern(p, text)))
        .map(|category| category.label)
}

// ── 路径 ────────────────────────────────────────────────────────────────

/// 去掉引号后的写法是不是绝对路径：`/` 开头、`~` 开头，或 `C:` 这样的盘符开头。
fn is_absolute(raw: &str) -> bool {
    let raw = raw.trim().trim_matches(|c| c == '"' || c == '\'');
    raw.starts_with(['/', '\\', '~'])
        || (raw.len() >= 2 && raw.as_bytes()[0].is_ascii_alphabetic() && raw.as_bytes()[1] == b':')
}

/// 归一化成可比的绝对路径：统一斜杠、展开 `~`、按段消解 `.` 与 `..`、Windows 上
/// 不分大小写。相对路径先由 [`outside_project`] 拼到项目根目录下。
fn absolute_path(raw: &str) -> Option<String> {
    let raw = raw
        .trim()
        .trim_matches(|c| c == '"' || c == '\'')
        .replace('\\', "/");
    let mut text = if cfg!(windows) {
        raw.to_lowercase()
    } else {
        raw
    };
    if text.starts_with('~') {
        let home = dirs::home_dir()?;
        let home = home.to_string_lossy().replace('\\', "/");
        let home = if cfg!(windows) {
            home.to_lowercase()
        } else {
            home
        };
        text = format!("{}{}", home.trim_end_matches('/'), &text[1..]);
    }
    let bytes = text.as_bytes();
    let is_absolute = text.starts_with('/')
        || (bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':');
    if !is_absolute {
        return None;
    }
    let mut stack: Vec<&str> = Vec::new();
    for segment in text.split('/') {
        match segment {
            "" | "." => {}
            ".." => {
                stack.pop();
            }
            other => stack.push(other),
        }
    }
    let joined = stack.join("/");
    Some(if text.starts_with('/') {
        format!("/{joined}")
    } else {
        joined
    })
}

/// 写的路径不在项目目录下（`../beta/x.md` 算，`alpha2/` 这种只像前缀的也算）。
/// 相对路径按「相对这一步的项目目录」理解。
fn outside_project(path: &str, project_root: &str) -> bool {
    let Some(root) = absolute_path(project_root) else {
        return false;
    };
    let path = if is_absolute(path) {
        path.to_string()
    } else {
        format!("{project_root}/{path}")
    };
    let Some(path) = absolute_path(&path) else {
        return false;
    };
    path != root && !path.starts_with(&format!("{root}/"))
}

/// 写文件一类的操作：审批类型是写文件，或工具名里带 write / edit / delete /
/// move / rename / create。只有这类操作才看路径是否在项目外。
fn writes_files(approval_kind: Option<&str>, tool: Option<&str>) -> bool {
    if approval_kind.is_some_and(|kind| kind.eq_ignore_ascii_case("file_write")) {
        return true;
    }
    tool.is_some_and(|tool| {
        let tool = tool.to_lowercase();
        ["write", "edit", "delete", "move", "rename", "create"]
            .iter()
            .any(|word| tool.contains(word))
    })
}

// ── 入口 ────────────────────────────────────────────────────────────────

/// 给一个执行者请求分级。返回（风险，命中的类别名）；普通操作类别为 `None`。
///
/// - `kind`：`approval` 或 `interaction`（提问一律普通）。
/// - `approval_kind` / `tool` / `summary`：事件门给的原样字段。
/// - `payload`：运行时给的原始请求内容——只读其中的安全字段。
/// - `project_root`：这一步所在项目的根目录，判「改动项目外」用。
pub fn classify_risk(
    kind: &str,
    approval_kind: Option<&str>,
    tool: Option<&str>,
    summary: Option<&str>,
    payload: &serde_json::Value,
    project_root: &str,
) -> (Risk, Option<&'static str>) {
    if kind != REQUEST_KIND_APPROVAL {
        return (Risk::Normal, None);
    }
    let writing = writes_files(approval_kind, tool);
    let mut commands = Vec::new();
    let mut paths = Vec::new();
    harvest(payload, 0, &mut commands, &mut paths);
    if let Some(summary) = summary.map(str::trim).filter(|s| !s.is_empty()) {
        let summary: String = summary.chars().take(FIELD_CHARS).collect();
        // D4：写文件类的审批，摘要也是目标路径的候选——内置智能体的审批请求里没有
        // 路径字段，摘要是扩展从 file_path / path / filename 里挑的那一个（超长时结尾
        // 带省略号）。不看它，「改动项目外的内容」对这类请求永远触发不了。
        if writing {
            paths.push(strip_ellipsis(&summary).to_string());
        }
        commands.push(summary);
    }
    let command_text = commands.join("\n").to_lowercase();
    if let Some(label) = first_match(&COMMAND_CATEGORIES, Scope::Command, &command_text) {
        return (Risk::High, Some(label));
    }
    // 路径统一成 `/` 分隔再比：Windows 写法与 Unix 写法命中同一批规则。
    let path_text = paths
        .iter()
        .map(|path| path.replace('\\', "/"))
        .collect::<Vec<_>>()
        .join("\n")
        .to_lowercase();
    if let Some(label) = first_match(&PATH_CATEGORIES, Scope::Paths, &path_text) {
        return (Risk::High, Some(label));
    }
    // D4：命令里带「写文件」的动作——重定向、cp / mv / mkdir、PowerShell 的 Out-File /
    // Set-Content 这类，不走文件工具——而写到的目标在项目外，同样是在改项目外的东西。
    if is_command_approval(approval_kind, tool)
        && commands
            .iter()
            .any(|command| command_writes_outside(command, project_root))
    {
        return (Risk::High, Some(OUTSIDE_PROJECT));
    }
    if writing && paths.iter().any(|path| outside_project(path, project_root)) {
        return (Risk::High, Some(OUTSIDE_PROJECT));
    }
    (Risk::Normal, None)
}

// ── 命令里的写文件动作 ──────────────────────────────────────────────────
//
// 看的是**写到的目标**，不是命令里随便哪个绝对路径（评审时定下的取舍）：只读的源
// 不算——`cp C:/shared/a.txt ./`、`cat /etc/hosts > notes.txt`、`ls / > /dev/null`
// 改的是项目里的东西（或什么都没改），不该拿来打断全托管。
//
// 已知边界（有意不处理；要收就往下面两张表里加词、或给 `write_targets` 加规则）：
// - 只认下面两张表里的动作。`tar -x`、`unzip`、`rsync`、`install`、`ln`、`dd`、
//   `git clone`，以及各程序自己的 `--output` 之类的参数，不在表里就不算；
// - `$VAR/x` 这种变量开头的路径不展开，按「不是绝对路径」处理（相对路径按相对
//   项目目录理解，永远算项目内）；
// - 目标是按空白切词、去掉引号和粘在前面的重定向符认出来的，不是完整的 shell
//   语法分析：引号里带空格的路径会断成两截（断出来的第一截照样能判出项目外）。

/// 目的地是「最后一个参数」的命令：cp / mv（含 PowerShell 的别名写法）、带 `-i` 的
/// sed、tee。
const LAST_ARGUMENT_VERBS: &[&str] = &["cp", "mv", "copy-item", "move-item", "tee"];

/// 每个路径参数都是被写目标的命令。
const EVERY_ARGUMENT_VERBS: &[&str] = &[
    "mkdir",
    "touch",
    "truncate",
    "rm",
    "rmdir",
    "del",
    "erase",
    "rd",
    "remove-item",
    "new-item",
    "out-file",
    "set-content",
    "add-content",
];

/// 是命令类审批：审批类型说的是命令，或工具名就是 shell。
fn is_command_approval(approval_kind: Option<&str>, tool: Option<&str>) -> bool {
    if approval_kind.is_some_and(|kind| kind.eq_ignore_ascii_case("command")) {
        return true;
    }
    tool.is_some_and(|tool| {
        let tool = tool.to_lowercase();
        ["bash", "shell", "powershell", "cmd", "terminal", "exec"]
            .iter()
            .any(|word| tool.contains(word))
    })
}

/// 一条命令里有写文件的动作，而且写到的目标在项目外。
fn command_writes_outside(command: &str, project_root: &str) -> bool {
    segments(command)
        .iter()
        .flat_map(|segment| write_targets(segment))
        .any(|target| {
            is_absolute(target) && !is_device_path(target) && outside_project(target, project_root)
        })
}

/// 按管道与连接符把一条命令切成几段。引号里的分隔符也会被切开，但切出来的那半段
/// 照样认得出重定向，不影响结论。
fn segments(command: &str) -> Vec<&str> {
    command
        .split(['|', ';', '\n'])
        .flat_map(|part| part.split("&&"))
        .flat_map(|part| part.split("||"))
        .collect()
}

/// 一段命令里被写到的目标路径（尽力而为，不求完整）：
/// - 重定向：`>` / `>>` / `2>`（可带 `&`）后面那一个，或粘在它后面的那一段；
/// - `cp` / `mv` / `Copy-Item` / `Move-Item` / `tee` / 带 `-i` 的 `sed`：最后一个参数
///   （目的地）；
/// - `mkdir` / `touch` / `truncate` / `rm` / `del` / `Remove-Item` / `New-Item` /
///   `Out-File` / `Set-Content` / `Add-Content`：全部路径参数。
///
/// 只读的源不算——`cp C:/shared/a.txt ./` 是把外面的东西拿进来，不改外面。
fn write_targets(segment: &str) -> Vec<&str> {
    let tokens: Vec<&str> = segment.split_whitespace().collect();
    let mut targets = Vec::new();
    for (i, token) in tokens.iter().enumerate() {
        let operator = token
            .trim_start_matches('&')
            .trim_start_matches(|c: char| c.is_ascii_digit());
        if !operator.starts_with('>') {
            continue;
        }
        let glued = operator.trim_start_matches('>');
        if glued.is_empty() {
            if let Some(next) = tokens.get(i + 1) {
                targets.push(*next);
            }
        } else if !glued.starts_with('&') {
            // `2>&1` 不是写文件。
            targets.push(glued);
        }
    }
    let Some((verb_at, verb)) = tokens
        .iter()
        .enumerate()
        .find(|(_, token)| !is_modifier(token))
        .map(|(i, token)| (i, token.trim_start_matches(['(', '{']).to_lowercase()))
    else {
        return targets;
    };
    let verb = verb.trim_matches('"').trim_matches('\'');
    let args: Vec<&str> = tokens[verb_at + 1..]
        .iter()
        .copied()
        .filter(|token| !is_switch(token))
        .collect();
    let last_argument = LAST_ARGUMENT_VERBS.contains(&verb)
        || (verb == "sed" && tokens[verb_at + 1..].iter().any(|t| t.starts_with("-i")));
    if last_argument {
        if let Some(target) = args.last() {
            targets.push(target);
        }
    } else if EVERY_ARGUMENT_VERBS.contains(&verb) {
        targets.extend(args);
    }
    targets
}

/// 命令前面的修饰：环境变量赋值、`sudo` / `env` / `exec` 这类前缀。
fn is_modifier(token: &str) -> bool {
    let lower = token.to_lowercase();
    [
        "sudo", "env", "exec", "command", "time", "nohup", "start", "call",
    ]
    .contains(&lower.as_str())
        || (!lower.starts_with('-') && lower.contains('='))
}

/// 选项 / 开关：`-r`、`--force`，Windows 上还有 `/s` 这类。不是路径。
fn is_switch(token: &str) -> bool {
    let lower = token.to_lowercase();
    lower.starts_with('-')
        || (cfg!(windows) && lower.starts_with('/') && !lower[1..].contains(['/', '.']))
}

/// 不是磁盘文件的重定向目标：丢了也不算改动项目外的东西。
fn is_device_path(path: &str) -> bool {
    let path = path.replace('\\', "/").to_lowercase();
    let path = path.trim_end_matches(['"', '\'', ';', ',', ')', '}']);
    [
        "/dev/null",
        "/dev/zero",
        "/dev/stdout",
        "/dev/stderr",
        "/dev/tty",
        "/dev/random",
        "/dev/urandom",
        "/dev/fd/",
        "/proc/self/fd/",
    ]
    .iter()
    .any(|device| path == *device || path.starts_with(device))
}

/// 去掉扩展截断时加在结尾的省略号。
fn strip_ellipsis(text: &str) -> &str {
    text.trim_end_matches('…').trim_end()
}
