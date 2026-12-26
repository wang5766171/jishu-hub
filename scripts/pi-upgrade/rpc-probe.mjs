// 运行时包的协议层验证 + 真实模型一轮（pi 升级时用）。
// 验证对象是 pi-runtime.zip **解压后的副本**（教训：pi-bundle 目录里的东西 zip 里不一定有）。
//   ① 先证明隔离生效：临时 agent 目录里放一个假提供方，--list-models 列得出，才说明读的是这个目录
//   ② 协议层：按 hub 的方式拉起 RPC，发 get_state / get_commands / set_auto_compaction {thresholdPercent: 35} /
//      set_auto_compaction {enabled: false} / get_session_stats，关 stdin 看退出码；读临时目录的 settings.json
//   ③（给了真实 agent 目录才做）真实模型一轮：把真实目录的 models.json 复制进临时目录（含密钥，用完整个临时目录删掉），
//      放一个临时扩展 pick.ts（注册工具 pick_options，执行时调 ctx.ui.multiSelect），发提示让模型调它；
//      收到 extension_ui_request {method: "multiSelect"} 回「甲\n丙」，等到 agent_settled，关 stdin 看退出码
// 不碰你机器上真实的智能体目录：全程 JISHU_CODING_AGENT_DIR 指临时目录，结束时删掉整个临时目录并核对。
// 用法：node rpc-probe.mjs <pi-runtime.zip> <输出目录> [真实 agent 目录] [--model <模型 id，默认 glm-5.3-flash>]
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { safeRemoveSync } from "../lib/safe-delete.mjs";
import os from "node:os";

const args = process.argv.slice(2);
const modelFlag = args.indexOf("--model");
const MODEL_ID = modelFlag >= 0 ? args[modelFlag + 1] : "glm-5.3-flash";
const positional = args.filter((a, i) => a !== "--model" && (modelFlag < 0 || i !== modelFlag + 1));
const [zipPath, outDir, realAgentDir] = positional;
if (!zipPath || !outDir) {
  console.error("用法：node rpc-probe.mjs <pi-runtime.zip> <输出目录> [真实 agent 目录] [--model <模型 id>]");
  process.exit(2);
}
mkdirSync(outDir, { recursive: true });

const PROVIDER = "rpcprobe";
const FAKE_MODEL = "probe-model";
const FAKE_KEY = "probe-key";
const cliRel = join("packages", "coding-agent", "dist", "bundle", "cli.js");
const work = join(tmpdir(), `jishu-rpc-probe-${randomUUID()}`);
const runtimeDir = join(work, "runtime");
const agentDir = join(work, "agent");
const node = join(runtimeDir, "bin", process.platform === "win32" ? "node.exe" : "node");
const cli = join(runtimeDir, cliRel);
const env = { JISHU_CODING_AGENT_DIR: agentDir, PI_SKIP_VERSION_CHECK: "1" };
const result = { steps: [], issues: [] };
const note = (label, data) => {
  result.steps.push({ label, ...data });
  console.log(`${label}：${JSON.stringify(data)}`);
};

function rmWithRetry(path) {
  for (let i = 0; i < 8; i += 1) {
    try {
      safeRemoveSync(path, { roots: [os.tmpdir()], origin: "pi-upgrade rpc-probe 临时运行时", permanent: true });
      return true;
    } catch {
      spawnSync(process.execPath, ["-e", "setTimeout(() => {}, 400)"]);
    }
  }
  return false;
}
function tarCommand() {
  if (process.platform === "win32") return join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe");
  return "tar";
}
function runSync(argv, extraEnv = {}) {
  const r = spawnSync(node, argv, { env: { ...process.env, ...env, ...extraEnv }, encoding: "utf-8", timeout: 60_000 });
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}
/** 起 RPC 进程；script(child) 负责写命令；onEvent 处理每一条事件；返回 { code, events, stderr }。 */
function rpcSession(argv, script, onEvent, timeoutMs = 60_000) {
  return new Promise((resolvePromise) => {
    const child = spawn(node, [cli, "--mode", "rpc", ...argv], { env: { ...process.env, ...env, PI_OFFLINE: "1" }, stdio: ["pipe", "pipe", "pipe"] });
    const events = [];
    let buffer = "";
    let stderr = "";
    let done = false;
    const finish = (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolvePromise({ code, events, stderr, send: null });
    };
    const timer = setTimeout(() => {
      child.kill();
      finish("timeout");
    }, timeoutMs);
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.stdout.on("data", (chunk) => {
      buffer += chunk;
      let nl = buffer.indexOf("\n");
      while (nl >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (line) {
          let msg = null;
          try {
            msg = JSON.parse(line);
          } catch {
            // 启动诊断等非 JSON 行
          }
          if (msg) {
            events.push(msg);
            onEvent?.(msg, child);
          }
        }
        nl = buffer.indexOf("\n");
      }
    });
    child.on("error", () => finish("spawn-error"));
    child.on("close", (code) => finish(code));
    const send = (obj) => child.stdin.write(`${JSON.stringify(obj)}\n`);
    script(send, child);
  });
}
const compact = (events) => events.map((e) => e.type);

