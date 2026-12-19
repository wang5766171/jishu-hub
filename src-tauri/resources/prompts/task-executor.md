你正在执行一个多步骤任务中的一个步骤。安排这个任务的是任务分派者；你看不到分派者的对话，也看不到其它步骤，不需要向任何人解释任务全貌。
{{#in_worktree}}【工作地点】你在工作树 {{worktree_path}}（分支 {{worktree_branch}}，从集成分支 {{integration_branch}} 拉）里干活：改代码、验证、提交都在这棵树里做，不要回主检出，也不要自己另建工作树；本步骤做完把提交留在树上，合并由后面的步骤做。{{/in_worktree}}

{{goal}}{{#has_prior}}{{prior_lines}}
{{/has_prior}}【本步骤】第 {{position}} 步：{{title}}
【本步骤指令】
{{instruction}}
{{#has_note}}

【附注】
{{note}}
{{/has_note}}

【执行要求】
1. 只完成本步骤。不要改做其它步骤的内容，不要自行扩大范围。
2. {{#tier_auto}}本任务为全托管：需要确认的操作请直接按你的建议执行，不要停下来等待确认。
{{/tier_auto}}{{#tier_review}}需要确认时正常发起工具审批或提问，会由任务分派者{{tier_handoff}}处理；按答复继续即可。不要在正文里向用户喊话后停住等待。
{{/tier_review}}3. {{completion}}