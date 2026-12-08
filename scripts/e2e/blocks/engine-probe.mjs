/**
 * engine-probe.mjs —— 引擎事件探针：在隔离目录里起一个真的 pi（`--mode rpc`，和 hub 起引擎
 * 是同一条命令行），模型服务换成本机的假服务，把它吐在标准输出上的事件逐行录下来。
 *
 * 用途：hub 里「收到引擎的某个事件后做某事」的代码，单元测试只能喂自己拼的事件；这里录到的是
 * 引擎真吐的。v0.10.1 需求1 C-2（保温花费）第一次用：录到 cache_warm 用量条目，夹具落在
 * src-tauri/src/pi_rpc_runtime/fixtures/，Rust 测试拿它整条过一遍记账。
 *
 * 用法（仓库根目录）：
 *   node scripts/e2e/blocks/engine-probe.mjs --scenario warm [--hold 26000] [--out <目录>]
 *        [--fixture <文件>] [--cli <pi 入口>]
 *   --out      录制结果放哪（默认 scripts/e2e/results/engine-probe-<场景>-<时间>/，不进 git）
 *   --fixture  另外把「引擎事件」单独存成一份夹具：去掉对命令的应答、把本机路径换成占位符
 *   --cli      pi 的入口，默认仓库里构建好的 third_party/pi/packages/coding-agent/dist/cli.js
 *
 * 隔离：agent 目录、工作目录都在系统临时目录下（每次运行清空重建），不读也不写真实的 ~/.pi/agent、
 * ~/.jishu-hub；环境里 PI_* / JISHU_* 开头的变量不带进去。假的服务只听本机回环地址，
 * 钥匙是写死的假串——不出网、不花钱。
 *
 * 给别的场景加一条：在 SCENARIOS 里加一项（model 是 models.json 里那个模型的额外字段，
 * settings 是 agent 目录的 settings.json，answer 决定假服务怎么答，holdMs 是发完消息后录多久）。
 * 假服务按 OpenAI 兼容的流式接口答；`request.warm` 表示这一下是引擎在保温（把上一条请求原样
 * 重发、输出上限 1 个 token）。
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..", "..", "..");

const PROVIDER = "probe";
const MODEL_ID = "probe-1";

/** 假的模型服务怎么答一次请求：不给 content 就只回用量。 */
export const SCENARIOS = {
  warm: {
    summary: "保温：模型声明 20 秒的缓存寿命、保温模式设成 idle；回合结束后每 10 秒保温一次，录到两次为止",
    model: {
      promptCache: { short: 20 },
      cost: { input: 100, output: 100, cacheRead: 1, cacheWrite: 100 },
    },
    settings: { cacheWarming: "idle" },
    holdMs: 26000,
    answer: (request) =>
      request.warm
        ? { outputTokens: 1, promptTokens: 20000, cachedTokens: 20000 }
        : { outputTokens: 12, promptTokens: 20000, cachedTokens: 0, content: "你好，这是一段固定的回答。" },
  },
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 请求体里的输出上限叫什么各家不一样，三个名字都认。 */
function outputCap(body) {
  for (const key of ["max_tokens", "max_completion_tokens", "max_output_tokens"]) {
    if (typeof body[key] === "number") return body[key];
  }
  return null;
}

/**
 * 起一个假的 OpenAI 兼容模型服务（流式）。answer(request) 返回 { content?, outputTokens, promptTokens, cachedTokens }。
 * requests 是收到过的每一笔：{ at, path, stream, caps, warm, messageCount }。
 */
export async function startFakeModelServer({ port = 0, answer } = {}) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      let body = {};
      try {
        body = JSON.parse(raw);
      } catch {
        body = {};
      }
      const caps = {
        max_tokens: body.max_tokens,
        max_completion_tokens: body.max_completion_tokens,
        max_output_tokens: body.max_output_tokens,
      };
      const request = {
        at: new Date().toISOString(),
        path: req.url,
        stream: body.stream,
        caps,
        warm: outputCap(body) === 1,
        messageCount: Array.isArray(body.messages) ? body.messages.length : null,
      };
      requests.push(request);
      const reply = answer ? answer(request) : { outputTokens: 1, promptTokens: 1, cachedTokens: 0 };
      const outputTokens = reply.outputTokens;
      const promptTokens = reply.promptTokens;
      const usage = {
        prompt_tokens: promptTokens,
        completion_tokens: outputTokens,
        total_tokens: promptTokens + outputTokens,
        prompt_tokens_details: { cached_tokens: reply.cachedTokens ?? 0 },
      };
      const chunk = (delta, finish) => ({
        id: "chatcmpl-probe",
        object: "chat.completion.chunk",
        created: Math.floor(Date.now() / 1000),
        model: body.model ?? MODEL_ID,
        choices: [{ index: 0, delta, finish_reason: finish ?? null }],
      });
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
      res.write(`data: ${JSON.stringify(chunk({ role: "assistant", content: "" }))}\n\n`);
      if (reply.content) res.write(`data: ${JSON.stringify(chunk({ content: reply.content }))}\n\n`);
      res.write(`data: ${JSON.stringify(chunk({}, "stop"))}\n\n`);
      res.write(`data: ${JSON.stringify({ ...chunk({}), choices: [], usage })}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });
  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  const chosen = server.address().port;
  return {
    port: chosen,
    baseUrl: `http://127.0.0.1:${chosen}/v1`,
    requests,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

const walk = (dir) =>
  fs.existsSync(dir)
    ? fs
        .readdirSync(dir, { withFileTypes: true })
        .flatMap((entry) => (entry.isDirectory() ? walk(path.join(dir, entry.name)) : [path.join(dir, entry.name)]))
    : [];

const parseLines = (text) =>
  text
    .split(/\r?\n/)
    .filter((line) => line.trim())
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return { type: "unparsed", line };
      }
    });

