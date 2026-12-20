//! jishu agent 目录路径的单一来源（v0.7.4 审查 A8 收敛，v0.7.5 实施）。
//!
//! Pi fork 的配置目录按它自己的规则取 `<piConfig.configDir>/agent`，也就是 `~/.jishu-agent/agent`
//!（内置 agent 的运行时数据不与其它数据混放；环境变量 `JISHU_CODING_AGENT_DIR` 可覆盖——机枢拉起
//! 引擎时总是显式给，见 [`agent_dir_envs_for`]）。两层结构：
//! - 根目录 `~/.jishu-agent`：引擎本体和运行时（node、packages、node_modules）；
//! - agent 目录 `~/.jishu-agent/agent`：Pi 原生 `getAgentDir()`，
//!   settings.json / models.json / sessions / extensions 所在。
//!
//! 此前 6+ 文件各自 `home.join(".jishu-agent")` 拼接（34 处），无单点来源；
//! 新代码禁止再手拼这两个目录，一律从本模块取。`*_for_home` 参数化版本
//! 供测试注入虚拟 home。
//!
//! 智能体目录按构建类型定（v0.10.2 需求17 批次02）：开发构建缺省 `~/.jishu-agent-dev`，
//! 正式构建照旧 `~/.jishu-agent`；环境变量 `JISHU_AGENT_DIR` 可覆盖。机枢数据目录
//! 上一批已经分开（`agent::manifest::hub_home`），这一批把引擎、会话文件、扩展、模型
//! 配置也分开——开发实例和安装版不再共用同一份智能体目录。判定在 [`resolve_agent_root`]，
//! 和数据目录那一条同构：开发构建不认「带进来的安装版缺省目录」（需求17 D12 甲的道理）。

use std::path::{Path, PathBuf};

/// 环境变量：智能体根目录（引擎和运行时所在；`agent/` 是 Pi 原生的配置目录）。
pub(crate) const ENV_AGENT_ROOT: &str = "JISHU_AGENT_DIR";

/// 确认变量：开发构建下，`JISHU_AGENT_DIR` 指向安装版的缺省目录时要带着它才照用。
pub(crate) const ENV_AGENT_ROOT_CONFIRMED: &str = "JISHU_AGENT_DIR_CONFIRMED";

/// 给引擎的变量名：Pi fork 的规则是「应用名大写 + `_CODING_AGENT_DIR`」（见
/// `third_party/pi/packages/coding-agent/src/config.ts` 的 `ENV_AGENT_DIR`），值是配置目录本身。
pub(crate) const ENV_PI_AGENT_DIR: &str = "JISHU_CODING_AGENT_DIR";

/// Pi agent 根目录在主目录下的缺省样子（`~/.jishu-agent`）。
pub(crate) fn agent_root_for_home(home: &Path) -> PathBuf {
    home.join(".jishu-agent")
}

/// Pi 原生 getAgentDir()：`<root>/agent`。正式代码一律走 [`agent_dir`]（它带构建类型和环境变量的
/// 判定）；这一个只在用例里按给定的 home 拼路径。
#[cfg(test)]
pub(crate) fn agent_dir_for_home(home: &Path) -> PathBuf {
    agent_root_for_home(home).join("agent")
}

/// 是不是开发构建。测试构建不算：没换临时 home 的用例照旧落在真实的缺省目录上（和以前一样），
/// 判定的各个分支由纯函数的用例直接验。
fn is_dev_build() -> bool {
    cfg!(debug_assertions) && !cfg!(test)
}

/// 环境变量的值算不算「设了」：非空（去空白）才算。
fn env_value_set(raw: Option<&str>) -> bool {
    raw.map(str::trim).is_some_and(|value| !value.is_empty())
}

/// 两个路径是不是同一个目录：去掉首尾空白和结尾的分隔符、斜杠统一以后比，Windows 上不分大小写
/// （环境变量里盘符大小写、斜杠方向、结尾分隔符写得不一样的，和系统给的是同一份）。
fn same_dir(a: &Path, b: &Path) -> bool {
    let trim = |value: &str| {
        value
            .trim()
            .trim_end_matches(['\\', '/'])
            .replace('\\', "/")
    };
    let left = trim(&a.to_string_lossy());
    let right = trim(&b.to_string_lossy());
    if left.is_empty() || right.is_empty() {
        return a == b;
    }
    #[cfg(windows)]
    let same = left.eq_ignore_ascii_case(&right);
    #[cfg(not(windows))]
    let same = left == right;
    same
}

