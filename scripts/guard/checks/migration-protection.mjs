/**
 * 不可再生数据的迁移保护检查 + 可再生库的版本号纪律：
 * 档案库的版本号只能涨、迁移步骤只能追加、已发布的迁移永不修改；推荐库改了建表语句就必须抬版本号。
 *
 * 防什么：不可再生的库存的是用户亲手攒的内容，DROP 重建等于清空用户数据；版本号被改小或迁移步骤被删改，
 * 低版本用户升级时就会走错迁移路径、或在高版本库上重复执行已做过的迁移。可再生的推荐库走「版本不符
 * 就删表重建」——建表语句变了版本号不抬，已经升过的机器永远停在旧结构上，重建永不触发。
 *
 * 覆盖的库与机制（机制不一样的如实分写）：
 * 1. 任务档案库 `src-tauri/src/command_center/schema.rs`——版本号在 `SCHEMA_VERSION` 常量，
 *    逐级原地迁移在 `MIGRATION_STEPS`（版本 1..N 逐级，禁 DROP）。
 * 2. 聚合会话库 `src-tauri/src/session_handoff/store.rs`——同上，`PRAGMA user_version` + `MIGRATION_STEPS`，禁 DROP。
 * 3. 项目画像库 `src-tauri/src/agent/project_profile.rs`——同上（用户手工加、手工删的项目标签，
 *    不可再生），禁 DROP。
 * 4. 推荐库 `src-tauri/src/agent/equipment_db.rs`——可再生（版本不符删六张表重建，不写迁移）；
 *    基线记 `SCHEMA_VERSION` 与建表语句（`SCHEMA_SQL`）的签名：版本号退了、或建表语句变了版本号
 *    没抬，都报。
 * 5. 版本迁移框架 `src-tauri/src/migrations/`——注册表 append-only（已发布的迁移永不修改，新变更=追加新条目）；
 *    只护不可再生的迁移（搬用户数据的）；条目 id 记在各迁移模块里，基线记下 id 清单，少了或改了名就报。
 *
 * 判据：基线（`scripts/guard/baseline.json` 的 migrations 段）记每个库当前的版本号、迁移条数（框架另记条目 id）；
 * 现状比基线小 = 有人回退了版本或删了步骤，报违规；STEP_LIBS 的迁移 SQL 里出现 DROP 也直接报；
 * 步骤版本号不再是 1..N 连续也直接报。大于基线不报——那是正常的新版本，跑 `--update-baseline` 把基线抬上去。
 *
 * 哪些不查：其余可再生的记账库（用量、审批策略、渠道模型等）产品裁决是「版本不符 DROP 重建」且表结构
 * 很少动，暂不逐个记签名；记忆文件（Markdown）没有版本机制，靠「只读兼容、永不重建」的读取纪律，机器判不了。
 * 这两类的机制差异如实记在约束登记表的备注里。
 */
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { lineSig, stripComments } from "../lib.mjs";

/** 逐级原地迁移的库（不可再生，禁 DROP）：键是登记用的短名，值是文件路径（仓库相对）。 */
const STEP_LIBS = [
  { key: "command_center/schema.rs", file: "src-tauri/src/command_center/schema.rs" },
  { key: "session_handoff/store.rs", file: "src-tauri/src/session_handoff/store.rs" },
  { key: "agent/project_profile.rs", file: "src-tauri/src/agent/project_profile.rs" },
];
/** 版本不符就重建的可再生推荐库：建表语句变了必须抬版本号。 */
const EQUIPMENT_LIB = { key: "agent/equipment_db.rs", file: "src-tauri/src/agent/equipment_db.rs" };
const MIGRATIONS_DIR = "src-tauri/src/migrations";
const MIGRATIONS_KEY = "migrations";

/** 当前状态快照：每个库的版本号、迁移条数；框架的条目 id 清单；推荐库的建表签名。 */
export function snapshot(root) {
  const out = {};
  for (const lib of STEP_LIBS) {
    const { version, steps } = readStepLib(root, lib.file);
    out[lib.key] = { version, steps };
  }
  out[EQUIPMENT_LIB.key] = readEquipmentLib(root, EQUIPMENT_LIB.file);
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

/** 读推荐库：SCHEMA_VERSION 常量 + 建表语句（SCHEMA_SQL）的 sha256 签名。
 *  签名按换行归一（CRLF → LF）以后算：检出时 git 会按 autocrlf 改写换行，按原始字节算的话，
 *  同一份建表语句在新检出里会报「建表语句变了」（2026-12-19 在新工作树里误报过一次）。 */
function readEquipmentLib(root, rel) {
  const text = readFileSync(path.join(root, rel), "utf8").replace(/\r\n/g, "\n");
  const version = Number(/SCHEMA_VERSION:\s*i64\s*=\s*(\d+)/.exec(text)?.[1]);
  const schema = /SCHEMA_SQL:\s*&str\s*=\s*r#"([\s\S]*?)"#/.exec(text)?.[1];
  return { version, sig: schema === undefined ? undefined : createHash("sha256").update(schema).digest("hex") };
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
    // 禁 DROP：不可再生的库宁可停住也不能重建
    stripComments(lines, true).forEach((text, i) => {
      const m = /DROP\s+(?:TABLE|DATABASE)/i.exec(text);
      if (m) {
        findings.push({ file: rel, line: i + 1, message: `不可再生的库里出现「${m[0]}」——这些库禁止 DROP 重建`, sig: lineSig(rel, lines[i]) });
      }
    });
  }

  // 推荐库（可再生，版本不符删表重建）：建表语句变了版本号没抬，重建永远不触发——报。
  {
    const rel = EQUIPMENT_LIB.file;
    const current = readEquipmentLib(root, rel);
    const lines = readFileSync(path.join(root, rel), "utf8").split(/\r?\n/);
    const base = baseline[EQUIPMENT_LIB.key];
    const lineOfSchema = lines.findIndex((l) => l.includes("SCHEMA_SQL")) + 1;
    if (!base || base.sig === undefined) {
      findings.push({ file: rel, line: lineOfSchema || 1, message: "基线里没有推荐库的版本号与建表签名——跑 node scripts/guard/run.mjs --update-baseline 记一版", sig: `${EQUIPMENT_LIB.key}#missing-baseline` });
    } else if (!(current.version > 0) || current.sig === undefined) {
      findings.push({ file: rel, line: lineOfSchema || 1, message: "读不到推荐库的 SCHEMA_VERSION 或 SCHEMA_SQL——版本不符重建的机制被动了要立刻查", sig: `${EQUIPMENT_LIB.key}#version` });
    } else if (current.version < base.version) {
      findings.push({ file: rel, line: lines.findIndex((l) => l.includes("SCHEMA_VERSION")) + 1, message: `推荐库的版本号从基线的 ${base.version} 退到了 ${current.version}——版本号只能涨`, sig: `${EQUIPMENT_LIB.key}#version` });
    } else if (current.version === base.version && current.sig !== base.sig) {
      findings.push({ file: rel, line: lineOfSchema, message: "推荐库的建表语句变了、版本号没抬——版本不符就重建的库，改表必须抬 SCHEMA_VERSION，已经升过的机器才会重建到新结构", sig: `${EQUIPMENT_LIB.key}#schema-without-bump` });
    }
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
