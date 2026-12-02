//! 任务指挥台——执行者请求的裁决写法（v0.10.0 需求2；v0.10.0 任务批次（原「需求3」） 实施时为了让
//! `model.rs` 不越过千行，从那里原样搬出，逻辑一字未改）。
//!
//! 分派者的建议与用户的答复都用这一种写法，答复执行者时按它换算。

use super::model::truncate_chars;

/// 一个裁决：`approve` / `deny` / `option:<id>` / `text:<内容>`。分派者的建议
/// 与用户的答复都用这一种写法，答复执行者时按它换算。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Decision {
    raw: String,
}

impl Decision {
    /// 宽松识别：大小写不敏感，`approved` / `allowed` / `denied` / `reject` 也认。
    pub fn parse(raw: &str) -> Option<Decision> {
        let raw = raw.trim();
        if raw.is_empty() {
            return None;
        }
        let (head, tail) = match raw.split_once(':') {
            Some((head, tail)) => (head.trim().to_lowercase(), tail.trim().to_string()),
            None => (raw.to_lowercase(), String::new()),
        };
        let normalized = match head.as_str() {
            "approve" | "approved" | "allow" | "allowed" | "yes" => "approve".to_string(),
            "deny" | "denied" | "reject" | "rejected" | "no" => "deny".to_string(),
            "option" if !tail.is_empty() => format!("option:{tail}"),
            "text" if !tail.is_empty() => format!("text:{tail}"),
            _ => return None,
        };
        Some(Decision { raw: normalized })
    }

    /// 不识别也照样收下：当自由答复处理（分派者的建议可能是整句话）。
    pub fn lenient(raw: &str) -> Decision {
        Decision::parse(raw).unwrap_or_else(|| Decision {
            raw: format!("text:{}", raw.trim()),
        })
    }

    pub fn approve() -> Decision {
        Decision {
            raw: "approve".to_string(),
        }
    }

    pub fn deny() -> Decision {
        Decision {
            raw: "deny".to_string(),
        }
    }

    pub fn option(id: &str) -> Decision {
        Decision {
            raw: format!("option:{}", id.trim()),
        }
    }

    pub fn text(text: &str) -> Decision {
        Decision {
            raw: format!("text:{}", text.trim()),
        }
    }

    pub fn as_str(&self) -> &str {
        &self.raw
    }

    pub fn is_approve(&self) -> bool {
        self.raw == "approve"
    }

    pub fn is_deny(&self) -> bool {
        self.raw == "deny"
    }

    pub fn option_id(&self) -> Option<&str> {
        self.raw.strip_prefix("option:").filter(|s| !s.is_empty())
    }

    pub fn free_text(&self) -> Option<&str> {
        self.raw.strip_prefix("text:").filter(|s| !s.is_empty())
    }

    /// 给人看的答复。
    pub fn label(&self) -> String {
        if self.is_approve() {
            return "允许".to_string();
        }
        if self.is_deny() {
            return "拒绝".to_string();
        }
        if let Some(id) = self.option_id() {
            return format!("选择「{id}」");
        }
        self.free_text()
            .map(|t| format!("自由答复：{}", truncate_chars(t, 200)))
            .unwrap_or_else(|| self.raw.clone())
    }
}
