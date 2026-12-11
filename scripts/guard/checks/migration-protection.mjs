/**
 * 不可再生数据的迁移保护检查：档案库的版本号只能涨、迁移步骤只能追加、已发布的迁移永不修改。
 *
 * 防什么：这些库存的是用户亲手攒的内容，DROP 重建等于清空用户数据；版本号被改小或迁移步骤被删改，
 * 低版本用户升级时就会走错迁移路径、或在高版本库上重复执行已做过的迁移。
 *
 * 覆盖的库与机制（机制不一样的如实分写）：
 * 1. 任务档案库 `src-tauri/src/command_center/schema.rs`——版本号在 `SCHEMA_VERSION` 常量，
 *    逐级原地迁移在 `MIGRATION_STEPS`（版本 1..N 逐级，禁 DROP）。
 * 2. 聚合会话库 `src-tauri/src/session_handoff/store.rs`——同上，`PRAGMA user_version` + `MIGRATION_STEPS`，禁 DROP。
 * 3. 版本迁移框架 `src-tauri/src/migrations/`——注册表 append-only（已发布的迁移永不修改，新变更=追加新条目）；
 *    条目 id 记在各迁移模块里，基线记下 id 清单，少了或改了名就报。
 *
 * 判据：基线（`scripts/guard/baseline.json` 的 migrations 段）记每个库当前的版本号、迁移条数（框架另记条目 id）；
 * 现状比基线小 = 有人回退了版本或删了步骤，报违规；两个库的迁移 SQL 里出现 DROP 也直接报；
 * 步骤版本号不再是 1..N 连续也直接报。大于基线不报——那是正常的新版本，跑 `--update-baseline` 把基线抬上去。
 *
 * 哪些不查：记账类、可再生的库（用量、审批策略、渠道模型等）产品裁决是「版本不符 DROP 重建」，
 * 它们的版本号印在各自的建库 SQL 里，不走本检查；记忆文件（Markdown）没有版本机制，靠「只读兼容、
 * 永不重建」的读取纪律，机器判不了。这两类的机制差异如实记在约束登记表的备注里。
 */
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { stripComments } from "../lib.mjs";

/** 逐级原地迁移的两个库：键是登记用的短名，值是文件路径（仓库相对）。 */
const STEP_LIBS = [
  { key: "command_center/schema.rs", file: "src-tauri/src/command_center/schema.rs" },
  { key: "session_handoff/store.rs", file: "src-tauri/src/session_handoff/store.rs" },
];
const MIGRATIONS_DIR = "src-tauri/src/migrations";
const MIGRATIONS_KEY = "migrations";

/** 当前状态快照：每个库的版本号、迁移条数；框架的条目 id 清单。--update-baseline 把它写进基线。 */
export function snapshot(root) {
  const out = {};
  for (const lib of STEP_LIBS) {
    const { version, steps } = readStepLib(root, lib.file);
    out[lib.key] = { version, steps };
  }
  out[MIGRATIONS_KEY] = readRegistry(root);
  return out;
}