/// 智能体目录判定的纯函数（v0.10.2 需求17 批次02）：输入环境里的值、是不是开发构建、
/// 用户主目录，输出（根目录, 有没有忽略带进来的值）。**什么算用户自己设的
/// `JISHU_AGENT_DIR`**：值不是安装版的缺省目录 `~/.jishu-agent` → 用户自己设的，照用；
/// 值是它、且带着非空的 `JISHU_AGENT_DIR_CONFIRMED` → 用户确认过要用这一份，照用；其余
/// （值是安装版的缺省目录又没有确认）→ 视为带进来的（机枢以后给执行者注入的、或者别的
/// 进程环境里带着的），开发构建忽略、改用 `~/.jishu-agent-dev` 并报告忽略了。正式构建
/// 不受影响：设了就照设的走，确认变量不参与判定。
pub(crate) fn resolve_agent_root(
    env_root: Option<&str>,
    env_confirmed: Option<&str>,
    dev_build: bool,
    home: Option<&Path>,
) -> (PathBuf, bool) {
    if let Some(dir) = env_root
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
    {
        let confirmed = env_value_set(env_confirmed);
        if dev_build && !confirmed {
            if let Some(home) = home {
                let prod_default = agent_root_for_home(home);
                if same_dir(&prod_default, &dir) {
                    return (default_agent_root_in(home, true), true);
                }
            }
        }
        return (dir, false);
    }
    match home {
        Some(home) => (default_agent_root_in(home, dev_build), false),
        None => (PathBuf::from("."), false),
    }
}

/// 缺省根目录按构建类型取：开发构建 `~/.jishu-agent-dev`、正式构建 `~/.jishu-agent`。
fn default_agent_root_in(home: &Path, dev_build: bool) -> PathBuf {
    if dev_build {
        home.join(".jishu-agent-dev")
    } else {
        agent_root_for_home(home)
    }
}

/// home 的唯一出口：测试里先看有没有换上临时 home（见 [`use_temp_home_for_test`]）。
/// 按 home 定位的路径都要从这里取，别处直接问系统的话测试盖不到。
pub(super) fn home() -> Result<PathBuf, Box<dyn std::error::Error>> {
    #[cfg(test)]
    if let Some(home) = test_home() {
        return Ok(home);
    }
    dirs::home_dir().ok_or("Cannot find home directory".into())
}

/// 用户全局 standard MCP 配置（`~/.config/mcp/mcp.json`）：不在 agent 目录下，按 home 定位。
/// 智能体目录不在缺省位置上的时候（开发构建缺省的 `~/.jishu-agent-dev`，或者
/// `JISHU_AGENT_DIR` 指开的别的目录），这一份也写在那个目录下面——机枢启动时把自己的 MCP
/// 服务登记进这个文件，两边实例共用用户的那一份，就是谁最后启动谁把 `jishu-cli` 的路径改成自己的。
pub(super) fn standard_global_mcp_path() -> Result<PathBuf, Box<dyn std::error::Error>> {
    let root = agent_root()?;
    let home = home()?;
    if same_dir(&root, &agent_root_for_home(&home)) {
        Ok(home.join(".config").join("mcp").join("mcp.json"))
    } else {
        Ok(root.join(".config").join("mcp").join("mcp.json"))
    }
}

/// 写文件之前过的一道闸门（正式构建里什么都不做）：测试换上了临时 home 的时候，要写的路径必须落在它里面。
/// 落在别处说明隔离被绕开了（比如变异检查把某个取路径的函数改成直接问系统 home）——这时接着写，写的就是
/// 用户真实的文件。2026-12-09 出过一次：闸门只在一条用例里有，同一次运行里别的用例把真实的
/// `~/.config/mcp/mcp.json` 写空了。所以挪到这里：凡是按 home 定位、会写用户目录的地方，取到路径先过它。
pub(crate) fn assert_write_stays_in_test_home(path: &Path) {
    #[cfg(test)]
    if let Some(home) = test_home() {
        assert!(
            path.starts_with(&home),
            "测试换上了临时 home，却要往它外面写（{}）——隔离被绕开了，停在写之前",
            path.display()
        );
    }
    #[cfg(not(test))]
    let _ = path;
}

