【出方案的要求】
{{projects}}{{worktree}}{{split_rules}}{{recommendations}}【每一步怎么写】
{{plan_format}}{{#agent_no_others}}agent 字段：除默认的之外，目前没有别的可用执行智能体，一律留空。
{{/agent_no_others}}{{#agent_others}}agent 字段：由你自己配（顺序：你点名的 → 你以前说过的 → 按推荐 → 默认；默认是空着不写），原样写这些 id 之一：{{others}}。照用户点名或「以后都找谁」配的那几步写上 role（【执行者推荐】里的角色名）和 agent_source（"named" / "previous"）；按推荐配的写 agent_source: "recommended"。
{{/agent_others}}
