/**
 * pi-runtime.zip 解压冒烟（背景：曾因白名单缺文件出现过「智能体引擎在启动期间意外退出」）。
 *
 * 教训：那天之前，pi 升级的验证（RPC 握手、真实模型一轮）全是在 `third_party/pi-bundle`
 * 目录上跑的，而用户机器上跑的是 `pi-runtime.zip` **解压安装后的副本**——zip 是白名单
 * 打包，两者内容不一样。v1.7.0 的 pi 启动时要读自己这个包的 `package.json` 决定身份
 * （`piConfig` → jishu / .jishu-agent），白名单没带这个文件，pi 的身份就回落成上游默认的
 * pi，去读 `~/.pi/agent`，hub 传的 `--provider zhipu` 于是「Unknown provider」，引擎
 * 启动即退。pi-bundle 目录上怎么测都是好的。
 *
 * 所以这里只认解压后的副本：把 zip 解到临时目录，用一个假的提供方（不联网、不碰真实
 * 配置目录）像 hub 那样把 pi 拉起来——`--list-models` 能列出假提供方（证明身份是 jishu、
 * 读的是我们指定的配置目录），`--mode rpc` + `--provider/--model/--api-key` 能回
 * `get_state`（证明引擎能按 hub 的启动方式起来）。任何一步不过即失败，安装包不出。
 *
 * 用法：`node scripts/verify-pi-runtime-zip.mjs [zip路径]`（pack-pi 打完 zip 会自动调）。
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { safeRemoveSync } from "./lib/safe-delete.mjs";

const TAG = "[pi-zip-smoke]";
const PROVIDER = "zipcheck";
const MODEL = "zipcheck-model";
const API_KEY = "zipcheck-key";

/** Windows 用系统自带的 bsdtar（PATH 里若有 Git 的 GNU tar，它解不了 zip）。 */
function tarCommand() {
  if (process.platform === "win32") {
    return join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe");
  }
  return "tar";
}

/** hub 写 models.json 的同款形状；baseUrl 指向不可达的本机端口，apiKey 是占位。 */
function fakeModelsJson() {
  return {
    providers: {
      [PROVIDER]: {
        name: "Zipcheck",
        baseUrl: "http://127.0.0.1:9/",
        apiKey: API_KEY,
        api: "anthropic-messages",
        authHeader: false,
        models: [
          {
            id: MODEL,
            name: "Zipcheck model",
            reasoning: false,
            input: ["text"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 128000,
            maxTokens: 8192,
          },
        ],
      },
    },
  };
}

/** 运行时 / bundle 级的删除阈值（显式写出来，审计里记）：随包的 pi 运行时整份 node_modules 有几万个文件。 */
const RUNTIME_LIMITS = { files: 1_000_000, bytes: 64 * 1024 * 1024 * 1024, depth: 64 };

function rmWithRetry(target, attempts = 5) {
  for (let i = 0; i < attempts; i += 1) {
    try {
      safeRemoveSync(target, { roots: [tmpdir()], origin: "verify-pi-runtime-zip 临时运行时", permanent: true, limits: RUNTIME_LIMITS });
      return;
    } catch {
      // 刚退出的子进程可能还握着句柄，等一下再删
      spawnSync(process.execPath, ["-e", "setTimeout(() => {}, 300)"]);
    }
  }
}

function runSync(node, args, env) {
  const result = spawnSync(node, args, { env: { ...process.env, ...env }, encoding: "utf-8", timeout: 60_000 });
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

/** 起 RPC 进程 → 发一条 get_state → 等响应 → 关 stdin → 等退出。 */
function rpcHandshake(node, cli, agentDir) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(
      node,
      [cli, "--mode", "rpc", "--provider", PROVIDER, "--model", MODEL, "--api-key", API_KEY],
      {
        env: {
          ...process.env,
          JISHU_CODING_AGENT_DIR: agentDir,
          PI_SKIP_VERSION_CHECK: "1",
          PI_OFFLINE: "1",
        },
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };
    const timer = setTimeout(() => {
      child.kill();
      finish(reject, new Error(`RPC 握手 20 秒没有响应。stderr：\n${stderr.slice(-2000)}`));
    }, 20_000);
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    let response = null;
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      // 逐行找带 success 字段的响应行（get_state 的回包）
      let nl = stdout.indexOf("\n");
      while (nl >= 0) {
        const line = stdout.slice(0, nl).trim();
        stdout = stdout.slice(nl + 1);
        if (line && !response) {
          try {
            const msg = JSON.parse(line);
            if (msg && msg.type === "response" && msg.id === "zip-smoke-1") response = msg;
          } catch {
            // 非 JSON 行（启动诊断）跳过
          }
        }
        nl = stdout.indexOf("\n");
      }
      if (response) child.stdin.end();
    });
    child.on("error", (error) => finish(reject, error));
    child.on("close", (code) => {
      if (!response) {
        finish(reject, new Error(`RPC 进程在回包前退出（退出码 ${code}）。stderr：\n${stderr.slice(-2000)}`));
        return;
      }
      if (code !== 0) {
        finish(reject, new Error(`RPC 进程退出码应为 0，实际 ${code}。stderr：\n${stderr.slice(-2000)}`));
        return;
      }
      finish(resolvePromise, response);
    });
    child.stdin.write(`${JSON.stringify({ type: "get_state", id: "zip-smoke-1" })}\n`);
  });
}