/// 测试隔离（v0.10.1 需求1 C-4 测试期引入）：测试期间把 home 换成一次性临时目录，只对本线程有效，
/// 守卫离开作用域时还原。**会写用户目录的函数（settings.json / models.json / mcp.json / backups /
/// `~/.config/mcp/mcp.json`），在测试里调用时必须套上它**——不隔离的话，「不碰用户的文件」全靠被测
/// 代码是对的：代码被改坏时（变异检查就是故意改坏）测试写的就是用户真实的设置文件。
#[cfg(test)]
pub(crate) fn use_temp_home_for_test() -> TestHome {
    TestHome::new()
}

#[cfg(test)]
pub(crate) struct TestHome {
    _dir: tempfile::TempDir,
    previous: Option<PathBuf>,
}

#[cfg(test)]
impl TestHome {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().to_path_buf();
        let previous = TEST_HOME.with(|cell| cell.borrow_mut().replace(home));
        TestHome {
            _dir: dir,
            previous,
        }
    }

    /// 这次换上的 home。
    pub(crate) fn path(&self) -> &Path {
        self._dir.path()
    }
}

#[cfg(test)]
impl Drop for TestHome {
    fn drop(&mut self) {
        let previous = self.previous.take();
        TEST_HOME.with(|cell| *cell.borrow_mut() = previous);
    }
}

#[cfg(test)]
thread_local! {
    static TEST_HOME: std::cell::RefCell<Option<PathBuf>> = const { std::cell::RefCell::new(None) };
}

#[cfg(test)]
fn test_home() -> Option<PathBuf> {
    TEST_HOME.with(|cell| cell.borrow().clone())
}

/// 这个线程上换上的临时 home（没换就是 None）。给「拿不到 `home()`、又要分清『换过临时
/// home』和『没换』」的模块用：用量账本按它取路径——换过的落在临时 home 里；没换的线程
/// （连接循环跑在 Tauri 的全局运行时上，线程局部的临时 home 盖不到）在测试构建里落到
/// 进程专属的临时目录，不碰用户真实的 usage.db（2026-12-10 评审修复时查出的老账：之前
/// 每跑一遍 `cargo test` 都会往真实的账本里写测试数据）。
#[cfg(test)]
pub(crate) fn test_home_dir() -> Option<PathBuf> {
    test_home()
}

#[cfg(not(test))]
pub(crate) fn test_home_dir() -> Option<PathBuf> {
    None
}

/// 测试里换上临时 home 之后、动任何设置文件之前过的一道闸门：会被写的几份文件都在临时 home 里，
/// 不在就在写之前红（隔离没盖到的地方，写下去的就是用户真实的文件）。
#[cfg(test)]
pub(crate) fn assert_writes_stay_in_temp_home(temp_home: &Path) {
    let agent_dir = agent_dir_for_home(temp_home);
    assert_eq!(
        agent_root().unwrap(),
        agent_root_for_home(temp_home),
        "智能体根目录没有跟着临时 home 走"
    );
    assert_eq!(
        agent_root_is_default_location().unwrap(),
        true,
        "临时 home 下的根目录就是缺省位置：全局 MCP 配置应该还在临时 home 的 .config 下"
    );
    assert_eq!(
        settings_path().unwrap(),
        agent_dir.join("settings.json"),
        "测试用的临时 home 没有生效"
    );
    assert_eq!(
        backups_dir().unwrap(),
        agent_dir.join("backups"),
        "备份目录没有跟着临时 home 走"
    );
    assert_eq!(
        mcp_json_path().unwrap(),
        agent_dir.join("mcp.json"),
        "agent 目录下的 mcp.json 没有跟着临时 home 走"
    );
    assert_eq!(
        standard_global_mcp_path().unwrap(),
        temp_home.join(".config").join("mcp").join("mcp.json"),
        "user-global 的 mcp.json 没有跟着临时 home 走"
    );
}

