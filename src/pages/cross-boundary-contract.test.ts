/**
 * 跨端契约对照测试（修复轮回归收口）：后端 struct 序列化字段名 ↔ 前端
 * TS 接口/消费点字段名必须逐字段一致。
 *
 * 来源教训：camelCase→snake_case 统一时后端改了 `has_update`、前端 14 处
 * 仍读 `hasUpdate`——tsc 管不到跨端、组件 mock 自洽骗过 vitest、CDP 自测
 * 没走到该路径，三道验证全漏（更新检测整链哑掉）。本测试从 Rust 源码
 * 提取 struct 字段名，与前端接口声明对锚——字段漂移在此变成红灯而非
 * 用户实测才发现。
 */
import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const repoRoot = join(__dirname, "..", "..");
const piindexRs = readFileSync(join(repoRoot, "src-tauri", "src", "agent", "piindex.rs"), "utf-8");
const registryListRs = readFileSync(join(repoRoot, "src-tauri", "src", "agent", "registry_list.rs"), "utf-8");
const marketPageTs = readFileSync(join(repoRoot, "src", "pages", "plugin-market.tsx"), "utf-8");
const updatesTs = readFileSync(join(repoRoot, "src", "pages", "plugin-market-updates.ts"), "utf-8");

/** 提取 Rust struct 的字段名（`pub name: Type,` → name）。 */
function rustStructFields(rs: string, struct: string): string[] {
  const m = rs.match(new RegExp(`pub struct ${struct} \\{([^}]*)\\}`));
  if (!m) throw new Error(`struct ${struct} not found in piindex.rs`);
  return [...m[1].matchAll(/^\s*pub (\w+):/gm)].map((x) => x[1]);
}

/** 提取前端 TS interface 的字段名。 */
function tsInterfaceFields(ts: string, iface: string): string[] {
  const m = ts.match(new RegExp(`interface ${iface} \\{([^}]*)\\}`));
  if (!m) throw new Error(`interface ${iface} not found`);
  return [...m[1].matchAll(/^\s*(\w+)[?]?:/gm)].map((x) => x[1]);
}

describe("跨端契约：piindex 更新状态字段（snake_case 冻结口径）", () => {
  it("ExtensionUpdateStatus：Rust ↔ TS 逐字段一致", () => {
    expect(tsInterfaceFields(updatesTs, "ExtensionUpdateStatus")).toEqual(
      rustStructFields(piindexRs, "ExtensionUpdateStatus"),
    );
  });

  it("SkillUpdateStatus：Rust ↔ TS 逐字段一致", () => {
    expect(tsInterfaceFields(updatesTs, "SkillUpdateStatus")).toEqual(
      rustStructFields(piindexRs, "SkillUpdateStatus"),
    );
  });

  it("PiindexEntry：Rust ↔ TS 逐字段一致", () => {
    expect(tsInterfaceFields(marketPageTs, "PiindexEntry")).toEqual(
      rustStructFields(piindexRs, "PiindexEntry"),
    );
  });

  it("RegistryListStatus：Rust ↔ TS 逐字段一致（需求15 清单状态，提示条数据源）", () => {
    expect(tsInterfaceFields(marketPageTs, "RegistryListStatusView")).toEqual(
      rustStructFields(registryListRs, "RegistryListStatus"),
    );
  });

  it("camelCase 旧键全仓无残留（hasUpdate/npmPackage/downloadTrend 等）", () => {
    const camelKeys = ["hasUpdate", "npmPackage", "installCommand", "githubUrl", "kindLabel", "detailUrl", "weeklyDownloads", "downloadTrend"];
    for (const key of camelKeys) {
      expect(marketPageTs, `plugin-market.tsx 不应再出现 ${key}`).not.toContain(key);
      expect(
        readFileSync(join(repoRoot, "src", "pages", "plugin-market-updates.ts"), "utf-8"),
        `plugin-market-updates.ts 不应再出现 ${key}`,
      ).not.toContain(key);
    }
  });

  it("批量更新报告字段：{updated, failed[{name, error}]}（前端消费点形状锚定）", () => {
    // 前端四处消费点的内联类型与后端 BatchUpdateReport 冻结形状一致。
    const m = piindexRs.match(/pub struct BatchUpdateReport \{([\s\S]*?)\n\}/);
    expect(m, "BatchUpdateReport 应存在于 piindex.rs").toBeTruthy();
    const fields = [...m![1].matchAll(/^\s*pub (\w+):/gm)].map((x) => x[1]).sort();
    expect(fields).toEqual(["failed", "updated"]);
    const failItem = rustStructFields(piindexRs, "BatchUpdateFailure").sort();
    expect(failItem).toEqual(["error", "name"]);
  });
});

// ── 任务指挥台（v0.10.0 需求2）─────────────────────────────────────────────
//
// 契约口径（features/command-center/types.ts 头部注释）：返回值字段一律
// snake_case，命令入参在 api.ts 里是 camelCase（Tauri 自动对应到 Rust 的
// snake_case 形参）。这里的失败 = 字段漂移 / 命令名漂移 / 入参名漂移，而不是
// 等用户在界面上看到一片空白。
const commandCenterModelRs = readFileSync(
  join(repoRoot, "src-tauri", "src", "command_center", "model.rs"),
  "utf-8",
);
// v0.10.1 需求4 L5：命令按领域分在 commands/command_center/*.rs 里（门面 command_center.rs 原样再导出，
// lib.rs 的注册路径不变）。契约守卫把门面和子文件拼起来读：命令函数、两个候选结构体在哪个文件里都读得到。
const commandCenterCommandsDir = join(repoRoot, "src-tauri", "src", "commands", "command_center");
const commandCenterCommandsRs = [
  join(repoRoot, "src-tauri", "src", "commands", "command_center.rs"),
  ...readdirSync(commandCenterCommandsDir)
    .filter((name) => name.endsWith(".rs"))
    .sort()
    .map((name) => join(commandCenterCommandsDir, name)),
]
  .map((file) => readFileSync(file, "utf-8"))
  .join("\n");