try {
  mkdirSync(runtimeDir, { recursive: true });
  mkdirSync(agentDir, { recursive: true });
  // ① 解压
  const ex = spawnSync(tarCommand(), ["-xf", zipPath, "-C", runtimeDir], { encoding: "utf-8", timeout: 240_000 });
  if (ex.status !== 0) throw new Error(`解压失败（退出码 ${ex.status}）：${(ex.stderr || "").slice(-800)}`);
  const pkg = JSON.parse(readFileSync(join(runtimeDir, "packages", "coding-agent", "package.json"), "utf-8"));
  const version = runSync([cli, "--version"]);
  note("① 解压后的副本", {
    "package.json 里的版本": pkg.version,
    "cli --version": version.stdout.trim(),
    "包里的身份": `${pkg.piConfig?.name} / ${pkg.piConfig?.configDir}`,
  });

  // ② 证明隔离生效：假提供方列得出
  writeFileSync(
    join(agentDir, "models.json"),
    JSON.stringify({
      providers: {
        [PROVIDER]: {
          name: "Probe",
          baseUrl: "http://127.0.0.1:9/",
          apiKey: FAKE_KEY,
          api: "anthropic-messages",
          authHeader: false,
          models: [{ id: FAKE_MODEL, name: "Probe model", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 8192 }],
        },
      },
    }),
  );
  const listed = runSync([cli, "--list-models"]);
  // 输出是一张按列对齐的表（提供方一列、模型一列），两列都出现才算
  const isolated = listed.status === 0 && new RegExp(`^\\s*${PROVIDER}\\s+${FAKE_MODEL}\\b`, "m").test(listed.stdout);
  note("② 隔离生效了吗", { "列出了假提供方": isolated, "退出码": listed.status });
  if (!isolated) throw new Error(`--list-models 没列出临时目录里的假提供方——隔离没生效，不能往下做。输出：${listed.stdout.slice(0, 300)} ${listed.stderr.slice(-300)}`);

  // ③ 协议层
  const fakeArgs = ["--provider", PROVIDER, "--model", FAKE_MODEL, "--api-key", FAKE_KEY];
  const handshake = await rpcSession(fakeArgs, (send) => {
    send({ type: "get_state", id: "s1" });
    send({ type: "get_commands", id: "s2" });
    send({ type: "set_auto_compaction", id: "s3", thresholdPercent: 35 });
    send({ type: "set_auto_compaction", id: "s4", enabled: false });
    send({ type: "get_session_stats", id: "s5" });
  }, (msg, child) => {
    // 五条都回了就关 stdin，看它干不干净地退出
    if (msg.type === "response" && msg.id === "s5") child.stdin.end();
  });
  const byId = (id) => handshake.events.find((e) => e.type === "response" && e.id === id);
  const state = byId("s1");
  const commands = byId("s2");
  const settings = existsSync(join(agentDir, "settings.json")) ? JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf-8")) : null;
  note("③ 协议层", {
    "get_state": state ? { success: state.success, 字段: Object.keys(state.data || {}), model: state.data?.model } : "没回",
    "get_commands": commands ? { success: commands.success, 条数: Array.isArray(commands.data) ? commands.data.length : commands.data?.commands?.length } : "没回",
    "set_auto_compaction 百分比": byId("s3")?.success ?? "没回",
    "set_auto_compaction 关": byId("s4")?.success ?? "没回",
    "get_session_stats": byId("s5")?.success ?? "没回",
    "临时目录 settings.json": settings,
    "退出码（关 stdin 之后）": handshake.code,
  });
  if (state?.success !== true || byId("s3")?.success !== true) throw new Error("协议层没过");

  // ④ 真实模型一轮
  if (realAgentDir) {
    const realModels = join(realAgentDir, "models.json");
    if (!existsSync(realModels)) throw new Error(`真实目录里没有 models.json：${realModels}`);
    copyFileSync(realModels, join(agentDir, "models.json"));
    mkdirSync(join(agentDir, "extensions"), { recursive: true });
    writeFileSync(
      join(agentDir, "extensions", "pick.ts"),
      [
        'import { Type } from "@earendil-works/pi-ai";',
        'import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";',
        "",
        "export default function (pi: ExtensionAPI) {",
        "  pi.registerTool({",
        '    name: "pick_options",',
        '    label: "Pick options",',
        '    description: "Ask the user to pick several options and return them joined by commas",',
        "    parameters: Type.Object({}),",
        "    async execute(_id, _params, _signal, _onUpdate, ctx: ExtensionContext) {",
        '      const picked = await ctx.ui.multiSelect("选几项", ["甲", "乙", "丙", "丁"]);',
        '      return { content: [{ type: "text", text: (picked ?? []).join(",") }] };',
        "    },",
        "  });",
        "}",
        "",
      ].join("\n"),
    );
    const real = await rpcSession(
      ["--provider", "zhipu", "--model", MODEL_ID],
      (send) => {
        send({ type: "get_state", id: "r1" });
        send({ type: "prompt", id: "r2", message: "请调用 pick_options 工具，然后把工具返回的原话告诉我。" });
      },
      (msg, child) => {
        if (msg.type === "extension_ui_request") {
          result.uiRequest = { method: msg.method, title: msg.title, options: msg.options };
          child.stdin.write(`${JSON.stringify({ type: "extension_ui_response", id: msg.id, value: "甲\n丙" })}\n`);
        }
        if (msg.type === "agent_settled") setTimeout(() => child.stdin.end(), 200);
      },
      180_000,
    );
    const toolEnd = real.events.find((e) => e.type === "tool_execution_end");
    const finalTexts = real.events.filter((e) => e.type === "message_end" && e.message?.role === "assistant").map((e) => (e.message.content || []).filter((c) => c.type === "text").map((c) => c.text).join(""));
    const promptResponse = real.events.find((e) => e.type === "response" && e.id === "r2");
    const stateResponse = real.events.find((e) => e.type === "response" && e.id === "r1");
    note("④ 真实模型一轮", {
      模型: stateResponse?.data?.model ?? "没回",
      "prompt 的响应": promptResponse ? { success: promptResponse.success, disposition: promptResponse.data?.disposition } : "没回",
      收到的对话框请求: result.uiRequest ?? "没有",
      "工具拿到的结果": toolEnd ? { isError: toolEnd.isError, resultText: toolEnd.resultText ?? toolEnd.result } : "没有 tool_execution_end",
      最后一句回复: finalTexts.at(-1)?.slice(0, 80) ?? "没有",
      事件序列: compact(real.events)
        .map((t) => t)
        .join(" → ")
        .replace(/( → message_update)+/g, " → message_update…"),
      退出码: real.code,
      stderr: real.stderr.slice(-300),
    });
  }
} catch (e) {
  result.issues.push(String(e?.stack || e).slice(0, 900));
} finally {
  const gone = rmWithRetry(work);
  result.tempRemoved = gone && !existsSync(work);
  writeFileSync(join(outDir, "rpc-probe.json"), JSON.stringify(result, null, 1), "utf8");
  console.log(JSON.stringify({ issues: result.issues, "临时目录删掉了": result.tempRemoved }, null, 2));
  process.exit(result.issues.length || !result.tempRemoved ? 1 : 0);
}
