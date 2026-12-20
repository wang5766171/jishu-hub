/**
 * 正在测的这个实例的两份目录：机枢数据目录、智能体目录。
 *
 * 开发构建缺省用自己的 ~/.jishu-hub-dev、~/.jishu-agent-dev；正式构建用 ~/.jishu-hub、~/.jishu-agent
 *（引擎、会话文件、扩展、模型配置都在智能体目录下）。哪一个是开发构建：
 * - 附着以后按页面地址认（开发地址 localhost:<端口> ↔ 打包地址 tauri.localhost；lib-pw 的 open 附着时记下）；
 * - 没附着过（比如停实例的脚本）按可执行文件认——构建目录下 debug/ 里的那一个是开发构建。
 * 实例另指了目录的（restart-dev.mjs --hub-home / --agent-home，或者应用自己的环境变量），运行器这边
 * 带环境变量 JISHU_E2E_HUB_HOME / JISHU_E2E_AGENT_HOME 告诉它；会话文件根目录另指过的照旧用
 * JISHU_AGENT_SESSIONS_DIR。
 *
 * 测试脚本里不要自己拼 ~/.jishu-hub、~/.jishu-agent：实例用哪一份只有这里知道。
 */
import os from "node:os";
import path from "node:path";

/** 附着以后记下的：这个实例的页面地址是不是开发地址。 */
let attachedDev = null;

/** 附着以后调一次（lib-pw 的 open）。 */
export const noteAttachedPage = (url) => {
  attachedDev = /^https?:\/\/localhost:\d+/i.test(String(url || ""));
};

/**
 * 是不是开发构建。附着过按页面地址；没附着过、给了可执行文件路径就按路径认（…/target/debug/…、
 * …/target-xxx/debug/…）；都没有看环境变量 JISHU_E2E_INSTANCE=dev；再没有按正式构建算。
 */
export function isDevBuild(exePath = "") {
  if (attachedDev !== null) return attachedDev;
  if (exePath) return /[\\/]target[^\\/]*[\\/]debug[\\/]/i.test(String(exePath));
  return String(process.env.JISHU_E2E_INSTANCE || "").trim().toLowerCase() === "dev";
}

function pick(envName, legacyEnvName, devDir, prodDir, exePath) {
  const explicit = String(process.env[envName] || "").trim();
  if (explicit) return path.resolve(explicit);
  if (legacyEnvName) {
    const legacy = String(process.env[legacyEnvName] || "").trim();
    if (legacy) return path.resolve(legacy);
  }
  return path.join(os.homedir(), isDevBuild(exePath) ? devDir : prodDir);
}

/** 这个实例的机枢数据目录。 */
export const hubHomeOfInstance = (exePath = "") => pick("JISHU_E2E_HUB_HOME", "JISHU_HUB_HOME", ".jishu-hub-dev", ".jishu-hub", exePath);
/** 这个实例的智能体根目录。 */
export const agentHomeOfInstance = (exePath = "") => pick("JISHU_E2E_AGENT_HOME", "", ".jishu-agent-dev", ".jishu-agent", exePath);
/** 这个实例的会话文件根目录。 */
export const sessionsRootOfInstance = (exePath = "") =>
  process.env.JISHU_AGENT_SESSIONS_DIR || path.join(agentHomeOfInstance(exePath), "agent", "sessions");
