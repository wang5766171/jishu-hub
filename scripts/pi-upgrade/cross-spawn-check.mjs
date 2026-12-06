// 上游 v1.8.0 把 cross-spawn 升到 7.1.2：Windows 上「command 里带着参数」会被当成一个整体命令、起不来。
// 这里在新运行时的依赖上实测这个机制本身（只读：只 require 运行时包里的 cross-spawn，起一个一闪就退的 node）：
//   ① command 里嵌参数（"node.exe -e 0"）、args 为空 → 应当失败（找不到这个文件）
//   ② command 和 args 分开 → 应当成功
//   ③ 带空格的路径加引号（"…\node.exe"）→ 看它认不认（hub 的用户里有人会把带空格的路径写进 command）
// 用法：node cross-spawn-check.mjs <pi-bundle 目录> [输出文件]
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";

const [bundle, outFile] = process.argv.slice(2);
if (!bundle) {
  console.error("用法：node cross-spawn-check.mjs <pi-bundle 目录> [输出文件]");
  process.exit(2);
}
const nodeExe = join(bundle, "bin", process.platform === "win32" ? "node.exe" : "node");
const spawnPath = resolve(bundle, "node_modules", "cross-spawn");
const version = JSON.parse(readFileSync(join(spawnPath, "package.json"), "utf8")).version;
const crossSpawn = createRequire(import.meta.url)(spawnPath);

function attempt(label, command, args) {
  try {
    const r = crossSpawn.sync(command, args, { stdio: "pipe", timeout: 15_000 });
    return { label, ok: r.status === 0, status: r.status, error: r.error ? `${r.error.code}` : null };
  } catch (e) {
    return { label, ok: false, error: String(e?.code || e?.message || e).slice(0, 80) };
  }
}
const rows = [
  attempt("① command 里嵌参数、args 为空", `${nodeExe} -e 0`, []),
  attempt("② command、args 分开", nodeExe, ["-e", "0"]),
  attempt("③ command 是带引号的路径", `"${nodeExe}"`, ["-e", "0"]),
];
const out = { "cross-spawn 版本": version, node: nodeExe, rows };
console.log(JSON.stringify(out, null, 1));
if (outFile) writeFileSync(outFile, JSON.stringify(out, null, 1), "utf8");
process.exit(rows[0].ok === false && rows[1].ok ? 0 : 1);