/**
 * 跑一次探针。返回 { root, events, requests, sessionFiles, sessionEntryTypes, stderr, earlyExit }。
 * events 是标准输出逐行解析出来的引擎事件（含对命令的应答，type 是 "response"）。
 */
export async function runPiProbe({ scenario = "warm", holdMs, outDir, cli, prompt = "你好" } = {}) {
  const spec = SCENARIOS[scenario];
  if (!spec) throw new Error(`没有这个场景：${scenario}（有：${Object.keys(SCENARIOS).join("、")}）`);
  const entry = cli || path.join(ROOT, "third_party", "pi", "packages", "coding-agent", "dist", "cli.js");
  if (!fs.existsSync(entry)) throw new Error(`找不到 pi 入口（${entry}）——先构建 pi，或用 --cli 指定`);

  const root = outDir || path.join(os.tmpdir(), "jishu-engine-probe", `${scenario}-${Date.now()}`);
  const agentDir = path.join(root, "agent");
  const workspace = path.join(root, "workspace");
  fs.rmSync(root, { recursive: true, force: true });
  fs.mkdirSync(agentDir, { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });

  const server = await startFakeModelServer({ answer: spec.answer });
  fs.writeFileSync(
    path.join(agentDir, "models.json"),
    JSON.stringify(
      {
        providers: {
          [PROVIDER]: {
            baseUrl: server.baseUrl,
            apiKey: "local-fake-key",
            api: "openai-completions",
            models: [
              {
                id: MODEL_ID,
                name: "Probe Model",
                reasoning: false,
                input: ["text"],
                contextWindow: 200000,
                maxTokens: 4096,
                ...(spec.model ?? {}),
              },
            ],
          },
        },
      },
      null,
      2,
    ),
  );
  fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify(spec.settings ?? {}, null, 2));

  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^(PI_|JISHU_)/.test(key)),
  );
  const child = spawn(
    process.execPath,
    [entry, "--agent-dir", agentDir, "--mode", "rpc", "--provider", PROVIDER, "--model", MODEL_ID],
    { cwd: workspace, stdio: ["pipe", "pipe", "pipe"], env },
  );
  let stdout = "";
  let stderr = "";
  let earlyExit = null;
  child.stdout.on("data", (chunk) => (stdout += chunk));
  child.stderr.on("data", (chunk) => (stderr += chunk));
  child.on("exit", (code, signal) => {
    earlyExit ??= { code, signal };
  });
  child.on("error", (error) => {
    earlyExit ??= { error: String(error?.message ?? error) };
  });

  // 录满才算正常收场；中途退出（或根本没起来）由 earlyExit 带出去
  let recorded = false;
  try {
    await sleep(4000);
    if (!earlyExit) {
      child.stdin.write(`${JSON.stringify({ type: "get_state" })}\n`);
      await sleep(1500);
      if (!earlyExit) {
        child.stdin.write(`${JSON.stringify({ type: "prompt", message: prompt })}\n`);
        await sleep(holdMs ?? spec.holdMs ?? 20000);
        recorded = !earlyExit;
      }
    }
  } finally {
    child.kill();
    await server.close();
  }

  const events = parseLines(stdout);
  const sessionFiles = walk(path.join(agentDir, "sessions")).filter((file) => file.endsWith(".jsonl"));
  const sessionEntryTypes = {};
  for (const file of sessionFiles) {
    for (const entry of parseLines(fs.readFileSync(file, "utf8"))) {
      const kind = entry.type === "usage" ? `usage/${entry.kind}` : entry.type;
      sessionEntryTypes[kind] = (sessionEntryTypes[kind] ?? 0) + 1;
    }
  }
  return { root, agentDir, workspace, events, requests: server.requests, sessionFiles, sessionEntryTypes, stderr, earlyExit: recorded ? null : earlyExit };
}