/// 智能体根目录。测试换了临时 home 的时候一律落在它里面，不看环境变量（测试隔离优先）；
/// 平时走 [`resolve_agent_root`] 的判定，忽略了带进来的值时写一行日志（一次启动只写一行：
/// 这个函数会被反复调用，忽略这件事每回都一样）。
pub(crate) fn agent_root() -> Result<PathBuf, Box<dyn std::error::Error>> {
    let home = dirs::home_dir().ok_or("Cannot find home directory")?;
    let env_root = std::env::var(ENV_AGENT_ROOT).ok();
    let confirmed = std::env::var(ENV_AGENT_ROOT_CONFIRMED).ok();
    let (dir, ignored) = agent_root_with(
        env_root.as_deref(),
        confirmed.as_deref(),
        test_home_dir().as_deref(),
        is_dev_build(),
        &home,
    );
    if ignored {
        static LOGGED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
        if !LOGGED.swap(true, std::sync::atomic::Ordering::Relaxed) {
            log::info!(
                "[agent-dir] 忽略了带进来的 JISHU_AGENT_DIR（{}）：开发构建缺省不落在安装版的智能体目录上，改用 {}；确要用那一份，设非空的 JISHU_AGENT_DIR_CONFIRMED 再启动",
                env_root.as_deref().unwrap_or_default(),
                dir.display()
            );
        }
    }
    Ok(dir)
}

/// 取根目录的全部步骤（输入都摆在参数上，测试直接调它，不用动进程环境）：换了临时 home
/// 一律落在它里面；否则走判定 [`resolve_agent_root`]。返回（根目录, 有没有忽略带进来的值）。
pub(crate) fn agent_root_with(
    env_root: Option<&str>,
    env_confirmed: Option<&str>,
    test_home: Option<&Path>,
    dev_build: bool,
    home: &Path,
) -> (PathBuf, bool) {
    if let Some(test_home) = test_home {
        return (agent_root_for_home(test_home), false);
    }
    resolve_agent_root(env_root, env_confirmed, dev_build, Some(home))
}

/// 智能体目录在不在缺省位置上（这个 home 下的 `~/.jishu-agent`）。不在 = 和安装版的那一份分开了。
pub(crate) fn agent_root_is_default_location() -> Result<bool, Box<dyn std::error::Error>> {
    Ok(same_dir(&agent_root()?, &agent_root_for_home(&home()?)))
}

/// 智能体目录不在缺省位置上的时候，模型配置从安装版那一份带一份过来（v0.10.2 需求17 批次02，
/// D23 甲）：开发构建自己的目录第一次建出来是空的，而开发实例里的场景包、第一次对话都要有模型可用，
/// 每换一个目录重贴一遍密钥不现实。只拷 `agent/models.json` 这一个文件，不拷会话、扩展、设置；
/// 目标那里已经有了就不再拷——之后各改各的，安装版以后加了渠道，这边不会自动出现。
/// 来源于不在、拷不成都只记日志（没有模型配置时界面会让人去选，照旧）。
pub(crate) fn seed_models_for_relocated_root() {
    let Ok(home) = home() else {
        return;
    };
    let default_root = agent_root_for_home(&home);
    let Ok(root) = agent_root() else {
        return;
    };
    match seed_models_between(&default_root, &root) {
        Ok(true) => log::info!(
            "[agent-dir] 智能体目录第一次用，从 {} 拷了一份模型配置到 {}",
            default_root.join("agent").join("models.json").display(),
            root.join("agent").join("models.json").display()
        ),
        Ok(false) => {}
        Err(e) => log::info!(
            "[agent-dir] 没从 {} 带模型配置过来（{}）",
            default_root.display(),
            e
        ),
    }
}

/// [`seed_models_for_relocated_root`] 的两份目录摆在参数上的形态（测试直接调）：
/// `root` 就是缺省位置那一份时不做任何事；否则目标不在、来源在才拷。返回有没有拷。
pub(crate) fn seed_models_between(default_root: &Path, root: &Path) -> std::io::Result<bool> {
    if same_dir(default_root, root) {
        return Ok(false);
    }
    let from = default_root.join("agent").join("models.json");
    let to = root.join("agent").join("models.json");
    if to.exists() {
        return Ok(false);
    }
    let bytes = std::fs::read(&from)?;
    if let Some(parent) = to.parent() {
        std::fs::create_dir_all(parent)?;
    }
    std::fs::write(&to, bytes)?;
    Ok(true)
}

