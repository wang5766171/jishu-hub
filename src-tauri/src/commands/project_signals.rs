//! 界面这一头接「项目可能变了」的信号（v0.10.2 需求9 批次02）。
//!
//! 启动时起线程看数据目录里的信号文件（通道在 `crate::project_signals`），命令行每追加一行就发界面事件
//! `projects-changed`——`app.tsx` 的那条监听
//! 收到后重读项目清单。载荷带 `path`（「这个路径的项目可能新登记了」）：界面清单里已经有同路径的项目就
//! 不重读（命令行往老项目里发话是常事）。指挥台方案自动登记发的同一事件不带路径，照旧重读
//! （`commands/command_center.rs`）。
use serde::Serialize;
use tauri::{AppHandle, Emitter};

use crate::project_signals::{ProjectSignal, PROJECTS_CHANGED};

/// 界面事件 [`PROJECTS_CHANGED`] 的载荷。字段都是 snake_case（跨端序列化）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub(crate) struct ProjectsChangedPayload {
    /// 可能新登记的那个项目（规范路径）；没有 = 不确定是哪个。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    /// 谁发的。
    pub source: &'static str,
}

/// 在 `.setup` 里调用一次。起不来（线程起不来）只记日志：命令行照样往文件里写，只是没人读。
pub(crate) fn setup(app: &AppHandle) {
    let handle = app.clone();
    let started = crate::project_signals::serve(move |signal| {
        if let Err(error) = handle.emit(PROJECTS_CHANGED, payload_of(&signal)) {
            log::warn!("[project-signals] 项目信号发不到界面：{error}");
        }
    });
    match started {
        Ok(()) => log::info!("[project-signals] 已开始收命令行的项目信号"),
        Err(error) => log::warn!("[project-signals] 没能开始收命令行的项目信号：{error}"),
    }
}

fn payload_of(signal: &ProjectSignal) -> ProjectsChangedPayload {
    match signal {
        ProjectSignal::ProjectsChanged { path } => ProjectsChangedPayload {
            path: path.clone(),
            source: "cli",
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn payload_is_path_and_source_in_snake_case() {
        let with_path = payload_of(&ProjectSignal::ProjectsChanged {
            path: Some("D:\\p".to_string()),
        });
        assert_eq!(
            serde_json::to_value(with_path).unwrap(),
            serde_json::json!({ "path": "D:\\p", "source": "cli" })
        );
        // 没有路径就不带这个键：界面读到「没带 path」= 不确定是哪个，一律重读
        let without_path = payload_of(&ProjectSignal::ProjectsChanged { path: None });
        assert_eq!(
            serde_json::to_value(without_path).unwrap(),
            serde_json::json!({ "source": "cli" })
        );
    }
}
