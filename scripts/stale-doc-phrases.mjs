/**
 * 作废说法登记表。
 *
 * 规则改了名字、条目被删、命令被退役之后，旧说法常留在别的文档和注释里（同一条规则在多处复述）。
 * 这里登记旧写法，`scripts/check-stale-doc-phrases.mjs` 在文档和代码注释里见到就报出来，并指出现在的规则在哪。
 *
 * **每改一条规则，就把它的旧说法登记进来——这是改规则的最后一步。** 只登记「以前是正式说法、现在不是了」的；
 * 从来没当过规则的说法不登记。每条写清：
 *   id        编号，只追加、不改、不复用
 *   pattern   旧写法的正则。尽量带上引号或前后文，别误伤正常用语
 *   rule      现行规则，一句话，指向唯一出处（文档引用写成「文件「§章号 章标题」」，章节号变了这条也要跟着改）
 *   reason    为什么作废
 *   scope     在哪里查（可选）：不写 = 文档和代码注释都查；`docs` = 只查文档；`code` = 只查代码注释
 *   files     只在这些文件里查（可选，glob）；不写 = 全部
 *   allow     这些文件里不查（可选，glob），每条都要在 `allowReason` 里写明为什么
 *
 * 历史记录（改动记录、恢复脚本、决策记录）保留当时的写法，不查，清单在检查脚本里。
 */