/// 拉起引擎（或者用引擎装包、探活）时要给的进程环境：根目录，以及 Pi fork 认的配置目录。
/// 机枢取到的和引擎用的必须是同一份——不传的话引擎按它自己的缺省落到 `~/.jishu-agent`。
/// 引擎的子进程（`jishu-cli` 的 MCP 服务、工具命令）照常继承得到 `JISHU_AGENT_DIR`。
pub(crate) fn agent_dir_envs_for(root: &Path) -> Vec<(String, String)> {
    vec![
        (
            ENV_AGENT_ROOT.to_string(),
            root.to_string_lossy().into_owned(),
        ),
        (
            ENV_PI_AGENT_DIR.to_string(),
            root.join("agent").to_string_lossy().into_owned(),
        ),
    ]
}

/// 此刻的 [`agent_dir_envs_for`]。取不到目录时给不出，调用方照旧起进程。
pub(crate) fn agent_dir_envs() -> Vec<(String, String)> {
    match agent_root() {
        Ok(root) => agent_dir_envs_for(&root),
        Err(_) => Vec::new(),
    }
}

/// Pi 原生配置目录 `<根>/agent`（settings.json / models.json / sessions / extensions 所在）。
pub(crate) fn agent_dir() -> Result<PathBuf, Box<dyn std::error::Error>> {
    Ok(agent_root()?.join("agent"))
}

/// 全局 settings.json（Pi Settings schema，行为页/配置页读写）。
pub(crate) fn settings_path() -> Result<PathBuf, Box<dyn std::error::Error>> {
    Ok(agent_dir()?.join("settings.json"))
}

/// models.json（Pi 启动时读取的渠道/模型库）。
pub(crate) fn models_path() -> Result<PathBuf, Box<dyn std::error::Error>> {
    Ok(agent_dir()?.join("models.json"))
}

