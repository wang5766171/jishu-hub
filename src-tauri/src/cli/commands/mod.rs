pub mod acp;
pub mod agent;
pub mod agents;
pub mod doctor;
// v0.10.1 需求5：插件与技能检索（`jishu-cli equip search`）。
pub mod equip;
pub mod extensions;
pub mod mcp;
pub mod memory;
// v0.10.0 需求1：分层记忆（`jishu-cli memo`）——与上面的 `memory`（项目级 KV）不混用。
pub mod memo;
pub mod plugins;
// v0.10.1 需求5：项目标签（`jishu-cli project tags` / `project tags add`）。
pub mod project;
pub mod skill;
