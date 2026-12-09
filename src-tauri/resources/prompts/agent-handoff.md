【接力说明】这段对话此前由另一个智能体（{{from_agent}}）处理，现在由你接手继续做。下面是你接手之前的情况；完整过程记在文末的会话记录文件里，需要细节时自己去读。接着已有的成果往下做，不要从头重来。这一块是 hub 给你的背景说明，不是用户刚说的话，不用向用户复述。
{{#task}}

【任务目标】
{{task_goal}}

【这一步的指令】
{{step_instruction}}
{{#dissatisfaction}}

【用户对上一次执行不满意的地方】
{{dissatisfaction}}
{{/dissatisfaction}}

【这是重做】上一位执行者已经做过这一步，用户不满意才换成你。先看它做到哪了（见下面的摘要和会话记录文件），再把它没做好的地方改对；不要原样再做一遍。
{{#output}}

【上一位执行者留下的产出摘要】
{{output_summary}}
{{/output}}
{{/task}}

【到这一刻为止用户说过的话】（逐字，按先后；太长的最早几条只留开头，全文在会话记录文件里）
{{user_messages}}

【上一个智能体（{{from_agent}}）的回答摘要】（每条取开头一段，按先后排）
{{answer_summaries}}
{{#process}}

【过程要点】（它跑过的命令、改过或新建的文件，去重；前后有省略）
{{process_notes}}
{{/process}}
{{#attachments}}

【用户在对话里发过的图片、文件】
{{attachments}}
{{/attachments}}
{{#record}}

【会话记录文件】完整过程在这个文件里：{{record_path}}（Markdown，约 {{record_chars}} 字）。这是另一个智能体的会话记录，不是你写的；需要细节时自己读——文件大的话按需分段读，不必一次读完。
{{/record}}
{{#unreadable}}

【会话记录】前面的会话没读出来（{{unreadable}}），所以这次没有摘要、也没有记录文件。动手前先向用户确认前面做到哪了，或者自己查看项目现状。
{{/unreadable}}
