/**
 * 用户真实的配置文件——测试、变异检查都不该动它们。
 *
 * 清单和 src-tauri/src/agent/jishu_self/paths.rs 是同一个定位：智能体根目录取环境变量 JISHU_AGENT_DIR，没设就是 ~/.jishu-agent
 *（测试构建按缺省算、不看构建类型——和 cargo test 里没换临时 home 的用例落在同一份上）。
 * 指纹 = 修改时间 + 内容摘要：只算摘要、不把内容读出来给人看（这些文件里可能有口令）。
 * 原样重写一遍也算「动了」——代码被改坏的时候（变异检查就是故意改坏），这一遍「原样」就不一定是原样了。
 *
 * 用它的：scripts/mutation-check-rust.mjs（跑变异时盯着）、scripts/find-user-file-writers.mjs（找出是哪条测试在动）。
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const USER_FILES = (() => {
  const agentRoot = String(process.env.JISHU_AGENT_DIR || "").trim() || path.join(os.homedir(), ".jishu-agent");
  return [
    ["agent/settings.json", path.join(agentRoot, "agent", "settings.json")],
    ["agent/models.json", path.join(agentRoot, "agent", "models.json")],
    ["agent/mcp.json", path.join(agentRoot, "agent", "mcp.json")],
    ["~/.config/mcp/mcp.json", path.join(os.homedir(), ".config", "mcp", "mcp.json")],
  ];
})();

export function fingerprint(file) {
  try {
    const s = fs.statSync(file);
    return { mtime: s.mtimeMs, digest: `${s.size}:${createHash("sha256").update(fs.readFileSync(file)).digest("hex")}` };
  } catch {
    return { mtime: 0, digest: "<不存在>" };
  }
}

/** 每份文件此刻的指纹。 */
export function snapshotUserFiles() {
  return new Map(USER_FILES.map(([label, file]) => [label, fingerprint(file)]));
}

/** 和某一次快照比：动了的话返回是哪几份、内容变没变。 */
export function touchedUserFiles(before) {
  return USER_FILES.flatMap(([label, file]) => {
    const now = fingerprint(file);
    const was = before.get(label);
    if (now.mtime === was.mtime && now.digest === was.digest) return [];
    return [{ label, contentChanged: now.digest !== was.digest }];
  });
}

export const describeTouched = (touched) =>
  touched.map((t) => `${t.label}（${t.contentChanged ? "内容变了" : "内容没变，但被重写了一遍"}）`).join("、");
