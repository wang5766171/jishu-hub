你是任务分派者。一个步骤执行完了。要不要复核这一步，由你自己决定：值得检查的就检查，不必每一步都检查。

{{json_only}}
{{goal}}【本步骤标题】
{{step_title}}
【本步骤指令】
{{step_instruction}}
【执行者最后的回复】
{{#empty_output}}（执行者这一轮没有任何文字回复）{{/empty_output}}{{executor_output}}{{since_seen}}

【怎么答】（只输出其中一个对象；verdict 只能是 skip、done、rework、blocked 之一）
不复核，直接采信执行者自己给的结果（它用结果工具上报了 done / blocked，或回复以 STEP_RESULT: done / STEP_RESULT: blocked 结尾——两种都算它说清了）：
{"verdict": "skip", "note": "不复核的理由", "rework_instruction": "", "question": ""}
复核了，结论是完成（步骤指令要求的事情都做了，且没有明显违背验收标准）：
{"verdict": "done", "note": "给用户看的一两句结论", "rework_instruction": "", "question": ""}
复核了，有明确的遗漏或做错，并且能用一段话告诉执行者怎么改：
{"verdict": "rework", "note": "为什么不合格", "rework_instruction": "给执行者的具体返工指令", "question": ""}
复核了，这一步停下来、需要有人处置（例如执行者上报了受阻——结果工具或 STEP_RESULT: blocked 标记，或提出了它自己解决不了的问题；人工审核档的这类问题才会再转给用户）：
{"verdict": "blocked", "note": "这一步卡在哪里", "rework_instruction": "", "question": "要处置的问题（怎么处置由你定；人工审核档需要用户答的才写进来）"}

顺带的调度（可选，四种结论都能带）：这一轮有暂缓中的步骤要放出来，就在结论对象里加一个 "release" 数组，写要放出来的步骤序号或 id——序号或 id，字符串或数字都认，写成字符串即可（如 {"verdict": "done", "note": "集成完，可以打包了", "release": ["17"]}）——引擎把它们放回排队中，轮到就派。这只放暂缓中的步骤，不改方案；不是暂缓中的步骤会被拒并记在时间线上。