/// mcp.json（pi-mcp-adapter 读取的 MCP 服务器定义，与 settings.json 同步）。
pub(crate) fn mcp_json_path() -> Result<PathBuf, Box<dyn std::error::Error>> {
    Ok(agent_dir()?.join("mcp.json"))
}
/// settings.json/models.json 自动备份目录。
pub(crate) fn backups_dir() -> Result<PathBuf, Box<dyn std::error::Error>> {
    Ok(agent_dir()?.join("backups"))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 写之前的闸门：没换临时 home 时什么都不管（有的用例本来就直接在真实目录上跑，那是它们自己的事）；
    /// 换了之后，落在它里面的放行，落在它外面的在写之前就红。
    #[test]
    fn writes_outside_the_temp_home_are_refused_before_they_happen() {
        assert_write_stays_in_test_home(Path::new("Z:/nowhere/x.json"));
        let home = use_temp_home_for_test();
        assert_write_stays_in_test_home(
            &home
                .path()
                .join(".jishu-agent")
                .join("agent")
                .join("settings.json"),
        );
        let outside = std::env::temp_dir()
            .join("definitely-outside")
            .join("settings.json");
        let refused = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            assert_write_stays_in_test_home(&outside);
        }))
        .is_err();
        assert!(refused, "要往临时 home 外面写的没有被拦住");
    }

    fn home() -> PathBuf {
        PathBuf::from(r"C:\Users\u")
    }

    /// 判定：开发构建缺省 -dev，正式构建缺省照旧；没设环境变量时忽略标志恒为假。
    #[test]
    fn resolve_agent_root_defaults_follow_the_build_type() {
        let home = home();
        assert_eq!(
            resolve_agent_root(None, None, true, Some(&home)),
            (home.join(".jishu-agent-dev"), false)
        );
        assert_eq!(
            resolve_agent_root(None, None, false, Some(&home)),
            (home.join(".jishu-agent"), false)
        );
        assert_eq!(
            resolve_agent_root(Some("   "), Some("1"), true, Some(&home)).0,
            home.join(".jishu-agent-dev"),
            "只有空白的值不算设了"
        );
    }

    /// 设了别的目录：谁设的都照用，开发构建也不拦。
    #[test]
    fn resolve_agent_root_honors_a_directory_of_its_own() {
        let home = home();
        let other = PathBuf::from(r"D:\elsewhere\agent-root");
        assert_eq!(
            resolve_agent_root(Some(r"D:\elsewhere\agent-root"), None, true, Some(&home)),
            (other.clone(), false)
        );
        assert_eq!(
            resolve_agent_root(Some(r"D:\elsewhere\agent-root"), None, false, Some(&home)),
            (other, false)
        );
    }

    /// 开发构建 + 带进来的值是安装版的缺省目录 + 没带确认：忽略，改用 -dev，报告忽略了。
    /// 大小写、结尾的分隔符、首尾空白不算差别。
    #[test]
    fn resolve_agent_root_ignores_the_injected_prod_default_on_dev_builds() {
        let home = home();
        for injected in [
            r"C:\Users\u\.jishu-agent",
            r"c:\users\u\.jishu-agent",
            r"C:\Users\u\.jishu-agent\",
            "  C:\\Users\\u\\.jishu-agent  ",
            "C:/Users/u/.jishu-agent",
        ] {
            let got = resolve_agent_root(Some(injected), None, true, Some(&home));
            assert_eq!(
                got,
                (home.join(".jishu-agent-dev"), true),
                "带进来的是 {injected:?}"
            );
        }
        // 确认变量非空即算确认（写什么都行）；只有空白不算
        assert_eq!(
            resolve_agent_root(
                Some(r"C:\Users\u\.jishu-agent"),
                Some("yes"),
                true,
                Some(&home)
            ),
            (home.join(".jishu-agent"), false)
        );
        assert_eq!(
            resolve_agent_root(
                Some(r"C:\Users\u\.jishu-agent"),
                Some("  "),
                true,
                Some(&home)
            ),
            (home.join(".jishu-agent-dev"), true)
        );
    }

    /// 正式构建不受影响：设了就照设的走，确认变量不参与判定。
    #[test]
    fn resolve_agent_root_keeps_release_builds_as_they_were() {
        let home = home();
        assert_eq!(
            resolve_agent_root(Some(r"C:\Users\u\.jishu-agent"), None, false, Some(&home)),
            (home.join(".jishu-agent"), false)
        );
        assert_eq!(
            resolve_agent_root(
                Some(r"C:\Users\u\.jishu-agent"),
                Some("1"),
                false,
                Some(&home)
            ),
            (home.join(".jishu-agent"), false)
        );
    }

    /// 取不到主目录：缺省落到当前目录，设了环境变量的照设的走（没有缺省目录可比，不看忽略）。
    #[test]
    fn resolve_agent_root_without_a_home() {
        assert_eq!(
            resolve_agent_root(None, None, true, None),
            (PathBuf::from("."), false)
        );
        assert_eq!(
            resolve_agent_root(Some(r"C:\Users\u\.jishu-agent"), None, true, None),
            (PathBuf::from(r"C:\Users\u\.jishu-agent"), false)
        );
    }

    /// 换了临时 home：取目录的几个函数都落在它里面，给引擎的环境变量指向的也是它。
    #[test]
    fn temp_home_carries_every_agent_path_and_the_engine_env() {
        let temp = use_temp_home_for_test();
        let root = agent_root_for_home(temp.path());
        assert_eq!(agent_root().unwrap(), root);
        assert_eq!(agent_dir().unwrap(), root.join("agent"));
        assert_eq!(
            models_path().unwrap(),
            root.join("agent").join("models.json")
        );
        assert_eq!(
            standard_global_mcp_path().unwrap(),
            temp.path().join(".config").join("mcp").join("mcp.json")
        );
        assert_eq!(
            agent_dir_envs(),
            vec![
                (
                    "JISHU_AGENT_DIR".to_string(),
                    root.to_string_lossy().into_owned()
                ),
                (
                    ENV_PI_AGENT_DIR.to_string(),
                    root.join("agent").to_string_lossy().into_owned()
                ),
            ]
        );
    }

    /// 取根目录的步骤：换了临时 home 就不看环境变量（哪怕环境变量指着别处）；
    /// 没换的时候环境变量说了算——测试构建不算开发构建，安装版的缺省目录也不拦。
    /// 输入都摆在参数上，不动进程环境。
    #[test]
    fn agent_root_with_prefers_the_temp_home_then_the_env() {
        let home = home();
        let temp = PathBuf::from(r"D:\temp-home");
        assert_eq!(
            agent_root_with(
                Some(r"D:\elsewhere\agent-root"),
                None,
                Some(&temp),
                false,
                &home
            ),
            (agent_root_for_home(&temp), false)
        );
        assert_eq!(
            agent_root_with(Some(r"D:\elsewhere\agent-root"), None, None, false, &home),
            (PathBuf::from(r"D:\elsewhere\agent-root"), false)
        );
        assert_eq!(
            agent_root_with(Some(r"C:\Users\u\.jishu-agent"), None, None, false, &home),
            (home.join(".jishu-agent"), false)
        );
        assert_eq!(
            agent_root_with(None, None, None, true, &home),
            (home.join(".jishu-agent-dev"), false)
        );
        assert_eq!(
            agent_dir_envs_for(Path::new(r"D:\elsewhere\agent-root")),
            vec![
                (
                    "JISHU_AGENT_DIR".to_string(),
                    r"D:\elsewhere\agent-root".to_string()
                ),
                (
                    ENV_PI_AGENT_DIR.to_string(),
                    r"D:\elsewhere\agent-root\agent".to_string()
                ),
            ]
        );
    }

    #[test]
    fn same_dir_ignores_case_slashes_and_blanks_on_windows() {
        let a = Path::new(r"C:\Users\u\.jishu-agent");
        assert!(same_dir(a, Path::new(r"c:\users\u\.jishu-agent\")));
        assert!(same_dir(Path::new("  C:/Users/u/.jishu-agent  "), a));
        assert!(!same_dir(a, Path::new(r"C:\Users\u\.jishu-agent-dev")));
        assert!(!same_dir(Path::new(""), Path::new(r"C:\x")));
    }

    /// 模型配置只往「不在缺省位置上」的目录里拷：目标不在、来源在才拷；目标已经在就不动它；
    /// 目录就是缺省位置那一份时什么都不做。全在一次性临时目录里，不碰用户真实的文件。
    #[test]
    fn seeding_models_copies_once_into_a_relocated_root_only() {
        let temp = use_temp_home_for_test();
        assert_write_stays_in_test_home(temp.path());
        let installed = temp.path().join("installed-root");
        let dev = temp.path().join("dev-root");
        std::fs::create_dir_all(installed.join("agent")).unwrap();
        std::fs::write(
            installed.join("agent").join("models.json"),
            b"{\"from\":\"installed\"}",
        )
        .unwrap();

        // 目录就是缺省位置那一份：不做任何事（来源那一份原样还在）
        assert_eq!(seed_models_between(&installed, &installed).unwrap(), false);
        assert_eq!(
            std::fs::read(installed.join("agent").join("models.json")).unwrap(),
            b"{\"from\":\"installed\"}"
        );

        // 来源在、目标不在：拷过去，内容一样，来源不动
        assert_eq!(seed_models_between(&installed, &dev).unwrap(), true);
        assert_eq!(
            std::fs::read(dev.join("agent").join("models.json")).unwrap(),
            b"{\"from\":\"installed\"}"
        );
        assert_eq!(
            std::fs::read(installed.join("agent").join("models.json")).unwrap(),
            b"{\"from\":\"installed\"}"
        );
        // 目标已经在（这边改过）：不再拷，这边的改动留着
        std::fs::write(dev.join("agent").join("models.json"), b"{}").unwrap();
        assert_eq!(seed_models_between(&installed, &dev).unwrap(), false);
        assert_eq!(
            std::fs::read(dev.join("agent").join("models.json")).unwrap(),
            b"{}"
        );

        // 来源没有：报错，不建空的
        let no_source = temp.path().join("no-source-root");
        let third = temp.path().join("third-root");
        assert!(seed_models_between(&no_source, &third).is_err());
        assert!(!third.join("agent").join("models.json").exists());
    }

    /// 没换临时 home 的真实目录上不做这件事：换上临时 home 以后根目录就是缺省位置，
    /// 外面那个入口什么都不拷（测试和正式构建的缺省目录都不碰）。
    #[test]
    fn the_entry_point_does_nothing_on_the_default_location() {
        let temp = use_temp_home_for_test();
        seed_models_for_relocated_root();
        assert_eq!(agent_root().unwrap(), agent_root_for_home(temp.path()));
    }
}
