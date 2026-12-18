{{#locked}}【可用项目】（这个任务限定了项目范围：每个步骤只能选下面其中一个，project 原样填写路径）
{{/locked}}{{#unlocked}}【可用项目】（每个步骤选其中一个，project 原样填写下面的路径；清单里没有要用的目录时，可以直接填那个目录的完整路径）
{{/unlocked}}{{project_lines}}{{#capped}}（另有 {{omitted_count}} 个项目没有列出；要用别的目录直接写完整路径）
{{/capped}}{{#auto_register}}（清单里没有要用的目录时，可以直接填那个目录的完整路径：本机真实存在的目录会自动登记成项目）
{{/auto_register}}
