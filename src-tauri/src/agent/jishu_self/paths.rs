//! jishu agent 目录路径的单一来源（v0.7.4 审查 A8 收敛，v0.7.5 实施）。
//!
//! Pi fork 经 `PI_CODING_AGENT_DIR=~/.jishu-agent` 隔离自有 runtime 数据
//!（DEVELOP_READ §15）。两层结构：
//! - 根目录 `~/.jishu-agent`：环境变量指向值（agent 本体/npm 装载）；
//! - agent 目录 `~/.jishu-agent/agent`：Pi 原生 `getAgentDir()`，
//!   settings.json / models.json / sessions / extensions / backups 所在。
//!
//! 此前 6+ 文件各自 `home.join(".jishu-agent")` 拼接（34 处），无单点来源；
//! 新代码禁止再手拼这两个目录，一律从本模块取。`*_for_home` 参数化版本
//! 供测试注入虚拟 home。

use std::path::{Path, PathBuf};

/// Pi agent 根目录（`~/.jishu-agent`；= PI_CODING_AGENT_DIR 的值）。
pub(crate) fn agent_root_for_home(home: &Path) -> PathBuf {
    home.join(".jishu-agent")
}

/// Pi 原生 getAgentDir()：`<root>/agent`。
pub(crate) fn agent_dir_for_home(home: &Path) -> PathBuf {
    agent_root_for_home(home).join("agent")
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

/// user-global standard MCP 配置（`~/.config/mcp/mcp.json`）：不在 agent 目录下，按 home 定位。
pub(super) fn standard_global_mcp_path() -> Result<PathBuf, Box<dyn std::error::Error>> {
    Ok(home()?.join(".config").join("mcp").join("mcp.json"))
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

/// 测试里换上临时 home 之后、动任何设置文件之前过的一道闸门：会被写的几份文件都在临时 home 里，
/// 不在就在写之前红（隔离没盖到的地方，写下去的就是用户真实的文件）。
#[cfg(test)]
pub(crate) fn assert_writes_stay_in_temp_home(temp_home: &Path) {
    let agent_dir = agent_dir_for_home(temp_home);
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

pub(crate) fn agent_root() -> Result<PathBuf, Box<dyn std::error::Error>> {
    Ok(agent_root_for_home(&home()?))
}

pub(crate) fn agent_dir() -> Result<PathBuf, Box<dyn std::error::Error>> {
    Ok(agent_dir_for_home(&home()?))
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
