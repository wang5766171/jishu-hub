{{#in_main}}Worktree 模式已开。你现在在项目主目录 {{dir}}（分支 {{branch}}），还没有建工作树。要改文件之前，先{{#tool}}用工作树工具（jishu_worktree）建一棵并进入{{/tool}}{{#cli}}在 {{root}} 下自己建一棵（git worktree add，目录名 wt-{{short}}-<序号>，分支同名，从 {{branch}} 拉）再进去{{/cli}}；能并行的活可以派子代理、各占一棵树；做完合回 {{branch}}。{{/in_main}}
{{#in_tree}}Worktree 模式已开。你现在在工作树 {{dir}}（分支 {{branch}}{{#has_base}}，从 {{base}} 拉{{/has_base}}）。要换一棵{{#tool}}用工作树工具（jishu_worktree）{{/tool}}{{#cli}}用你自己的命令行（git worktree add，树放在 {{root}} 下）{{/cli}}；能并行的活可以派子代理、各占一棵树；做完合回 {{merge_back}}。{{/in_tree}}
{{#switching}}（换树已记下：这一句还在原来的目录里，下一回合起在工作树 {{next}}。）{{/switching}}