// v0.10.0 任务批次（原「需求3」）：批次（Batch）定义在 batches.rs——model.rs 不越过千行。
const commandCenterBatchesRs = readFileSync(
  join(repoRoot, "src-tauri", "src", "command_center", "batches.rs"),
  "utf-8",
);
const libRs = readFileSync(join(repoRoot, "src-tauri", "src", "lib.rs"), "utf-8");
const commandCenterTypesTs = readFileSync(
  join(repoRoot, "src", "features", "command-center", "types.ts"),
  "utf-8",
);
const commandCenterApiTs = readFileSync(
  join(repoRoot, "src", "features", "command-center", "api.ts"),
  "utf-8",
);

/** 从 `openIndex`（指向 `{`）起按花括号配平取出一段正文。注释里成对出现的花括号
 *  不影响配平——比 `[^}]*` 稳（后者会被注释里的第一个 `}` 截断）。 */
function balancedBody(source: string, openIndex: number): string {
  let depth = 0;
  for (let i = openIndex; i < source.length; i++) {
    const ch = source[i];
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return source.slice(openIndex + 1, i);
    }
  }
  throw new Error("花括号不配平");
}

/** 提取任意 Rust 源文件里某个 struct 的字段名（`pub struct` 与 `pub(crate) struct` 都认）。
 *  标了 `#[serde(skip…)]` 的字段不发给界面、不在契约里，不算进来（2026-12-10：`Task::plan_confirmed` 只给引擎自己看）。 */
function rustStructFieldsIn(rs: string, struct: string, file: string): string[] {
  const m = rs.match(new RegExp(`pub(?:\\(crate\\))? struct ${struct} \\{`));
  if (!m || m.index === undefined) throw new Error(`struct ${struct} not found in ${file}`);
  const body = balancedBody(rs, m.index + m[0].length - 1);
  const skipped = skippedOnTheWire(body);
  return [...body.matchAll(/^\s*pub (\w+):/gm)].map((x) => x[1]).filter((field) => !skipped.has(field));
}

/** 正文里标了 `#[serde(skip…)]` 的字段名。一个字段可以挂几条属性，其中一条写了 skip 就是不上线；
 *  属性和字段之间只隔着文档注释；写法照 serde 的认（`skip`、`skip_serializing`、`skip_deserializing`）。 */