/**
 * 解压 zip → 验证解压后的运行时。成功返回一段可写进日志的摘要；失败抛错（调用方负责大声失败）。
 */
export async function verifyPiRuntimeZip(zipPath) {
  if (!existsSync(zipPath)) throw new Error(`pi-runtime.zip 不存在：${zipPath}`);
  const work = join(tmpdir(), `jishu-pi-zip-verify-${randomUUID()}`);
  const runtimeDir = join(work, "runtime");
  const agentDir = join(work, "agent");
  try {
    mkdirSync(runtimeDir, { recursive: true });
    mkdirSync(agentDir, { recursive: true });
    const tar = tarCommand();
    if (!existsSync(tar) && process.platform === "win32") throw new Error(`找不到 ${tar}`);
    const started = Date.now();
    const extracted = spawnSync(tar, ["-xf", zipPath, "-C", runtimeDir], { encoding: "utf-8", timeout: 180_000 });
    if (extracted.status !== 0) {
      throw new Error(`解压失败（${tar}，退出码 ${extracted.status}）：${extracted.stderr?.slice(-2000)}`);
    }
    console.log(`${TAG} zip 解压到临时目录，${((Date.now() - started) / 1000).toFixed(1)}s`);

    // 白名单必须带的文件——缺了 pi 会丢身份（曾因此出过事故）。
    const pkgPath = join(runtimeDir, "packages", "coding-agent", "package.json");
    if (!existsSync(pkgPath)) {
      throw new Error("zip 里没有 packages/coding-agent/package.json——pi 读不到 piConfig，身份会回落成上游 pi");
    }
    const pkg = JSON.parse(readFileSync(pkgPath, "utf-8"));
    if (pkg.piConfig?.name !== "jishu" || pkg.piConfig?.configDir !== ".jishu-agent") {
      throw new Error(`packages/coding-agent/package.json 的 piConfig 不是 jishu：${JSON.stringify(pkg.piConfig)}`);
    }

    const nodeName = process.platform === "win32" ? "node.exe" : "node";
    const node = join(runtimeDir, "bin", nodeName);
    const cli = join(runtimeDir, "packages", "coding-agent", "dist", "bundle", "cli.js");
    if (!existsSync(node) || !existsSync(cli)) throw new Error("zip 里缺 bin/node 或 coding-agent 的 bundle 入口");
    const env = { JISHU_CODING_AGENT_DIR: agentDir, PI_SKIP_VERSION_CHECK: "1", PI_OFFLINE: "1" };

    // ① 版本
    const version = runSync(node, [cli, "--version"], env);
    const reported = version.stdout.trim().split(/\s+/).pop();
    if (version.status !== 0 || reported !== pkg.version) {
      throw new Error(`--version 应为 ${pkg.version}，实际「${version.stdout.trim()}」（退出码 ${version.status}）\n${version.stderr.slice(-1500)}`);
    }

    // ② 模型目录：假提供方必须能列出来（身份 = jishu、读的是指定目录、models.json 被吃进去）
    writeFileSync(join(agentDir, "models.json"), JSON.stringify(fakeModelsJson(), null, 2));
    const listed = runSync(node, [cli, "--list-models"], env);
    if (listed.status !== 0 || !new RegExp(`^${PROVIDER}\\s+${MODEL}\\b`, "m").test(listed.stdout)) {
      throw new Error(
        `--list-models 没有列出假提供方 ${PROVIDER}/${MODEL}（退出码 ${listed.status}）。\n` +
          `stdout：\n${listed.stdout.slice(0, 1500)}\nstderr：\n${listed.stderr.slice(-1500)}`,
      );
    }

    // ③ RPC 握手：按 hub 的启动方式拉起来，get_state 要回、模型要是我们指定的、退出码 0
    const state = await rpcHandshake(node, cli, agentDir);
    const model = state.data?.model;
    if (state.success !== true || model?.provider !== PROVIDER || model?.id !== MODEL) {
      throw new Error(`get_state 回包不对：${JSON.stringify(state).slice(0, 600)}`);
    }
    const summary = `zip 冒烟通过：pi ${pkg.version}，--list-models 列出 ${PROVIDER}/${MODEL}，RPC get_state model=${model.provider}/${model.id}`;
    console.log(`${TAG} ${summary}（${((Date.now() - started) / 1000).toFixed(1)}s）`);
    return summary;
  } finally {
    rmWithRetry(work);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const zip = process.argv[2] ?? resolve(process.cwd(), "third_party", "pi-runtime.zip");
  try {
    await verifyPiRuntimeZip(zip);
  } catch (error) {
    console.error(`${TAG} FAILED: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
