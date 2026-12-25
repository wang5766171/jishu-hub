{{#project_locked}}步骤「{{id}}」的项目「{{name}}」不在可用项目清单里：这个任务限定了项目范围，请从清单里选{{/project_locked}}
{{#project_open}}步骤「{{id}}」的项目「{{name}}」不在可用项目清单里，也不是本机存在的目录：请从清单里选，或填一个真实存在的目录的完整路径{{/project_open}}
{{#session_cycle}}步骤「{{id}}」的 session「{{raw}}」形成了循环（A 沿用 B、B 又沿用 A），改成一个写真正的源头{{/session_cycle}}
{{#session_kept_no_session}}{{target_label}}要沿用的步骤「{{raw}}」还没有会话（还没开跑过一轮），不能被沿用：把它写进这一步的 depends_on 接在它后面，这一步自己开新会话（session 写 "new" 或不写）{{/session_kept_no_session}}
{{#session_new_step}}{{target_label}}要沿用的步骤「{{raw}}」是新步骤，还没有自己的会话，不能被沿用：把它写进这一步的 depends_on 接在它后面，这一步自己开新会话（session 写 "new" 或不写）{{/session_new_step}}
{{#session_no_position}}{{target_label}}写的 session「{{raw}}」：任务里没有第 {{position}} 步{{/session_no_position}}
{{#session_unknown}}{{target_label}}的 session「{{raw}}」认不出：写那一步的显示序号（如 3）、本方案里存在的步骤 id（如 "s2"）、任务里那一步的方案 id 或完整 id（如 "b2-s3" / "任务id-b2-s3"），或写 "new" 开新会话{{/session_unknown}}
{{#inherit_no_session}}{{target_label}}要沿用的{{source_label}}还没有会话（还没开跑过一轮），不能沿用：把它写进这一步的 depends_on 接在它后面，这一步自己开新会话（session 写 "new" 或不写）{{/inherit_no_session}}
{{#inherit_project}}{{target_label}}（项目：{{target_project}}）和要沿用的{{source_label}}（项目：{{source_project}}）不是同一个项目，不能沿用它的会话：换成同项目的那一步做源头，或这一步自己开新会话（session 写 "new" 或不写）{{/inherit_project}}
{{#inherit_agent}}{{target_label}}（执行者：{{target_agent}}）和要沿用的{{source_label}}（执行者：{{source_agent}}）不是同一个执行者，不能沿用它的会话：把这一步的 agent 改成和它一致，或这一步自己开新会话（session 写 "new" 或不写）{{/inherit_agent}}
{{#inherit_running}}{{target_label}}要沿用的{{source_label}}还在跑，等它停下来才能开始：把它写进这一步的 depends_on 等它完成，或这一步自己开新会话（session 写 "new" 或不写）{{/inherit_running}}
{{#inherit_status}}{{target_label}}要沿用的{{source_label}}现在是「{{status}}」，不能沿用它的会话：换成已开跑过的那一步做源头，或这一步自己开新会话（session 写 "new" 或不写）{{/inherit_status}}
{{#session_same_no_deps}}步骤「{{a}}」和「{{b}}」沿用的是同一个会话，但它们之间没有先后依赖：同一个会话同一时间只能有一轮，给它们加上依赖（或让其中一个新开会话）{{/session_same_no_deps}}