function skippedOnTheWire(body: string): Set<string> {
  const out = new Set<string>();
  let skip = false;
  for (const line of body.split("\n")) {
    const attr = line.match(/^\s*#\[\s*serde\((.*)\)\]\s*$/);
    if (attr) {
      if (/(?:^|[\s(,])skip(?:_[a-z]+)?\b/.test(attr[1])) skip = true;
      continue;
    }
    const field = line.match(/^\s*pub (\w+):/);
    if (field) {
      if (skip) out.add(field[1]);
      skip = false;
      continue;
    }
    // 注释和空行不打断「属性 → 字段」的对应；别的行（嵌套的结构、括号）打断。
    if (!/^\s*(\/\/|$)/.test(line)) skip = false;
  }
  return out;
}

/** Rust struct 声明的正文（连同属性与注释），给要看 `#[serde(...)]` 的用例用。 */
function rustStructBodyIn(rs: string, struct: string, file: string): string {
  const m = rs.match(new RegExp(`pub(?:\\(crate\\))? struct ${struct} \\{`));
  if (!m || m.index === undefined) throw new Error(`struct ${struct} not found in ${file}`);
  return balancedBody(rs, m.index + m[0].length - 1);
}

/** 提取 TS interface 的字段名；认 `interface X extends Y {`。 */
function tsInterfaceFieldsExt(ts: string, iface: string): string[] {
  const m = ts.match(new RegExp(`interface ${iface}(?: extends \\w+)? \\{`));
  if (!m || m.index === undefined) throw new Error(`interface ${iface} not found`);
  const body = balancedBody(ts, m.index + m[0].length - 1);
  return [...body.matchAll(/^\s*(\w+)[?]?:/gm)].map((x) => x[1]);
}

const sortedFields = (xs: string[]) => [...xs].sort();

/** `snake_case` → `camelCase`（Tauri 命令入参的默认对应规则）。 */
const toCamel = (name: string) => name.replace(/_([a-z0-9])/g, (_m, c: string) => c.toUpperCase());

describe("跨端契约：任务指挥台返回值（Rust struct ↔ TS interface，snake_case 字段逐一对齐）", () => {
  // 形状完全一致的几个：Rust 与 TS 字段集合相等。
  const same: Array<[string, string]> = [
    ["Task", "CommandCenterTask"],
    ["TaskEvent", "TaskEvent"],
    ["TaskDetail", "TaskDetail"],
    ["DispatcherTurn", "DispatcherTurn"],
    ["StepInfo", "StepInfo"],
    // 主会话问「属于哪个任务」的答复（侧边任务面板，v0.10.0 需求2 装包后第九轮反馈）。
    ["LeadInfo", "LeadInfo"],
    // 侧边面板按步骤的执行者会话号打开别的步骤：简要清单的字段界面全都读到。
    ["StepBrief", "StepBrief"],
    // v0.10.0 评审轮：步骤与请求记录改成整份对齐（含租约 / 会话键这些界面不读的内部字段），
    // 新增 recent_progress、risk、escalated_reason、dispatcher_reason 一并守住。
    ["Step", "CommandCenterStep"],
    ["RequestRecord", "RequestRecord"],
    // 疑似卡住卡上的「最近进展」（评审 R3）。
    ["ProgressSnippet", "ProgressSnippet"],
  ];
  it.each(same)("Rust %s ↔ TS %s 字段集合一致", (rustStruct, tsInterface) => {
    expect(sortedFields(tsInterfaceFieldsExt(commandCenterTypesTs, tsInterface))).toEqual(
      sortedFields(rustStructFieldsIn(commandCenterModelRs, rustStruct, "model.rs")),
    );
  });

  // 不发给界面的字段不在契约里：标了 `#[serde(skip…)]` 的那几个不算（其余的照旧一个都不能少）。
  it("标了 serde(skip) 的字段不发给界面，不算进契约；没标的照旧算", () => {
    const sample = [
      "pub(crate) struct Sample {",
      "    /// 留着的那个",
      "    #[serde(default)]",
      "    pub kept: bool,",
      "    /// 只给引擎自己看的那个（说明可以好几行）",
      "    /// 第二行",
      "    #[serde(default)]",
      "    #[serde(skip)]",
      "    pub hidden: bool,",
      "    #[serde(skip_serializing, skip_deserializing)]",
      "    pub hidden_too: bool,",
      "    pub skipped_by_name: u8,", // 名字里带 skip、属性里没写：照旧算
      "    pub other: String,",
      "}",
    ].join("\n");
    expect(rustStructFieldsIn(sample, "Sample", "sample.rs")).toEqual(["kept", "skipped_by_name", "other"]);
  });

  // 命令层的两个候选结构体（项目 / 智能体）定义在 commands/command_center.rs。
  const commandLayerSame: Array<[string, string]> = [
    ["CommandCenterProject", "CommandCenterProject"],
    ["CommandCenterAgent", "CommandCenterAgent"],
  ];
  it.each(commandLayerSame)("Rust %s ↔ TS %s 字段集合一致（命令层候选数据）", (rustStruct, tsInterface) => {
    expect(sortedFields(tsInterfaceFieldsExt(commandCenterTypesTs, tsInterface))).toEqual(
      sortedFields(rustStructFieldsIn(commandCenterCommandsRs, rustStruct, "commands/command_center.rs")),
    );
  });

  // v0.10.0 任务批次（原「需求3」）：批次定义在 batches.rs。
  it.each([["Batch", "TaskBatch"]])("Rust %s ↔ TS %s 字段集合一致（批次）", (rustStruct, tsInterface) => {
    expect(sortedFields(tsInterfaceFieldsExt(commandCenterTypesTs, tsInterface))).toEqual(
      sortedFields(rustStructFieldsIn(commandCenterBatchesRs, rustStruct, "batches.rs")),
    );
  });

  // v0.10.3 需求19：自己建的任务分组（号 / 名字 / 建的时间，模型在 model.rs）。
  it.each([["TaskGroupInfo", "TaskGroupInfo"]])("Rust %s ↔ TS %s 字段集合一致（任务分组）", (rustStruct, tsInterface) => {
    expect(sortedFields(tsInterfaceFieldsExt(commandCenterTypesTs, tsInterface))).toEqual(
      sortedFields(rustStructFieldsIn(commandCenterModelRs, rustStruct, "model.rs")),
    );
  });

  // v0.10.2 需求15 六个跨端结构（评审修复 D25：字段一律 snake_case，上线时曾用 camelCase）。
  // 镜像类型逐字段对锚；ExecutionSettingsView 前端没有镜像接口（api.ts 内联返回形状），另锚。
  const commandCenterPlanRevisionsRs = readFileSync(
    join(repoRoot, "src-tauri", "src", "command_center", "plan_revisions.rs"),
    "utf-8",
  );
  const commandCenterD25: Array<[string, string, string, string]> = [
    ["model.rs", "LeadBusy", "model.rs", "LeadBusy"],
    ["model.rs", "TaskContextInfo", "model.rs", "TaskContextInfo"],
    ["plan_revisions.rs", "PlanSnapshotStep", "plan_revisions.rs", "PlanStep"],
    ["plan_revisions.rs", "PlanRevisionSummary", "plan_revisions.rs", "PlanRevisionSummary"],
    ["plan_revisions.rs", "ExecutionSettings", "plan_revisions.rs", "ExecutionSettingsSnapshot"],
  ];
  it.each(commandCenterD25)("Rust %s 的 %s ↔ TS %s 字段集合一致（需求15 D25 snake_case）", (rustFile, rustStruct, _tsFile, tsInterface) => {
    const rs = rustFile === "model.rs" ? commandCenterModelRs : commandCenterPlanRevisionsRs;
    expect(sortedFields(tsInterfaceFieldsExt(commandCenterTypesTs, tsInterface))).toEqual(
      sortedFields(rustStructFieldsIn(rs, rustStruct, rustFile)),
    );
  });

  it("ExecutionSettingsView：api.ts 内联返回形状与 Rust 字段一致（started / current）", () => {
    expect(rustStructFieldsIn(commandCenterPlanRevisionsRs, "ExecutionSettingsView", "plan_revisions.rs")).toEqual([
      "started",
      "current",
    ]);
    expect(commandCenterApiTs).toContain("started: ExecutionSettingsSnapshot | null; current: ExecutionSettingsSnapshot");
  });

  // 评审修复 D25：六个结构的旧 camelCase 读取面在消费文件里无残留（读取表达式逐个点名，
  // 不扫全词——同名词在命令入参 / 本地对象键里合法存在）。
  it("D25 旧 camelCase 读取面无残留（指挥台消费文件）", () => {
    const chip = readFileSync(join(repoRoot, "src", "features", "command-center", "components", "task-settings-chip.tsx"), "utf-8");
    expect(chip, "执行设置快照的 camelCase 读取").not.toMatch(/started\??\.(executor|dispatcher|autoRun|projectScope)[A-Za-z]*\b/);
    const revisions = readFileSync(join(repoRoot, "src", "features", "command-center", "components", "plan-revisions.tsx"), "utf-8");
    expect(revisions, "修订摘要时间的 camelCase 读取").not.toMatch(/\.createdAt\b/);
    const taskCtx = readFileSync(join(repoRoot, "src", "features", "chat-core", "use-task-session-context.ts"), "utf-8");
    expect(taskCtx, "任务会话上下文的 camelCase 读取").not.toMatch(/context\.isTaskSession\b/);
  });

  // v0.10.0 评审轮冻结契约里新增 / 改动的字段：两边都必须有，缺一个就是漂移。
  const frozen: Array<{ file: string; fileLabel: string; struct: string; ts: string; fields: string[] }> = [
    { file: commandCenterModelRs, fileLabel: "model.rs", struct: "TaskStatus", ts: "TaskStatus", fields: ["confirming"] },
    {
      file: commandCenterModelRs,
      fileLabel: "model.rs",
      struct: "TaskListItem",
      ts: "TaskListItem",
      fields: ["project_paths", "batch_count"],
    },
    { file: commandCenterModelRs, fileLabel: "model.rs", struct: "Step", ts: "CommandCenterStep", fields: ["recent_progress", "batch_no"] },
    {
      file: commandCenterModelRs,
      fileLabel: "model.rs",
      struct: "RequestRecord",
      ts: "RequestRecord",
      fields: ["risk", "escalated_reason", "dispatcher_reason"],
    },
    { file: commandCenterModelRs, fileLabel: "model.rs", struct: "Task", ts: "CommandCenterTask", fields: ["auto_run"] },
    // v0.10.1 需求4：执行者方式（统一 / 分步指定）记在任务上；侧边面板据此决定显不显示每一步的执行者。
    { file: commandCenterModelRs, fileLabel: "model.rs", struct: "Task", ts: "CommandCenterTask", fields: ["executor_mode"] },
    // v0.10.2 需求15 批次01：方案是任务名下的记录——任务上记当前是第几版、最近一次调整没成功；
    // 步骤上记自己指定的模型与「停下的说明」。Rust 侧由并行工作树补上，合并后这里应绿。
    { file: commandCenterModelRs, fileLabel: "model.rs", struct: "Task", ts: "CommandCenterTask", fields: ["plan_revision", "last_plan_issue"] },
    { file: commandCenterModelRs, fileLabel: "model.rs", struct: "Step", ts: "CommandCenterStep", fields: ["provider", "model", "stop_note"] },
    { file: commandCenterModelRs, fileLabel: "model.rs", struct: "StepInfo", ts: "StepInfo", fields: ["executor_mode"] },
    { file: commandCenterModelRs, fileLabel: "model.rs", struct: "LeadInfo", ts: "LeadInfo", fields: ["executor_mode"] },
    // 终审 Z-P1-4：面板点一步要带上这一步的执行智能体（步骤自己记的，或任务定格的那家）。
    { file: commandCenterModelRs, fileLabel: "model.rs", struct: "StepBrief", ts: "StepBrief", fields: ["session_id", "position", "batch_no", "agent_id"] },
    { file: commandCenterModelRs, fileLabel: "model.rs", struct: "StepInfo", ts: "StepInfo", fields: ["executor_agent_id"] },
    { file: commandCenterModelRs, fileLabel: "model.rs", struct: "LeadInfo", ts: "LeadInfo", fields: ["executor_agent_id"] },
    { file: commandCenterModelRs, fileLabel: "model.rs", struct: "TaskDetail", ts: "TaskDetail", fields: ["batches"] },
    { file: commandCenterBatchesRs, fileLabel: "batches.rs", struct: "Batch", ts: "TaskBatch", fields: ["task_id", "no", "instruction", "status", "created_at"] },
    { file: commandCenterCommandsRs, fileLabel: "commands/command_center.rs", struct: "CommandCenterProject", ts: "CommandCenterProject", fields: ["display_name"] },
    { file: commandCenterCommandsRs, fileLabel: "commands/command_center.rs", struct: "CommandCenterAgent", ts: "CommandCenterAgent", fields: ["usable", "unusable_reason", "builtin"] },
  ];
  it.each(frozen)(
    "$struct ↔ $ts 都含本轮新增字段 $fields",
    ({ file, fileLabel, struct, ts, fields }) => {
      const rustFields = struct === "TaskStatus"
        ? rustEnumVariants(file, struct, fileLabel)
        : rustStructFieldsIn(file, struct, fileLabel);
      const tsFields = ts === "TaskStatus" ? tsUnionValues(commandCenterTypesTs, ts) : allTsFields(ts);
      for (const field of fields) {
        expect(rustFields, `Rust ${struct}.${field}`).toContain(field);
        expect(tsFields, `TS ${ts}.${field}`).toContain(field);
      }
    },
  );

  /** TS 接口自己的字段；`TaskListItem` 继承自 `CommandCenterTask`，把父类字段并进来。 */
  function allTsFields(ts: string): string[] {
    const own = tsInterfaceFieldsExt(commandCenterTypesTs, ts);
    if (ts === "TaskListItem") return [...own, ...tsInterfaceFieldsExt(commandCenterTypesTs, "CommandCenterTask")];
    return own;
  }

  /** Rust 枚举的取值（`#[serde(rename_all = "snake_case")]` 之后的 snake_case 名）。 */
  function rustEnumVariants(rs: string, enumName: string, file: string): string[] {
    const m = rs.match(new RegExp(`pub enum ${enumName} \\{`));
    if (!m || m.index === undefined) throw new Error(`enum ${enumName} not found in ${file}`);
    const body = balancedBody(rs, m.index + m[0].length - 1).replace(/\/\/[^\n]*/g, "");
    return [...body.matchAll(/^\s*([A-Z]\w*)\s*,/gm)].map((x) =>
      x[1].replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase(),
    );
  }

  /** TS 字符串字面量联合类型的取值。 */
  function tsUnionValues(ts: string, name: string): string[] {
    const m = ts.match(new RegExp(`export type ${name} =([\\s\\S]*?);`));
    if (!m) throw new Error(`type ${name} not found`);
    return [...m[1].matchAll(/"([a-z_]+)"/g)].map((x) => x[1]);
  }

  it("任务状态取值：Rust 枚举 ↔ TS 联合类型一一对应（含「待确认方案」）", () => {
    expect(sortedFields(tsUnionValues(commandCenterTypesTs, "TaskStatus"))).toEqual(
      sortedFields(rustEnumVariants(commandCenterModelRs, "TaskStatus", "model.rs")),
    );
    expect(tsUnionValues(commandCenterTypesTs, "TaskStatus")).toContain("confirming");
  });

  // v0.10.2 需求15 批次01：步骤多一种「已暂缓」。Rust 侧由并行工作树补上，合并后这里应绿。
  it("步骤状态取值：Rust 枚举 ↔ TS 联合类型一一对应（含「已暂缓」）", () => {
    expect(sortedFields(tsUnionValues(commandCenterTypesTs, "StepStatus"))).toEqual(
      sortedFields(rustEnumVariants(commandCenterModelRs, "StepStatus", "model.rs")),
    );
    expect(tsUnionValues(commandCenterTypesTs, "StepStatus")).toContain("paused");
  });

  // v0.10.0 任务批次（原「需求3」）：分派者对话多了一轮「安排批次」——后端的种类常量与前端的种类联合、文案键表一一对应。
  it("分派者对话的种类：Rust 常量 ↔ TS 联合类型 ↔ 文案键表一一对应（含「安排批次」）", () => {
    // 种类常量在 `impl DispatcherTurn` 里（不在 struct 上）。
    const implBlock = commandCenterModelRs.match(/impl DispatcherTurn \{([\s\S]*?)\n\}/);
    expect(implBlock, "model.rs 应有 impl DispatcherTurn").toBeTruthy();
    const rustKinds = [...implBlock![1].matchAll(/pub const [A-Z_]+: &'static str = "([a-z_]+)";/g)].map((x) => x[1]);
    expect(sortedFields(tsUnionValues(commandCenterTypesTs, "DispatcherTurnKind"))).toEqual(sortedFields(rustKinds));
    expect(rustKinds).toContain("batch");
    const labelsSource = readFileSync(join(repoRoot, "src", "features", "command-center", "labels.ts"), "utf-8");
    const keyMap = labelsSource.match(
      /export const DISPATCHER_TURN_KIND_LABEL_KEY: Record<DispatcherTurnKind, string> = \{([\s\S]*?)\n\};/,
    );
    expect(keyMap, "labels.ts 应有 DISPATCHER_TURN_KIND_LABEL_KEY").toBeTruthy();
    const mapped = [...keyMap![1].matchAll(/^\s*([a-z_]+):/gm)].map((x) => x[1]);
    expect(sortedFields(mapped)).toEqual(sortedFields(rustKinds));
  });

  it("设置里没有「单轮执行时间上限」（看护只呈报不处置）：不再有 turn_timeout_secs", () => {
    expect(rustStructFieldsIn(commandCenterModelRs, "CcSettings", "model.rs")).not.toContain("turn_timeout_secs");
  });

  it("任务列表项是摊平的：Task 的字段 + 四个计数 + 涉及的项目 + 归档了没有在同一层", () => {
    // Rust：`#[serde(flatten)] task: Task` + `#[serde(flatten)] counters: TaskSummaryCounters` + `project_paths` + `batch_count`（任务批次）
    // + `archived`（v0.10.1 需求11：归档了没有；只在清单这一层，不在 Task 里）。
    const body = rustStructBodyIn(commandCenterModelRs, "TaskListItem", "model.rs");
    expect(body).toMatch(/#\[serde\(flatten\)\]\s*pub task: Task,/);
    expect(body).toMatch(/#\[serde\(flatten\)\]\s*pub counters: TaskSummaryCounters,/);
    expect(rustStructFieldsIn(commandCenterModelRs, "TaskListItem", "model.rs").sort()).toEqual([
      "archived",
      "batch_count",
      "counters",
      "group_id",
      "project_paths",
      "task",
    ]);
    // TS：`TaskListItem extends CommandCenterTask` 自己只多出四个计数、project_paths、batch_count、
    // archived 与 group_id（自己建的分组，需求19），与 Rust 一致。
    const counters = rustStructFieldsIn(commandCenterModelRs, "TaskSummaryCounters", "model.rs");
    expect(sortedFields(counters)).toEqual(["attention_steps", "completed_steps", "running_steps", "total_steps"]);
    expect(sortedFields(tsInterfaceFieldsExt(commandCenterTypesTs, "TaskListItem"))).toEqual(
      sortedFields([...counters, "project_paths", "batch_count", "archived", "group_id"]),
    );
    // 归档标记与分组号只在清单这一层：任务自己（Task）和计数里都没有它们，摊平后不会重名。
    const taskFields = rustStructFieldsIn(commandCenterModelRs, "Task", "model.rs");
    expect(taskFields).not.toContain("archived");
    expect(taskFields).not.toContain("group_id");
    expect(counters.filter((c) => taskFields.includes(c))).toEqual([]);
    expect(taskFields).not.toContain("project_paths");
  });
});

describe("跨端契约：任务指挥台的后端错误前缀（Rust 常量 ↔ 前端剥离的前缀）", () => {
  const labelsTs = readFileSync(join(repoRoot, "src", "features", "command-center", "labels.ts"), "utf-8");

  it("Rust 的四个错误前缀常量与前端 labels.ts 里要剥离的前缀逐个一致", () => {
    const rustPrefixes = [...commandCenterModelRs.matchAll(/pub const (ERR_TASK_\w+): &str = "([A-Z_]+:)";/g)].map(
      (m) => m[2],
    );
    expect(rustPrefixes.length).toBeGreaterThan(0);
    const m = labelsTs.match(/const ERROR_PREFIXES = \[([\s\S]*?)\] as const;/);
    expect(m, "labels.ts 应有 ERROR_PREFIXES").toBeTruthy();
    const tsPrefixes = [...m![1].matchAll(/"([A-Z_]+)"/g)].map((x) => `${x[1]}:`);
    expect(sortedFields(tsPrefixes)).toEqual(sortedFields(rustPrefixes));
    expect(tsPrefixes).toEqual(
      expect.arrayContaining([
        "TASK_NOT_CONFIRMABLE:",
        "TASK_NOT_FINISHED:",
        "TASK_DONE:",
        // v0.10.0 任务批次（原「需求3」）：任务还没走完就安排下一批。
        "TASK_NOT_SETTLED:",
      ]),
    );
  });
});

describe("跨端契约：任务指挥台命令（命令名 ↔ lib.rs 注册 ↔ api.ts 调用 ↔ 入参名）", () => {
  const rustCommands = [...commandCenterCommandsRs.matchAll(
    /#\[tauri::command\]\s*pub\(crate\) async fn (command_center_\w+)/g,
  )].map((m) => m[1]);
  const apiCommands = [...new Set(
    [...commandCenterApiTs.matchAll(/"(command_center_\w+)"/g)].map((m) => m[1]),
  )];

  it("Rust 命令清单（锚定，防止无意增删）", () => {
    expect([...rustCommands].sort()).toEqual([
      // v0.10.0 任务批次（原「需求3」）：任务走完后带着前面的结果再安排一轮（任务批次）。
      "command_center_add_batch",
      "command_center_advance_step",
      // v0.10.3 需求1：智能体标签——列表、加、改、删（管理页用，改动进数据集台账）。
      "command_center_agent_tag_add",
      "command_center_agent_tag_delete",
      "command_center_agent_tag_rename",
      "command_center_agent_tags",
      "command_center_agents",
      "command_center_answer_request",
      // v0.10.2 需求15 批次01：直接调整方案——在最后追加一步（不经过主智能体，点下去就完成）。
      "command_center_append_step",
      // v0.10.2 需求16：档案是不是被另一个机枢实例占着（指挥台顶部的提示条每 5 秒读一次）。
      "command_center_archive_held",
      // v0.10.0 公司实测反馈轮第 13 条：产物页签——各步骤会话里的工具调用。
      "command_center_artifacts",
      "command_center_attention_count",
      // v0.10.0 评审轮：入口跳转落到第一个需要你处理的任务（R4 ②）。
      "command_center_attention_tasks",
      "command_center_cancel_task",
      // v0.10.3 需求10：从这一步克隆出一步（项目、执行者、工作树、会话带过来，指令空）。
      "command_center_clone_step",
      // v0.10.3 需求19：任务分组——建分组（上限后端再拦）、删除分组（不删任务）。
      "command_center_create_group",
      "command_center_create_task",
      "command_center_delete_group",
      "command_center_delete_task",
      // v0.10.2 需求15 批次02：执行设置的「开启时 / 现在」两份（只读面板用）。
      "command_center_execution_settings",
      "command_center_get_task",
      // v0.10.2 需求15 批次01（「已暂缓」两命令按批次02 的契约一并登记，前端已按同一份契约调用）。
      "command_center_hold_step",
      // v0.10.2 需求15 批次01：在某一步后面插入一步（和别的步骤并行）。
      "command_center_insert_step",
      "command_center_interrupt_step",
      // v0.10.2 需求15 批次02：主会话忙不忙（只读；前端暂不调用，封装按契约备着）。
      "command_center_lead_busy",
      // v0.10.0 公司实测反馈轮装包后第二轮：右栏「会话」页签用常规会话页看分派者的会话。
      "command_center_lead_session",
      // v0.10.0 需求2 装包后第九轮反馈：会话页「任务」面板认得出任务的主会话（先问属于哪一步，不是再问这里）。
      "command_center_lead_task_for_session",
      // v0.10.0 需求2 装包后第八轮反馈第 3 条：发起页就是常规会话页，任务还没建时问分派者的会话在哪个目录。
      "command_center_lead_workspace",
      // v0.10.3 需求19：全部分组按建的先后（分组节、子菜单都按它画）。
      "command_center_list_groups",
      "command_center_list_tasks",
      // v0.10.2 需求15 批次01：上移 / 下移 / 挪到某一步后面。
      "command_center_move_step",
      // v0.10.2 需求15 批次01：某一版的完整方案（只读）。
      "command_center_plan_revision_plan",
      // v0.10.2 需求15 批次01：这个任务的历次方案（摘要，旧前新后）。
      "command_center_plan_revisions",
      // v0.10.0 需求2 装包后第七轮反馈第 2 条：界面接上跑到一半的出方案轮次时补那条「正在出方案」分隔线。
      "command_center_plan_turn_title",
      "command_center_projects",
      // v0.10.2 需求15 批次01（「已暂缓」两命令按批次02 的契约一并登记，前端已按同一份契约调用）。
      "command_center_release_step",
      // v0.10.2 需求15 批次01：删一步（原来依赖它的步骤改成依赖「它自己的依赖」）。
      "command_center_remove_step",
      // v0.10.3 需求20：右键「重命名」——只写名字这一列的命令。
      "command_center_rename_group",
      "command_center_rename_task",
      "command_center_replan_task",
      // v0.10.1 需求4：「没拿到方案」之后重试（出方案超时 / 人点了停止）。
      "command_center_retry_plan",
      "command_center_retry_step",
      // v0.10.3 需求19：任务放进 / 挪到 / 移出分组（一个任务只在一个分组里）。
      "command_center_set_step_agent",
      "command_center_set_task_group",
      "command_center_set_tier",
      "command_center_skip_step",
      "command_center_start_task",
      // v0.10.0 需求2 装包后第七轮反馈第 1 条：在会话里直接发起任务（默认值建任务，主智能体先对验收标准）。
      "command_center_start_task_from_conversation",
      "command_center_step_for_session",
      // v0.10.3 需求13 批次05：会话页待办面板只读看一步执行者的会话（步骤会话正文，Message[]）。
      "command_center_step_session_messages",
      // v0.10.2 需求15 批次04（D19）：这条会话是不是任务会话——主会话 / 步骤会话的访问权限按钮问它。
      "command_center_task_context",
      // v0.10.2 需求15 批次01：改一步还没开跑的内容（标题 / 内容 / 项目 / 执行者与模型 / 依赖）。
      "command_center_update_step",
    ]);
  });

  it("api.ts 调用的每个命令后端都有，且都注册进了 generate_handler!", () => {
    expect(sortedFields(apiCommands)).toEqual(sortedFields(rustCommands));
    for (const name of rustCommands) {
      expect(libRs, `${name} 应注册进 generate_handler!`).toContain(`commands::command_center::${name},`);
    }
  });

  /** 对象字面量的键（`{ taskId }` 简写也算）；字面量到第一个 `}` 为止。 */
  function literalFields(body: string): string[] {
    const end = body.indexOf("}");
    return body
      .slice(0, end)
      .split(",")
      .map((item) => item.trim())
      .filter((item) => item !== "")
      .map((item) => item.split(":")[0].trim());
  }

  /** api.ts 里某个命令的入参名（对象字面量的键；`{ taskId }` 简写也算）。入参经同文件的一个
   * 函数拼出来时（两个入口共用一份），读那个函数返回的对象字面量。 */
  function apiArgs(name: string): string[] {
    const at = commandCenterApiTs.indexOf(`"${name}"`);
    if (at < 0) throw new Error(`api.ts 没有调用 ${name}`);
    const rest = commandCenterApiTs.slice(at + name.length + 2);
    const viaHelper = rest.match(/^\s*,\s*(\w+)\(\w+\)/);
    if (viaHelper) {
      const fn = new RegExp(`function ${viaHelper[1]}\\([^)]*\\)\\s*\\{\\s*return\\s*\\{([\\s\\S]*?)\\n\\s*\\};`).exec(
        commandCenterApiTs,
      );
      if (!fn) throw new Error(`api.ts 里找不到入参构造函数 ${viaHelper[1]} 的返回对象`);
      return literalFields(fn[1]);
    }
    const open = rest.match(/^\s*,\s*\{/);
    if (!open) return [];
    const body = rest.slice(open[0].length);
    // 字面量开头先展开另一个入参构造函数的返回值（`{ ...createTaskArgs(input), firstMessage }`，装包后第八轮
    // 反馈第 3 条：从会话发起 = 表单那一份入参 + 第一句话）：被展开的键也算进来，和 Rust 的形参逐个对上。
    const spread = body.match(/^\s*\.\.\.(\w+)\(\w+\)\s*,?/);
    if (!spread) return literalFields(body);
    const fn = new RegExp(`function ${spread[1]}\\([^)]*\\)\\s*\\{\\s*return\\s*\\{([\\s\\S]*?)\\n\\s*\\};`).exec(
      commandCenterApiTs,
    );
    if (!fn) throw new Error(`api.ts 里找不到入参构造函数 ${spread[1]} 的返回对象`);
    return [...literalFields(fn[1]), ...literalFields(body.slice(spread[0].length))];
  }

  /** Rust 命令的业务形参名（去掉框架注入的 app / cc），转成 camelCase。 */
  function rustArgs(name: string): string[] {
    const m = commandCenterCommandsRs.match(new RegExp(`fn ${name}\\(([\\s\\S]*?)\\)\\s*->`));
    if (!m) throw new Error(`Rust 里找不到命令 ${name}`);
    return [...m[1].matchAll(/^\s*(\w+):/gm)]
      .map((x) => x[1])
      .filter((param) => param !== "app" && param !== "cc")
      .map(toCamel);
  }

  it.each(rustCommands)("%s：api.ts 的入参名 = Rust 形参名的 camelCase", (name) => {
    expect(sortedFields(apiArgs(name))).toEqual(sortedFields(rustArgs(name)));
  });

  // 收口批二轮评审：会话里指挥台占的两种代码块语言，前端插件描述符与后端读写各是一个常量，
  // 此前只靠注释对齐——任何一边改了字，卡片就悄悄变回普通代码块。读两边源码钉住。
  it("指挥台占的代码块语言：前端插件描述符与后端常量逐字一致（jishu-action / jishu-plan）", () => {
    const talkRs = readFileSync(join(repoRoot, "src-tauri", "src", "command_center", "talk.rs"), "utf-8");
    const rustConst = (name: string) => {
      const m = new RegExp(`const ${name}: &str = "([^"]+)"`).exec(talkRs);
      if (!m) throw new Error(`talk.rs 里找不到常量 ${name}`);
      return m[1];
    };
    const tsConst = (file: string, name: string) => {
      const src = readFileSync(join(repoRoot, "src", "features", "session-kernel", "plugins", "builtin", file), "utf-8");
      const m = new RegExp(`export const ${name} = "([^"]+)"`).exec(src);
      if (!m) throw new Error(`${file} 里找不到常量 ${name}`);
      return m[1];
    };
    expect(tsConst("command-center-action-note.tsx", "ACTION_NOTE_LANGUAGE")).toBe(rustConst("ACTION_BLOCK_LANGUAGE"));
    expect(tsConst("command-center-plan-card.tsx", "PLAN_CARD_LANGUAGE")).toBe(rustConst("PLAN_CARD_LANGUAGE"));
  });

  // 装包后第七轮反馈第 2 条：出方案轮次开头那条「正在出方案」分隔线只在直播期间存在——后端发它用的阶段名、
  // 前端提交回合时按它去掉，两边各是一个常量。任何一边改了字，它就会作为一条消息留在列表里。
  it("出方案轮次开头的分隔线阶段名：后端常量与前端「只在直播期间留」的集合逐字一致（task_plan）", () => {
    const talkRs = readFileSync(join(repoRoot, "src-tauri", "src", "command_center", "talk.rs"), "utf-8");
    const tsSrc = readFileSync(join(repoRoot, "src", "features", "chat-core", "live-only-dividers.ts"), "utf-8");
    const rust = /const PLAN_TURN_PHASE: &str = "([^"]+)"/.exec(talkRs);
    const ts = /export const PLAN_TURN_DIVIDER_PHASE = "([^"]+)"/.exec(tsSrc);
    if (!rust || !ts) throw new Error("找不到分隔线阶段名常量");
    expect(ts![1]).toBe(rust![1]);
  });
});

// ── 归档与输入框状态命令（v0.10.1 需求11 / 需求10）──────────────────────────
//
// 这六条不走 command_center_ 前缀，上面那套对账的正则认不到它们：定义散在三个 Rust 文件、
// 调用散在三个前端文件。这里单独对账：Rust 清单（锚定）↔ 前端调用 ↔ lib.rs 注册——
// 改任何一边的命令名不跟，这边红。
describe("跨端契约：归档与输入框状态命令（archive_set_* / composer_*）", () => {
  const tasksRs = readFileSync(
    join(repoRoot, "src-tauri", "src", "commands", "command_center", "tasks.rs"),
    "utf-8",
  );
  const sessionsRs = readFileSync(join(repoRoot, "src-tauri", "src", "commands", "sessions.rs"), "utf-8");
  const composerRs = readFileSync(join(repoRoot, "src-tauri", "src", "composer_state.rs"), "utf-8");
  const chatPageTsx = readFileSync(join(repoRoot, "src", "pages", "chat-page.tsx"), "utf-8");
  const inputHistoryTs = readFileSync(join(repoRoot, "src", "lib", "input-history.ts"), "utf-8");

  /** 后端定义：#[tauri::command] 之下的函数名，按 archive_set_ / composer_ 前缀收。 */
  const rustCommands = [
    tasksRs,
    sessionsRs,
    composerRs,
  ].flatMap((rs) =>
    [...rs.matchAll(/#\[tauri::command\]\s*pub\(crate\) (?:async )fn ((?:archive_set|composer_)\w+)/g)].map((m) => m[1]),
  );

  /** 前端调用：三个文件里命令名字符串字面量。 */
  const feCommands = [
    commandCenterApiTs,
    chatPageTsx,
    inputHistoryTs,
  ].flatMap((ts) => [...ts.matchAll(/"((?:archive_set|composer_)\w+)"/g)].map((m) => m[1]));

  it("Rust 命令清单（锚定，防止无意增删）", () => {
    expect(sortedFields(rustCommands)).toEqual([
      "archive_set_sessions",
      "archive_set_tasks",
      "composer_draft_get",
      "composer_draft_set",
      "composer_history_get",
      "composer_history_push",
    ]);
  });

  it("前端调的每个命令后端都有，且都注册进了 generate_handler!", () => {
    expect(sortedFields([...new Set(feCommands)])).toEqual(sortedFields(rustCommands));
    for (const name of rustCommands) {
      expect(
        libRs.match(new RegExp(`(?:commands::command_center::|commands::sessions::|composer_state::)${name},`)),
        `${name} 应注册进 generate_handler!`,
      ).toBeTruthy();
    }
  });
});
