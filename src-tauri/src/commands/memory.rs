//! 插件基础能力命令面（v0.8.1 需求8 P1）：项目记忆 KV 的 GUI 读写入口。
//! CLI 侧同名能力在 cli/commands/memory.rs（插件脚本/智能体经 shell 消费）。
//!
//! v0.10.0 需求1 起本文件只管**旧 KV** 的 `memory_set` / `memory_get`。新的分层
//! 记忆文件命令面在同级的 commands/memory_files.rs（`memory_add` / `memory_read`
//! / `memory_list` / `memory_delete` / …）。原先这里的 `memory_list` /
//! `memory_delete`（KV）已移除：Tauri 命令名必须唯一，这两个名字归分层记忆；
//! 移除前前端已无调用方。KV 的 list / delete 能力仍在——`jishu-cli memory
//! list/delete` 与 MCP 内置工具 `hub_memory_*` 不经本文件的 IPC 命令。

use std::sync::Mutex;

use crate::{memory_store, AppState};

#[tauri::command]
pub(crate) fn memory_set(
    _state: tauri::State<'_, Mutex<AppState>>,
    project: String,
    key: String,
    value: String,
) -> Result<(), String> {
    memory_store::set(&project, &key, &value)
}

#[tauri::command]
pub(crate) fn memory_get(
    _state: tauri::State<'_, Mutex<AppState>>,
    project: String,
    key: String,
) -> Result<Option<String>, String> {
    memory_store::get(&project, &key)
}
