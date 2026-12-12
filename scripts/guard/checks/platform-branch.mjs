/**
 * 平台分支收口检查：操作系统条件编译与写死 shell 名只允许出现在平台适配层（src-tauri/src/os_adapter/）。
 *
 * 防什么：业务层散落 cfg(target_os) 与写死的 shell 名，跨平台行为碎片化——每接一个新平台都要把所有
 * 散点找一遍，漏一处就是某个平台上静默跑错；收口在平台适配层之后，业务层只调它的统一接口。
 *
 * 怎么判：`src-tauri/src` 下 os_adapter/ 之外的非测试 .rs（跳过 cfg(test) 区），逐行看代码部分
 * （注释不算），一行只报先命中的一类：
 * - `cfg(target_os` → 操作系统条件编译；
 * - 否则 `powershell` / `/bin/(ba|z)sh` / `cmd.exe` → 写死 shell 名。
 *
 * 哪些不查：`src-tauri/src/os_adapter/` 整棵目录（平台适配层是这类写法的唯一合法住处，里面的写法
 * 是它的职责本身）；测试文件与 cfg(test) 区（守卫用例合法列举坏写法）；shell 名只认这几种字面写法，
 * 经常量、配置或适配器声明间接引用的不在本条口径内。
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { isRustTestFile, lineSig, rustTestRegions, stripComments, walkFiles } from "../lib.mjs";

const OS_ADAPTER_PREFIX = "src-tauri/src/os_adapter/";
const CFG_TARGET_OS = /cfg\(target_os/;
const SHELL_NAME = /powershell|\/bin\/(?:ba|z)?sh|cmd\.exe/;

export function run(root) {
  const findings = [];
  for (const rel of walkFiles(root, "src-tauri/src", [".rs"])) {
    if (rel.startsWith(OS_ADAPTER_PREFIX) || isRustTestFile(rel)) continue;
    const lines = readFileSync(path.join(root, rel), "utf8").split(/\r?\n/);
    const testRegions = rustTestRegions(lines);
    stripComments(lines, true).forEach((text, i) => {
      const line = i + 1;
      if (testRegions.some(([s, e]) => line >= s && line <= e)) return;
      if (CFG_TARGET_OS.test(text)) {
        findings.push({ file: rel, line, message: "os_adapter 之外的操作系统条件编译", sig: lineSig(rel, lines[i]) });
        return;
      }
      if (SHELL_NAME.test(text)) {
        findings.push({ file: rel, line, message: "os_adapter 之外写死 shell 名", sig: lineSig(rel, lines[i]) });
      }
    });
  }
  return findings;
}
