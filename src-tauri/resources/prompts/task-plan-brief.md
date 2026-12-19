【出方案的要求】
{{projects}}{{worktree}}{{split_rules}}【每一步怎么写】
{{plan_format}}{{#agent_unified}}agent 字段：这个任务是统一执行者，一律留空。
{{/agent_unified}}{{#agent_no_others}}agent 字段：除默认的之外，目前没有别的可用执行智能体，一律留空。
{{/agent_no_others}}{{#agent_others}}agent 字段：留空 = 用默认；只有用户明确要求换执行智能体的那一步才填，原样写这些 id 之一：{{others}}。
{{/agent_others}}
