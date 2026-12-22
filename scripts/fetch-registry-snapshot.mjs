#!/usr/bin/env node
/**
 * 取常用清单快照进安装包（v0.10.3 需求15；打包发版流程的一环，确认68）。
 *
 * 打包时（scripts/build.mjs 在 tauri build 之前调这里）从 jishu-registry 的
 * Gitee 入口取**当时**的一份常用清单（前 300，~100 KB），校验结构后写到
 * `third_party/registry/popular.json`——tauri.conf.json 的 resources 引用它，
 * 随安装包分发；机枢首次启动还没联网时市场用它兜底（三级回落的最后一级，
 * 运行时读取见 src-tauri/src/agent/registry_list.rs 的 snapshot_body）。
 *
 * 取不到（网络挂了 / 清单结构不对）直接退出码 1 终止打包——安装包必须带
 * 快照，宁可不打包也不出一份首开空市场的包。构建机要能访问
 * gitee.com（发版流程本来就要访问它）。
 *
 * 用法：node scripts/fetch-registry-snapshot.mjs [--out <路径>]
 *   --out 默认 third_party/registry/popular.json（tauri resources 引用的路径）。
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const outArgIdx = process.argv.indexOf("--out");
const OUT = outArgIdx !== -1 ? resolve(root, process.argv[outArgIdx + 1]) : resolve(root, "third_party", "registry", "popular.json");

/** 每次都从 raw 入口走、跟着跳转（不存跳转后的带签名地址——01 核查 4）。 */
const URL_GITEE =
  "https://gitee.com/wangzwa/jishu-registry/raw/master/lists/popular.json";
const URL_GITHUB =
  "https://raw.githubusercontent.com/wang5766171/jishu-registry/master/lists/popular.json";

/** 结构校验：meta.generatedAt 在、packages 是 ≤300 条且每条有 name——给机枢
 *  兜底的快照必须是契约形状（字段集见 jishu-registry 仓库 README）。 */
function validate(body) {
  let parsed;
  try {
    parsed = JSON.parse(body);
  } catch (e) {
    return `不是合法 JSON: ${e.message}`;
  }
  const packages = parsed?.packages;
  if (!Array.isArray(packages) || packages.length === 0) {
    return "packages 缺失或为空";
  }
  if (packages.length > 300) {
    return `常用清单超过 300 条（${packages.length}）——上游可能发了全量`;
  }
  if (!parsed?.meta?.generatedAt) {
    return "meta.generatedAt 缺失（机枢要拿它算「清单 N 天没更新」）";
  }
  const bad = packages.find((p) => !p?.name);
  if (bad !== undefined) {
    return "packages 里有条目没有 name 字段";
  }
  return null;
}

async function fetchFrom(url) {
  const res = await fetch(url, { redirect: "follow" });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }
  return res.text();
}

let lastError = null;
for (const [name, url] of [["Gitee", URL_GITEE], ["GitHub", URL_GITHUB]]) {
  try {
    console.log(`[registry-snapshot] 取常用清单（${name}）…`);
    const body = await fetchFrom(url);
    const problem = validate(body);
    if (problem) {
      throw new Error(`清单结构不对：${problem}`);
    }
    mkdirSync(dirname(OUT), { recursive: true });
    writeFileSync(OUT, body);
    const n = JSON.parse(body).packages.length;
    console.log(`[registry-snapshot] 快照已写 ${OUT}（${n} 条，generatedAt=${JSON.parse(body).meta.generatedAt}）`);
    process.exit(0);
  } catch (e) {
    lastError = e;
    console.error(`[registry-snapshot] ${name} 取清单失败：${e.message}`);
  }
}
console.error(`[registry-snapshot] FAILED：两个清单源都取不到，安装包不能没有快照——终止打包（${lastError?.message}）`);
process.exit(1);