/** 夹具：只留引擎事件（去掉对命令的应答），字符串里的本机路径换成占位符。一行一个事件。 */
export function fixtureLines(events, machinePaths) {
  const scrub = (value) => {
    if (typeof value === "string") {
      let out = value;
      for (const [needle, placeholder] of machinePaths) out = out.split(needle).join(placeholder);
      return out;
    }
    if (Array.isArray(value)) return value.map(scrub);
    if (value && typeof value === "object") {
      return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, scrub(item)]));
    }
    return value;
  };
  return events
    .filter((event) => event.type !== "response" && event.type !== "unparsed")
    .map((event) => JSON.stringify(scrub(event)));
}

const arg = (name) => {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
};

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const scenario = arg("--scenario") ?? "warm";
  const hold = arg("--hold");
  const outDir = arg("--out") ?? path.join(ROOT, "scripts", "e2e", "results", `engine-probe-${scenario}-${new Date().toISOString().replace(/[:.]/g, "-")}`);
  const result = await runPiProbe({
    scenario,
    holdMs: hold ? Number(hold) : undefined,
    outDir,
    cli: arg("--cli"),
  });
  fs.writeFileSync(path.join(result.root, "pi-stdout.jsonl"), result.events.map((event) => JSON.stringify(event)).join("\n") + "\n");
  fs.writeFileSync(path.join(result.root, "pi-stderr.log"), result.stderr);
  fs.writeFileSync(path.join(result.root, "fake-server-requests.json"), JSON.stringify(result.requests, null, 2));
  const count = {};
  for (const event of result.events) count[event.type] = (count[event.type] ?? 0) + 1;
  const usageEntries = result.events.filter((event) => event.type === "entry_appended" && event.entry?.type === "usage");
  const summary = {
    scenario,
    eventTypes: count,
    requests: result.requests.map((request) => ({ warm: request.warm, caps: request.caps, messageCount: request.messageCount })),
    usageEntries,
    sessionEntryTypes: result.sessionEntryTypes,
    earlyExit: result.earlyExit,
  };
  fs.writeFileSync(path.join(result.root, "summary.json"), JSON.stringify(summary, null, 2));
  console.log(`场景：${scenario}——${SCENARIOS[scenario].summary}`);
  console.log(`录到 ${result.events.length} 行：${JSON.stringify(count)}`);
  console.log(`假服务收到 ${result.requests.length} 次请求：${JSON.stringify(summary.requests)}`);
  console.log(`用量条目 ${usageEntries.length} 条；会话落盘里的条目：${JSON.stringify(result.sessionEntryTypes)}`);
  if (usageEntries[0]) console.log(`第一条：${JSON.stringify(usageEntries[0])}`);
  console.log(`结果目录：${result.root}`);
  const fixture = arg("--fixture");
  if (fixture) {
    const lines = fixtureLines(result.events, [
      [result.root, "<probe>"],
      [os.tmpdir(), "<tmp>"],
      [os.homedir(), "<home>"],
    ]);
    const to = path.resolve(ROOT, fixture);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.writeFileSync(to, lines.join("\n") + "\n");
    console.log(`夹具 ${lines.length} 行 → ${path.relative(ROOT, to)}`);
  }
  if (result.earlyExit) {
    console.log(`引擎提前退出了：${JSON.stringify(result.earlyExit)}\n标准错误末尾：${result.stderr.slice(-800)}`);
    process.exit(1);
  }
}
