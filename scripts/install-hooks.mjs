#!/usr/bin/env node
/**
 * 安装 git 钩子（`package.json` 的 `prepare` 钩子在 `npm install` / `npm ci` 时自动调它；也可以手动跑）。
 *
 * 钩子文件本身不进版本管理（`.git/` 目录不在仓库里），所以用这个脚本把仓库里的钩子装到本地：
 *   pre-push  →  scripts/pre-push.mjs（检查项见那个文件的头）
 * 钩子只是一行转发，真正的逻辑在 `scripts/` 里，随仓库走；换机器、重新克隆之后跑一次 `npm install` 就有了。
 *
 * 钩子装在哪：设了 `core.hooksPath` 就装到那里，没设就装到 `git rev-parse --git-path hooks` 给的目录
 * （工作树里跑，装到的是主仓库共用的那份）。钩子内容和仓库里的不一样就覆盖（以仓库为准）；`--uninstall` 删掉。
 *
 * 不是 git 仓库（从压缩包解出来构建）时什么都不做、退出码 0——装钩子是锦上添花，不该让安装依赖失败。
 *
 * 用法：node scripts/install-hooks.mjs [--uninstall]
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TAG = "[install-hooks]";

/** 钩子名 → 转发到哪个脚本。新增钩子在这里加一行；钩子正文永远只是一行转发。 */
const HOOKS = {
  "pre-push": "scripts/pre-push.mjs",
};

const hookText = (script) => `#!/bin/sh
# 由 scripts/install-hooks.mjs 生成，请勿手改；要改检查内容，改 ${script}。
exec node ${script} "$@"
`;

function git(args) {
  const r = spawnSync("git", args, { cwd: ROOT, encoding: "utf8", windowsHide: true });
  return r.status === 0 ? r.stdout.trim() : null;
}

function main() {
  const uninstall = process.argv.includes("--uninstall");
  const top = git(["rev-parse", "--show-toplevel"]);
  if (!top) {
    console.log(`${TAG} 这里不是 git 仓库，不装钩子。`);
    return 0;
  }
  const hooksPath = git(["config", "--get", "core.hooksPath"]);
  const dir = hooksPath ? path.resolve(ROOT, hooksPath) : git(["rev-parse", "--git-path", "hooks"]);
  if (!dir) {
    console.log(`${TAG} 找不到钩子目录，不装钩子。`);
    return 0;
  }
  mkdirSync(dir, { recursive: true });
  for (const [name, script] of Object.entries(HOOKS)) {
    const file = path.resolve(dir, name);
    const want = hookText(script);
    if (uninstall) {
      if (existsSync(file) && readFileSync(file, "utf8").includes("scripts/install-hooks.mjs")) {
        unlinkSync(file);
        console.log(`${TAG} 已删除 ${file}`);
      } else console.log(`${TAG} ${name} 不是本脚本装的（或不存在），没动它。`);
      continue;
    }
    const current = existsSync(file) ? readFileSync(file, "utf8") : null;
    if (current === null) {
      writeFileSync(file, want, { mode: 0o755 });
      console.log(`${TAG} 已装 ${file} → ${script}`);
    } else if (current.replace(/\r\n/g, "\n") === want) {
      console.log(`${TAG} ${name} 已是最新。`);
    } else if (current.includes("scripts/install-hooks.mjs")) {
      // 先写临时文件再改名：写的过程中有人触发钩子也不会读到半截
      const tmp = `${file}.tmp`;
      writeFileSync(tmp, want, { mode: 0o755 });
      renameSync(tmp, file);
      console.log(`${TAG} 已更新 ${file} → ${script}`);
    } else {
      // 不是本脚本写的钩子：不覆盖别人的东西，把该有的内容放在旁边，由人决定怎么合
      writeFileSync(`${file}.jishu`, want, { mode: 0o755 });
      console.log(`${TAG} ${file} 已存在且不是本脚本写的，没有覆盖；请把 ${file}.jishu 里的那一行并进去（exec node ${script} "$@"）。`);
    }
  }
  return 0;
}

process.exit(main());