/** 读一个逐级迁移库：SCHEMA_VERSION 常量、MIGRATION_STEPS 的条数与每步的目标版本。 */
function readStepLib(root, rel) {
  const lines = readFileSync(path.join(root, rel), "utf8").split(/\r?\n/);
  const text = lines.join("\n");
  const version = Number(/SCHEMA_VERSION:\s*i64\s*=\s*(\d+)/.exec(text)?.[1]);
  const stepsDeclared = Number(/MIGRATION_STEPS:\s*\[\(i64,\s*&str,\s*&str\);\s*(\d+)\]/.exec(text)?.[1]);
  const stepVersions = [...text.matchAll(/\(\s*(\d+)\s*,\s*(?:CREATE_V\d+|MIGRATE_V\d+_TO_V\d+)\s*,/g)].map((m) => Number(m[1]));
  return { version, steps: stepsDeclared, stepVersions };
}

/** 迁移框架的注册表：条数 + 各条目的 id（id 在每个迁移模块里）。 */
function readRegistry(root) {
  const modRel = `${MIGRATIONS_DIR}/mod.rs`;
  const modText = readFileSync(path.join(root, modRel), "utf8");
  const slice = /const\s+MIGRATIONS:\s*&\[&Migration\]\s*=\s*&\[([\s\S]*?)\];/.exec(modText)?.[1] ?? "";
  const entries = [...slice.matchAll(/&([\w]+)::MIGRATION/g)].length;
  const ids = [];
  for (const name of readdirSync(path.join(root, MIGRATIONS_DIR))) {
    if (!name.endsWith(".rs") || name === "mod.rs") continue;
    const text = readFileSync(path.join(root, MIGRATIONS_DIR, name), "utf8");
    const m = /\bid:\s*"([\w.-]+)"/.exec(text);
    if (m) ids.push(m[1]);
  }
  return { entries, ids: ids.sort() };
}

export function run(root) {
  const findings = [];
  let baseline = {};
  try {
    baseline = JSON.parse(readFileSync(path.join(root, "scripts/guard/baseline.json"), "utf8")).migrations ?? {};
  } catch {
    // 基线还没生成（第一次跑）：各库都会报「基线里没有这个库」，--update-baseline 记一版就好
  }

  for (const lib of STEP_LIBS) {
    const rel = lib.file;
    const { version, stepsDeclared, stepVersions } = readStepLib(root, rel);
    const lines = readFileSync(path.join(root, rel), "utf8").split(/\r?\n/);
    const base = baseline[lib.key];
    if (!base) {
      findings.push({ file: rel, line: 1, message: "基线里没有这个库的版本号与迁移条数——跑 node scripts/guard/run.mjs --update-baseline 记一版", sig: `${lib.key}#missing-baseline` });
      continue;
    }
    if (!(version > 0)) {
      findings.push({ file: rel, line: lines.findIndex((l) => l.includes("SCHEMA_VERSION")) + 1, message: "读不到 SCHEMA_VERSION 常量——版本机制被动了要立刻查", sig: `${lib.key}#version` });
    } else if (version < base.version) {
      findings.push({ file: rel, line: lines.findIndex((l) => l.includes("SCHEMA_VERSION")) + 1, message: `库版本从基线的 ${base.version} 退到了 ${version}——版本号只能涨`, sig: `${lib.key}#version` });
    }
    const lineOfSteps = lines.findIndex((l) => l.includes("MIGRATION_STEPS")) + 1;
    if (stepsDeclared < base.steps) {
      findings.push({ file: rel, line: lineOfSteps, message: `迁移步骤从基线的 ${base.steps} 条减到 ${stepsDeclared} 条——步骤只能追加，不能删`, sig: `${lib.key}#steps` });
    }
    // 步骤版本号 1..N 连续：中间断一档 = 有人删了中间步骤或改了目标版本
    const expected = stepVersions.map((_, i) => i + 1);
    if (stepVersions.length && stepVersions.some((v, i) => v !== expected[i])) {
      findings.push({ file: rel, line: lineOfSteps, message: `迁移步骤的目标版本不是 1..${stepVersions.length} 连续（现在是 ${stepVersions.join(",")}）——步骤按级追加，中间不能断`, sig: `${lib.key}#sequence` });
    }
    // 禁 DROP：这两类库宁可停住也不能重建
    stripComments(lines, true).forEach((text, i) => {
      const m = /DROP\s+(?:TABLE|DATABASE)/i.exec(text);
      if (m) {
        findings.push({ file: rel, line: i + 1, message: `不可再生的库里出现「${m[0]}」——这些库禁止 DROP 重建`, sig: lineSig(rel, lines[i]) });
      }
    });
  }

  const reg = readRegistry(root);
  const regBase = baseline[MIGRATIONS_KEY];
  const modLine = (readFileSync(path.join(root, `${MIGRATIONS_DIR}/mod.rs`), "utf8").split(/\r?\n/)).findIndex((l) => l.includes("const MIGRATIONS")) + 1;
  if (!regBase) {
    findings.push({ file: `${MIGRATIONS_DIR}/mod.rs`, line: modLine, message: "基线里没有迁移框架的条目数与 id 清单——跑 node scripts/guard/run.mjs --update-baseline 记一版", sig: `${MIGRATIONS_KEY}#missing-baseline` });
  } else {
    if (reg.entries < regBase.entries) {
      findings.push({ file: `${MIGRATIONS_DIR}/mod.rs`, line: modLine, message: `迁移注册表从基线的 ${regBase.entries} 条减到 ${reg.entries} 条——append-only，已发布的迁移永不修改`, sig: `${MIGRATIONS_KEY}#entries` });
    }
    for (const id of regBase.ids ?? []) {
      if (!reg.ids.includes(id)) {
        findings.push({ file: `${MIGRATIONS_DIR}/mod.rs`, line: modLine, message: `已发布的迁移「${id}」不见了或被改名——append-only，已发布的迁移永不修改`, sig: `${MIGRATIONS_KEY}#id:${id}` });
      }
    }
  }
  return findings;
}
