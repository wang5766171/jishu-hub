use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CustomCommand {
    pub id: String,
    pub name: String,
    pub command: String,
    #[serde(rename = "agentId", default, skip_serializing_if = "Option::is_none")]
    pub agent_id: Option<String>,
    #[serde(rename = "projectPath")]
    pub project_path: Option<String>,
}

#[derive(Debug, Serialize, Deserialize, Default)]
pub struct Commands {
    pub commands: Vec<CustomCommand>,
}

fn commands_path() -> Result<PathBuf, Box<dyn std::error::Error>> {
    // 需求17（D9 甲）：问 `hub_home()`——显式设了 `JISHU_HUB_HOME` 照设的走，
    // 开发构建缺省落在 `~/.jishu-hub-dev`，不再自己拼用户主目录下的 `~/.jishu-hub`。
    let dir = crate::agent::manifest::hub_home();
    std::fs::create_dir_all(&dir)?;
    Ok(dir.join("commands.json"))
}

fn read_json<T: for<'de> Deserialize<'de>>(
    path: &PathBuf,
) -> Result<T, Box<dyn std::error::Error>> {
    let content = std::fs::read_to_string(path)?;
    Ok(serde_json::from_str(&content)?)
}

fn write_json<T: Serialize>(path: &Path, data: &T) -> Result<(), Box<dyn std::error::Error>> {
    let json = serde_json::to_string_pretty(data)?;
    crate::util::atomic_write(path, json.as_bytes())?;
    Ok(())
}

pub fn list_custom_commands() -> Result<Vec<CustomCommand>, Box<dyn std::error::Error>> {
    let path = commands_path()?;
    if !path.exists() {
        return Ok(Vec::new());
    }
    let data: Commands = read_json(&path)?;
    Ok(data.commands)
}

pub fn save_custom_command(cmd: CustomCommand) -> Result<(), Box<dyn std::error::Error>> {
    let path = commands_path()?;
    let mut data = if path.exists() {
        read_json::<Commands>(&path)?
    } else {
        Commands::default()
    };
    if let Some(idx) = data.commands.iter().position(|c| c.id == cmd.id) {
        data.commands[idx] = cmd;
    } else {
        data.commands.push(cmd);
    }
    write_json(&path, &data)
}

pub fn delete_custom_command(id: &str) -> Result<(), Box<dyn std::error::Error>> {
    let path = commands_path()?;
    if !path.exists() {
        return Ok(());
    }
    let mut data: Commands = read_json(&path)?;
    data.commands.retain(|c| c.id != id);
    write_json(&path, &data)
}

pub fn open_agent_terminal(
    project_path: &str,
    command: &str,
    window_id: Option<&str>,
) -> Result<u32, Box<dyn std::error::Error>> {
    open_in_terminal_raw(project_path, command, window_id)
}

pub fn open_in_terminal_with_command(
    project_path: &str,
    command: &str,
) -> Result<u32, Box<dyn std::error::Error>> {
    open_in_terminal_raw(project_path, command, None)
}

fn open_in_terminal_raw(
    project_path: &str,
    terminal_command: &str,
    window_id: Option<&str>,
) -> Result<u32, Box<dyn std::error::Error>> {
    crate::os_adapter::terminal::open_in_terminal_raw(project_path, terminal_command, window_id)
}
/// Run a command in a new terminal window. The terminal stays open after the command finishes.
pub fn run_in_terminal(
    command: &str,
    cwd: Option<&str>,
) -> Result<bool, Box<dyn std::error::Error>> {
    crate::os_adapter::terminal::run_in_terminal(command, cwd)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 需求17（03-实施计划 1.2）：自定义命令要问 `hub_home()`——显式设了
    /// `JISHU_HUB_HOME` 就落在那份数据目录里，不再自己拼用户主目录下的
    /// `~/.jishu-hub`（修复前返回真实 home 的路径，断言红）。
    #[test]
    fn commands_path_follows_jishu_hub_home() {
        let _guard = crate::agent::manifest::env_test_lock()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let tmp = tempfile::tempdir().unwrap();
        std::env::set_var("JISHU_HUB_HOME", tmp.path());
        let p = commands_path().unwrap();
        std::env::remove_var("JISHU_HUB_HOME");
        assert_eq!(
            p,
            tmp.path().join("commands.json"),
            "自定义命令清单要跟着 JISHU_HUB_HOME 走：{}",
            p.display()
        );
    }
}