export const STALE_PHRASES = [
  // ─── 一、章节改了名（旧章节名 → 现文章节）──────────────────────────────────────────
  {
    id: "章节名-硬边界规则",
    pattern: /[「“"]硬边界规则[」”"]/,
    rule: "DEVELOP_READ.MD「§5.2 差异表达的唯一通道」",
    reason: "章节重组时改名，现在没有叫这个名字的章节",
  },
  {
    id: "章节名-会话系统与数据持久化原则",
    pattern: /[「“"]会话系统与数据持久化原则[」”"]/,
    rule: "DEVELOP_READ.MD「§13 数据持久化」",
    reason: "章节重组时改名",
  },
  {
    id: "章节名-代码组织与文件规模约束",
    pattern: /[「“"]代码组织与文件规模约束[」”"]/,
    rule: "DEVELOP_READ.MD「§14.3 文件规模」",
    reason: "章节重组时改名",
  },
  {
    id: "章节名-硬边界追加",
    pattern: /[「“"]硬边界追加[」”"]/,
    rule: "DEVELOP_READ.MD「§7.5 注入与标记的硬边界」",
    reason: "章节重组时改名",
  },
  {
    id: "章节名-工具插件与会话注入",
    pattern: /[「“"]工具插件与会话注入[」”"]/,
    rule: "DEVELOP_READ.MD「§7.5 注入与标记的硬边界」",
    reason: "章节重组时改名",
  },
  {
    id: "章节名-会话能力插件",
    pattern: /[「“"]会话能力插件[」”"]/,
    rule: "DEVELOP_READ.MD「§8 会话内核（前端微内核）」",
    reason: "章节重组时改名",
  },
  {
    id: "章节名-会话内核纪律",
    pattern: /[「“"]会话内核纪律[」”"]/,
    rule: "DEVELOP_READ.MD「§8.4 内核纪律」",
    reason: "章节重组时改名",
  },
  {
    id: "章节名-dev日志中心",
    pattern: /[「“"]dev\s*日志中心[」”"]/,
    rule: "DEVELOP_READ.MD「§11 日志中心」",
    reason: "章节重组时改名",
  },
  {
    id: "章节名-跨平台OS适配",
    pattern: /[「“"]跨平台\s*OS\s*适配[」”"]/,
    rule: "DEVELOP_READ.MD「§14.1 Rust」（平台分支的收口写在这一节）",
    reason: "不再有独立章节",
  },
  {
    id: "章节名-任务系统",
    pattern: /[「“"]任务系统[」”"](?!（)/,
    rule: "DEVELOP_READ.MD「§10 任务指挥台」",
    reason: "旧任务系统的实现已经删除，现在的是任务指挥台",
  },
  {
    id: "章节名-配置系统纪律",
    pattern: /[「“"]配置系统纪律[」”"]/,
    rule: "DEVELOP_READ.MD「§4 微内核核心机制」",
    reason: "章节重组时改名",
  },
  {
    id: "章节名-版本与验证纪律",
    pattern: /[「“"]版本与验证纪律[」”"]/,
    rule: "DEVELOP_READ.MD「§12.1 提交前验证门」",
    reason: "章节重组时改名",
  },

  // ─── 二、随旧任务实现一起删掉的命令和扩展 ─────────────────────────────────────────
  {
    id: "已删命令-旧任务命令族",
    pattern: /\b(?:orchestrator|task_launch|task_artifacts_list|task_get_no_ask|task_set_no_ask|task_plan)_[a-z0-9_]+/,
    rule: "这些命令已随旧任务实现删除；现在的是任务指挥台的命令，入口在 src-tauri/src/commands/command_center.rs，前端不得再调用旧命令名（守卫：src/pages/no-task-invoke-names.test.ts）",
    reason: "旧任务实现删除时命令一并删除",
    allow: ["src/pages/no-task-invoke-names.test.ts"],
    allowReason: "守卫用例本身要列出被禁的命令名族",
  },
  {
    id: "已删命令-conductor",
    pattern: /\bconductor_(?:sync_phase|load_task_state)\b|\bjishu-task-conductor\b/,
    rule: "三阶段任务流扩展已随旧任务实现删除；扩展调 hub 命令现在走统一的桥（src-tauri/src/pi_rpc_runtime/hub_invoke.rs）",
    reason: "旧任务实现删除时扩展一并删除",
    allow: ["src-tauri/src/extension_deploy.rs"],
    allowReason: "回收遗留扩展的那段逻辑，要写出被回收的文件名",
  },

  // ─── 三、代码注释不引用文档章节（漂移止血的回归闸）────────────────────────────────
  // 文档会改、章节号会变，代码里的理由不会。注释写「这里为什么这么写」的自足理由；
  // 要找规则去 DEVELOP_READ.MD，要找代码位置去 docs/knowledge 的代码锚点索引。
  {
    id: "代码注释-引用文档章节",
    pattern: /§\s*\d+(?:\.\d+)*|\bDEVELOP_READ\b/,
    rule: "注释写自足理由，不引用文档的章节号或章节名；守卫用例写「守卫名 + 一句判据」",
    reason: "文档章节一改，代码里的引用就对不上，也没有人会发现",
    scope: "code",
    files: ["src/**", "src-tauri/**", "scripts/**"],
    allow: ["scripts/check-doc-refs.mjs", "scripts/lib/doc-scan.mjs", "scripts/check-version.mjs"],
    allowReason:
      "前两个的头注释是在解释「章节引用怎么核对」，举的例子本身就是章节引用；check-version.mjs 是真的去读那份文档查版本追踪句，属于功能，不是引用",
  },

  // ─── 三之二、仓库里不引用需求、设计、测试清单这些仓库外的文档 ─────────────────
  // 那些文档不在仓库里，别人看不到；写编号和一句话场景，不写「见某文档第几节」。
  {
    id: "需求文档-中文数字章节号",
    pattern: /§\s*[一二三四五六七八九十百]+/,
    rule: "需求、设计、测试清单这些文档不在仓库里；写清「这条在验什么、为什么这么写」，不留章节出处",
    reason: "仓库里看不到那些文档，引用它们等于没写",
  },
  {
    id: "测试脚本-写需求出处",
    pattern: /需求\s*\d+|v\d+\.\d+\.\d+\s*需求|20\d\d-\d\d-\d\d|决策清单\s*D\d+|装包后第[一二三四五六七八九十]+轮|评审修复轮\s*R\d/,
    rule: "测试脚本只写它验什么、怎么验，不写它来自哪个需求、哪一轮反馈、哪一天、哪个决策；哪个需求需要哪些脚本，由需求那边登记",
    reason: "脚本里的出处没人跟着改，很快就和需求目录对不上",
    files: ["scripts/e2e/**"],
  },

  // ─── 四、已经作废的做法 ────────────────────────────────────────────────────────────
  {
    id: "提交时机-每次提交需当次许可",
    pattern: /每(?:一)?次提交都需要?用户当次明确允许/,
    rule: "提交时机以 agent-commit-guide.md 为准",
    reason: "这条要求已去掉",
  },
  {
    id: "提交时机-等用户亲测才提交",
    pattern: /改动实现后必须等用户亲测确认才提交/,
    rule: "提交时机以 agent-commit-guide.md 为准",
    reason: "这条要求已去掉",
  },
  {
    id: "目录-docs不进git",
    pattern: /docs\/?\s*[（(]?[^。\n]{0,12}不进\s*git/,
    rule: "docs/knowledge/ 进 git；不进 git 的是本地的需求与流程目录，见 .gitignore",
    reason: "docs 从指向仓库外的联接改成了仓库里的知识库目录",
  },
];
