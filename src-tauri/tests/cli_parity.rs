/// CLI-IPC parity test: verifies that CLI subcommand files exist and contain
/// the expected handler functions for the current public CLI surface.
#[test]
fn cli_command_files_exist() {
    let manifest = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
    let commands_dir = manifest.join("src").join("cli").join("commands");

    let expected = [
        ("agent/chat.rs", "Chat command handler"),
        ("agent/run.rs", "Run command handler"),
        ("agent/model.rs", "Model command handler"),
        ("agents.rs", "Agents command handler"),
        ("doctor.rs", "Doctor command handler"),
        ("acp.rs", "ACP command handler"),
        // v0.8.1 需求4/8（M0-b 接线回归锚点——孤儿模块事故复发即挂）。
        ("plugins.rs", "Plugins command handler"),
        ("memory.rs", "Memory command handler"),
        // v0.10.0 需求1（memo：分层记忆，接线回归锚点）。
        ("memo.rs", "Memo command handler"),
        // v0.9.0 需求1（mcp，补锁）/ 需求20（skill）。
        ("mcp.rs", "MCP command handler"),
        ("skill.rs", "Skill command handler"),
        // 补齐清单：extensions / equip / project 已在 cli/runtime.rs 分派，此前漏列。
        ("extensions.rs", "Extensions command handler"),
        ("equip.rs", "Equip command handler"),
        ("project.rs", "Project command handler"),
    ];

    for (file, _desc) in &expected {
        let path = commands_dir.join(file);
        assert!(path.exists(), "CLI command file missing: {file}");
    }
}

#[test]
fn cli_args_define_all_public_subcommands() {
    let manifest = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
    let args_path = manifest.join("src").join("cli").join("args.rs");
    let content = std::fs::read_to_string(&args_path).unwrap();

    let expected_variants = [
        "Agents",
        "Chat",
        "Doctor",
        "Run",
        "Model",
        "Acp",
        "Plugins",
        "Extensions",
        "Memory",
        "Memo",
        "Mcp",
        "Skill",
        "Equip",
        "Project",
    ];

    // 按枚举变体边界匹配（`\n    <变体> {`）。裸 `contains` 对 "Memo" 是空检查：
    // 它是 "Memory" 的前缀，memo 变体删掉了也照样通过。
    for variant in &expected_variants {
        let declaration = format!("\n    {variant} {{");
        assert!(
            content.contains(&declaration),
            "Commands enum missing variant: {variant}"
        );
    }
    assert_eq!(
        content.matches("\n    Memo {").count(),
        1,
        "Memo 变体应只在 Commands 枚举里声明一次"
    );

    assert!(
        !content.contains("AgentBridge"),
        "temporary AgentBridge must not be part of the public CLI surface"
    );
}

/// 每个公开子命令在 runtime 里都有分发臂（孤儿模块守卫：args 里加了变体、
/// runtime 忘了接线，命令解析得出来却跑不到）。
#[test]
fn cli_runtime_dispatches_every_public_subcommand() {
    let manifest = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
    let runtime =
        std::fs::read_to_string(manifest.join("src").join("cli").join("runtime.rs")).unwrap();

    for variant in [
        "Agents",
        "Chat",
        "Doctor",
        "Run",
        "Model",
        "Acp",
        "Plugins",
        "Extensions",
        "Memory",
        "Memo",
        "Mcp",
        "Skill",
        "Equip",
        "Project",
    ] {
        let arm = format!("Commands::{variant} {{");
        assert!(
            runtime.contains(&arm),
            "cli/runtime.rs has no dispatch arm for Commands::{variant}"
        );
    }
}
