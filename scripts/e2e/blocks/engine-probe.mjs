/**
 * engine-probe.mjs —— 引擎事件探针：在隔离目录里起一个真的 pi（`--mode rpc`，和 hub 起引擎
 * 是同一条命令行），模型服务换成本机的假服务，把它吐在标准输出上的事件逐行录下来。
 *
 * 用途：hub 里「收到引擎的某个事件后做某事」的代码，单元测试只能喂自己拼的事件；这里录到的是
 * 引擎真吐的。保温花费（C-2）第一次用：录到 cache_warm 用量条目，夹具落在
 * src-tauri/src/pi_rpc_runtime/fixtures/，Rust 测试拿它整条过一遍记账。C-4（保温开关）用它把
 * 三种保温模式各录了一遍，看每种模式下保温请求是落在回合进行中还是回合结束后。
 *
 * 场景（--scenario）：warm（保温，空闲时每 10 秒一次）、warm-streaming / warm-idle-slow / warm-off
 * （保温的三种模式：两轮，第二轮回答慢约 21 秒）、notices（四类提示——
 * 三轮 + 空闲时保温 + 换模型 + 手动压缩 + 压缩后再来一轮，录引擎真吐的事件和落盘的会话文件）、
 * notices-idle（同上·空闲很久：两轮之间隔 6 分钟，提示里写明「空闲 N 分钟后」）。
 *
 * 用法（仓库根目录）：
 *   node scripts/e2e/blocks/engine-probe.mjs --scenario warm [--hold 26000] --out <目录>
 *        [--fixture <文件>] [--session <文件>] [--cli <pi 入口>]
 *   --out      录制结果放哪（默认 scripts/e2e/results/engine-probe-<场景>-<时间>/，不进 git；
 *              每次运行清空重建，所以里面已经有东西的目录不收）
 *   --fixture  另外把「引擎事件」单独存成一份夹具：去掉对命令的应答、把本机路径换成占位符
 *   --session  另外把录到的会话文件存成一份夹具（本机路径同样换成占位符）；和 --fixture 是同一次录制
 *   --cli      pi 的入口，默认仓库里构建好的 third_party/pi/packages/coding-agent/dist/cli.js
 *
 * 隔离：agent 目录、工作目录都在系统临时目录下（每次运行清空重建），不读也不写真实的 ~/.pi/agent、
 * ~/.jishu-hub；环境里 PI_* / JISHU_* 开头的变量不带进去。假的服务只听本机回环地址，
 * 钥匙是写死的假串——不出网、不花钱。
 *
 * 给别的场景加一条：在 SCENARIOS 里加一项（model 是 models.json 里那个模型的额外字段，
 * settings 是 agent 目录的 settings.json，answer 决定假服务怎么答，holdMs 是发完（最后一步）消息后
 * 录多久，secondPrompt 给了就发第二轮，steps 是一步一步的发令）。假服务按 OpenAI 兼容的流式接口答；
 * `request.warm` 表示这一下是引擎在保温（把上一条请求原样重发、输出上限 1 个 token），
 * `request.turnIndex` 是第几轮，`request.hint` 是这次请求第一条消息的开头。
 *
 * steps 里每一步（默认先等上一轮收场——引擎报过新的 agent_settled——再等 afterMs 毫秒）：
 *   { prompt }                      发一轮
 *   { model: "<模型 id>" }          换模型（set_model 命令）
 *   { command: { type: "compact" } }  发一条命令；until 写要等的事件名（如 "compaction_end"）
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { safeRemoveSync } from "../../lib/safe-delete.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..", "..", "..");

const PROVIDER = "probe";
const MODEL_ID = "probe-1";

/** 这一套模型的价目和缓存寿命：缓存 20 秒到期 → 引擎在请求发出后约 10 秒保温一次（录到的事实，见 C-2 测试记录）。 */
const WARM_MODEL = {
  promptCache: { short: 20 },
  cost: { input: 100, output: 100, cacheRead: 1, cacheWrite: 100 },
};
const WARM_ANSWER = (request) =>
  request.warm
    ? { outputTokens: 1, promptTokens: 20000, cachedTokens: 20000 }
    : { outputTokens: 12, promptTokens: 20000, cachedTokens: 0, content: "你好，这是一段固定的回答。" };
/** 慢回答：从第 slowFromTurn 轮起，正文分 30 段、每段隔 700 毫秒（「生成」约 21 秒——够引擎在生成期间
 *  保温 10 秒、20 秒各一次）；之前各轮即时回答。
 *  为什么要先来一轮即时回答：引擎估「保温划不划算」时读的是会话里上一条回复报的提示大小——第一轮还没回复过，
 *  读到的是 0，判成「算不出经济账」就不保温（探针录到的事实）。 */
const slowFrom = (slowFromTurn) => (request) => {
  if (request.warm) return WARM_ANSWER(request);
  return request.turnIndex >= slowFromTurn
    ? { ...WARM_ANSWER(request), chunks: 30, chunkDelayMs: 700 }
    : WARM_ANSWER(request);
};
const SECOND_PROMPT = "再来一段，这次慢一点";

const NOTICES_REPLY = "这是一段固定的回答，用来把每一轮撑出一点篇幅。".repeat(8);

/**
 * 四类提示场景（notices）里假服务怎么答。真实请求按「这是第几次」查 `cachedByTurn`——提示都是 5 万个 token，
 * 表里写的是其中从缓存读到的（没写的按 0）。保温请求全命中、只出 1 个 token。
 * 压缩摘要请求（第一条消息是「context summarization assistant」的系统提示）提示 2 万个 token——
 * 它的用量和普通回复的形状相同、数不同，一眼分得清。会话小、压缩要把一轮劈开时引擎会连发两次摘要请求，用量合在一起报。
 */
function noticesAnswer(cachedByTurn) {
  return (request) => {
    if (request.warm) return { outputTokens: 1, promptTokens: 50_000, cachedTokens: 50_000 };
    if (request.hint.startsWith("system: You are a context summarization assistant")) {
      return { outputTokens: 12, promptTokens: 20_000, cachedTokens: 0, content: "摘要：前面几轮在打招呼。" };
    }
    return {
      outputTokens: 12,
      promptTokens: 50_000,
      cachedTokens: cachedByTurn[request.turnIndex] ?? 0,
      content: NOTICES_REPLY,
    };
  };
}

/**
 * 假的模型服务怎么答一次请求：{ content?, outputTokens, promptTokens, cachedTokens?, chunks?, chunkDelayMs? }。
 * chunks / chunkDelayMs：把正文分段、隔一会儿发一段（让「生成」持续得够久）。
 */
export const SCENARIOS = {
  warm: {
    summary: "保温：模型声明 20 秒的缓存寿命、保温模式设成 idle；回合结束后每 10 秒保温一次，录到两次为止",
    model: WARM_MODEL,
    settings: { cacheWarming: "idle" },
    holdMs: 26000,
    answer: WARM_ANSWER,
  },
  "warm-streaming": {
    summary: "只在生成时（streaming）：先来一轮即时回答，第二轮回答慢（约 21 秒）——第二轮生成期间保温，回合一结束就不再保温",
    model: WARM_MODEL,
    settings: { cacheWarming: "streaming" },
    secondPrompt: SECOND_PROMPT,
    holdMs: 48000,
    answer: slowFrom(2),
  },
  "warm-idle-slow": {
    summary: "空闲时也保温（idle）：同样两轮——第二轮生成期间保温，回合结束之后接着保温",
    model: WARM_MODEL,
    settings: { cacheWarming: "idle" },
    secondPrompt: SECOND_PROMPT,
    holdMs: 48000,
    answer: slowFrom(2),
  },
  "warm-off": {
    summary: "关闭（off）：同样两轮——一次保温请求都不该有",
    model: WARM_MODEL,
    settings: { cacheWarming: "off" },
    secondPrompt: SECOND_PROMPT,
    holdMs: 30000,
    answer: slowFrom(2),
  },
  notices: {
    summary:
      "四类提示：三轮（第一轮读不到缓存、第二轮全命中、第三轮整个没读到→缓存未命中）+ 空闲时保温 + 换模型后再来一轮（切换模型后的未命中）+ 手动压缩（压缩花费）+ 压缩后再来一轮（不算未命中）",
    model: WARM_MODEL,
    extraModels: ["probe-2"],
    // keepRecentTokens 调小：会话本身很小，不调的话引擎报「Nothing to compact (session too small)」、压缩不会真跑
    settings: { cacheWarming: "idle", compaction: { keepRecentTokens: 50 } },
    steps: [
      // 等引擎空闲时保温两次（约每 10 秒一次）再发下一轮
      { prompt: "再来一段", afterMs: 25000 },
      { prompt: "第三段", afterMs: 1000 },
      { model: "probe-2", afterMs: 500 },
      { prompt: "换个模型再来一段", afterMs: 1000 },
      { command: { type: "compact" }, until: "compaction_end", afterMs: 500 },
      { prompt: "压缩之后再来一轮", afterMs: 3000 },
    ],
    holdMs: 15000,
    answer: noticesAnswer({ 2: 50_000 }),
  },
  "notices-idle": {
    summary:
      "四类提示·空闲很久：保温关着，两轮之间隔 6 分钟——第二轮整个没读到缓存，提示里要写明「空闲 6 分钟后」（录一遍要 6 分多钟）",
    model: WARM_MODEL,
    settings: { cacheWarming: "off" },
    steps: [{ prompt: "隔了很久再来一段", afterMs: 360000 }],
    holdMs: 5000,
    answer: noticesAnswer({ 1: 45_000 }),
  },
  "rate-limit": {
    summary:
      "限流 / 重试可见：前两笔真实请求回 429（响应体照智谱的样子、带 retry-after），第三笔正常——录引擎报上来的 auto_retry_start（第几次、等多久、失败原因的原话）和它一共发了几笔请求",
    model: WARM_MODEL,
    settings: { cacheWarming: "off" },
    holdMs: 14000,
    answer: (request) =>
      request.turnIndex <= 2
        ? {
            status: 429,
            headers: { "retry-after": "7" },
            body: { error: { code: "1302", message: "您的API请求并发数过高，请降低并发，或联系客服增加限额。" } },
          }
        : { content: "第四笔才答上", outputTokens: 8, promptTokens: 12, cachedTokens: 0 },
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

/** 这次请求第一条消息的开头（谁说的、说了什么）：分得清压缩摘要请求和普通的一轮。 */
function firstMessageHint(body) {
  const first = Array.isArray(body.messages) ? body.messages[0] : null;
  const content = first?.content;
  const text =
    typeof content === "string"
      ? content
      : Array.isArray(content)
        ? content.map((part) => (typeof part?.text === "string" ? part.text : "")).join("")
        : "";
  return `${first?.role ?? "?"}: ${text.slice(0, 200)}`;
}

/**
 * 起一个假的 OpenAI 兼容模型服务（流式）。answer(request) 返回 { content?, outputTokens, promptTokens, cachedTokens }。
 * requests 是收到过的每一笔：{ at, path, stream, caps, warm, messageCount, hint }。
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
      const isWarm = outputCap(body) === 1;
      const request = {
        at: new Date().toISOString(),
        path: req.url,
        stream: body.stream,
        caps,
        warm: isWarm,
        // 这是第几轮的真实请求（保温请求不算）——场景可以据此让后面某一轮答得慢
        turnIndex: requests.filter((item) => !item.warm).length + 1,
        messageCount: Array.isArray(body.messages) ? body.messages.length : null,
        hint: firstMessageHint(body),
        // 收到 / 答完的时刻（探针自己的时钟）：用来分一笔保温请求是在回合结束之前还是之后
        atMs: Date.now(),
        endedAtMs: null,
      };
      requests.push(request);
      const reply = answer ? answer(request) : { outputTokens: 1, promptTokens: 1, cachedTokens: 0 };
      // 出错应答（限流场景）：answer 返回 { status, headers?, body? } 就原样回一个非 2xx 的 JSON，
      // 看引擎是自己悄悄重试、还是把这次失败报上来（auto_retry_start）
      if (reply && reply.status) {
        request.answeredStatus = reply.status;
        res.writeHead(reply.status, { "Content-Type": "application/json", ...reply.headers });
        res.end(JSON.stringify(reply.body ?? { error: { message: "rate limited" } }));
        request.endedAtMs = Date.now();
        return;
      }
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
      const chunks = Math.max(1, Number(reply.chunks ?? 1));
      const chunkDelayMs = Math.max(0, Number(reply.chunkDelayMs ?? 0));
      // 正文：给了 chunks > 1 就分段（每段一句「第 N 段。」），隔 chunkDelayMs 发一段；否则一次发完
      const pieces = reply.content
        ? chunks > 1
          ? Array.from({ length: chunks }, (_, index) => `第 ${index + 1} 段。`)
          : [reply.content]
        : [];
      const finish = () => {
        res.write(`data: ${JSON.stringify(chunk({}, "stop"))}\n\n`);
        res.write(`data: ${JSON.stringify({ ...chunk({}), choices: [], usage })}\n\n`);
        res.write("data: [DONE]\n\n");
        res.end();
        request.endedAtMs = Date.now();
      };
      const sendPiece = (index) => {
        if (index >= pieces.length) {
          finish();
          return;
        }
        res.write(`data: ${JSON.stringify(chunk({ content: pieces[index] }))}\n\n`);
        if (chunkDelayMs > 0) setTimeout(() => sendPiece(index + 1), chunkDelayMs);
        else sendPiece(index + 1);
      };
      sendPiece(0);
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

  // 目录一律换成绝对路径：pi 的工作目录是它下面的 workspace，相对的 agent 目录会被 pi 按自己的
  // 工作目录去解析、读不到 models.json（「Unknown provider」）。
  const root = outDir
    ? path.resolve(outDir)
    : path.join(os.tmpdir(), "jishu-engine-probe", `${scenario}-${Date.now()}`);
  // 每次运行清空重建——所以已有的、里面放着东西的目录不碰（指错了会把证据目录清掉）
  if (fs.existsSync(root) && fs.readdirSync(root).length > 0) {
    throw new Error(`${root} 里已经有东西——探针每次运行会清空它的目录，请换一个空目录或新名字`);
  }
  const agentDir = path.join(root, "agent");
  const workspace = path.join(root, "workspace");
  safeRemoveSync(root, { roots: [path.dirname(root)], origin: "e2e engine-probe 收尾", permanent: true }); // 测试自己刚建的目录；借封装的三条：链接不进入、阈值、审计
  fs.mkdirSync(agentDir, { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });

  const server = await startFakeModelServer({ answer: spec.answer });
  // 场景要换模型时多登记几个（extraModels）：和第一个同价、同缓存寿命，只是 id 不同
  const commonModel = {
    reasoning: false,
    input: ["text"],
    contextWindow: 200000,
    maxTokens: 4096,
    ...spec.model,
  };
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
              { ...commonModel, id: MODEL_ID, name: "Probe Model" },
              ...(spec.extraModels ?? []).map((id) => ({ ...commonModel, id, name: `Probe Model ${id}` })),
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
  // home 也指到隔离目录：引擎会到用户 home 下找全局技能（~/.agents/skills 等）——指过去之后录到的
  // 系统提示里不带这台机器装了哪些技能，夹具换台机器重录也是一个样。
  env.USERPROFILE = root;
  env.HOME = root;
  const child = spawn(
    process.execPath,
    [entry, "--agent-dir", agentDir, "--mode", "rpc", "--provider", PROVIDER, "--model", MODEL_ID],
    { cwd: workspace, stdio: ["pipe", "pipe", "pipe"], env },
  );
  let stdout = "";
  let stderr = "";
  let earlyExit = null;
  // 每一行事件到达的时刻（探针自己的时钟，和假服务记请求时刻用的是同一个）——
  // 用来分「一笔保温请求是在回合结束之前还是之后」。
  const timeline = [];
  let pendingLine = "";
  child.stdout.on("data", (chunk) => {
    const text = chunk.toString();
    stdout += text;
    pendingLine += text;
    let cut = pendingLine.indexOf("\n");
    while (cut >= 0) {
      const line = pendingLine.slice(0, cut);
      pendingLine = pendingLine.slice(cut + 1);
      if (line.trim()) {
        try {
          const event = JSON.parse(line);
          timeline.push({
            atMs: Date.now(),
            type: event.type,
            entryType: event.entry?.type ?? null,
            kind: event.entry?.kind ?? null,
          });
        } catch {
          /* 不是 JSON 的行不进时间线 */
        }
      }
      cut = pendingLine.indexOf("\n");
    }
  });
  child.stderr.on("data", (chunk) => (stderr += chunk));
  child.on("exit", (code, signal) => {
    earlyExit ??= { code, signal };
  });
  child.on("error", (error) => {
    earlyExit ??= { error: String(error?.message ?? error) };
  });

  // 录满才算正常收场；中途退出（或根本没起来）由 earlyExit 带出去
  let recorded = false;
  // 标准输出到现在为止报过几次某种事件（等「上一轮收场」「压缩结束」用）
  const seen = (type) => timeline.filter((item) => item.type === type).length;
  const waitUntil = async (done, ms) => {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline && !earlyExit && !done()) await sleep(200);
  };
  try {
    await sleep(4000);
    if (!earlyExit) {
      child.stdin.write(`${JSON.stringify({ type: "get_state" })}\n`);
      await sleep(1500);
      // 第一步（第一轮）不等收场；之后每一步先等上一轮收场（引擎报过新的 agent_settled）再等 afterMs
      const steps = [
        { prompt },
        // 第二轮：等第一轮结束（引擎报 agent_settled）再多等 3 秒才发
        ...(spec.secondPrompt ? [{ prompt: spec.secondPrompt, afterMs: 3000 }] : []),
        ...(spec.steps ?? []),
      ];
      // 发过一轮之后要等它收场：awaiting 记着「发出那一轮时引擎已经报过几次 agent_settled」，null = 没有在等
      let awaiting = null;
      for (const step of steps) {
        if (earlyExit) break;
        if (awaiting != null) await waitUntil(() => seen("agent_settled") > awaiting, 60000);
        awaiting = null;
        if (step.afterMs) await sleep(step.afterMs);
        if (earlyExit) break;
        const untilBefore = step.until ? seen(step.until) : 0;
        if ("prompt" in step) {
          child.stdin.write(`${JSON.stringify({ type: "prompt", message: step.prompt })}\n`);
          awaiting = seen("agent_settled");
        } else if (step.model) {
          child.stdin.write(
            `${JSON.stringify({ type: "set_model", provider: step.provider ?? PROVIDER, modelId: step.model })}\n`,
          );
        } else if (step.command) {
          child.stdin.write(`${JSON.stringify(step.command)}\n`);
        }
        if (step.until) await waitUntil(() => seen(step.until) > untilBefore, 60000);
      }
      await sleep(holdMs ?? spec.holdMs ?? 20000);
      recorded = !earlyExit;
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
  return { root, agentDir, workspace, events, timeline, requests: server.requests, sessionFiles, sessionEntryTypes, stderr, earlyExit: recorded ? null : earlyExit };
}

/** 把值里字符串中的本机路径换成占位符（数组、对象里的也一样）。同一个路径的正斜杠写法也认——
 *  引擎的系统提示里 <cwd> 就是正斜杠的。 */
function scrubPaths(value, machinePaths) {
  if (typeof value === "string") {
    let out = value;
    for (const [needle, placeholder] of machinePaths) {
      out = out.split(needle).join(placeholder);
      const slashed = needle.split("\\").join("/");
      if (slashed !== needle) out = out.split(slashed).join(placeholder);
    }
    return out;
  }
  if (Array.isArray(value)) return value.map((item) => scrubPaths(item, machinePaths));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, scrubPaths(item, machinePaths)]));
  }
  return value;
}

/** 夹具：只留引擎事件（去掉对命令的应答），字符串里的本机路径换成占位符。一行一个事件。 */
export function fixtureLines(events, machinePaths) {
  return events
    .filter((event) => event.type !== "response" && event.type !== "unparsed")
    .map((event) => JSON.stringify(scrubPaths(event, machinePaths)));
}

/** 夹具：录到的会话文件，一行一个条目（本机路径同样换成占位符）。和事件夹具是同一次录制。 */
export function sessionFixtureLines(content, machinePaths) {
  return content
    .split(/\r?\n/)
    .filter((line) => line.trim())
    .map((line) => JSON.stringify(scrubPaths(JSON.parse(line), machinePaths)));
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
  // 带用量的那几样东西按先后各记一行（回复 / 压缩 / 用量条目）：看一眼就知道引擎在哪一步报了什么用量
  const usageTimeline = [];
  for (const event of result.events) {
    if (event.type === "message_end" && event.message?.role === "assistant") {
      const { usage = {} } = event.message;
      const prompt = (usage.input ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
      usageTimeline.push(
        `回复 ${event.message.provider}/${event.message.model} 收场=${event.message.stopReason} 提示=${prompt} 读缓存=${usage.cacheRead ?? 0} 写缓存=${usage.cacheWrite ?? 0} 输出=${usage.output ?? 0} 钱=${usage.cost?.total ?? "?"}`,
      );
    } else if (event.type === "compaction_end") {
      usageTimeline.push(
        `压缩 取消=${event.aborted ?? false} 出错=${event.errorMessage ?? "否"} 用量=${JSON.stringify(event.result?.usage ?? null)}`,
      );
    } else if (event.type === "entry_appended" && event.entry?.type === "usage") {
      usageTimeline.push(`用量条目 ${event.entry.kind} ${JSON.stringify(event.entry.usage)} 注解=${event.entry.note ?? "无"}`);
    }
  }
  // 时间线：以第一笔请求（第一轮）为 0 点；「回合」指最后一轮——从它的请求发出到引擎报 agent_settled
  const t0 = result.requests[0]?.atMs ?? null;
  const secs = (ms) => (t0 == null || ms == null ? null : Math.round((ms - t0) / 100) / 10);
  const realRequests = result.requests.filter((request) => !request.warm);
  const lastTurnStartMs = realRequests.at(-1)?.atMs ?? null;
  const settledAtMs = result.timeline.filter((item) => item.type === "agent_settled").at(-1)?.atMs ?? null;
  const requests = result.requests.map((request) => ({
    warm: request.warm,
    turnIndex: request.turnIndex,
    atSec: secs(request.atMs),
    lastedSec: request.endedAtMs == null ? null : Math.round((request.endedAtMs - request.atMs) / 100) / 10,
    caps: request.caps,
  }));
  const warming = {
    turns: realRequests.length,
    lastTurnStartedAtSec: secs(lastTurnStartMs),
    settledAtSec: secs(settledAtMs),
    // 回合进行中 = 最后一轮的请求发出之后、到 agent_settled 之间；之后算「空闲时」
    duringTurn: result.requests.filter((request) => request.warm && settledAtMs != null && request.atMs > (lastTurnStartMs ?? 0) && request.atMs <= settledAtMs).length,
    afterTurn: result.requests.filter((request) => request.warm && settledAtMs != null && request.atMs > settledAtMs).length,
    total: result.requests.filter((request) => request.warm).length,
  };
  const summary = {
    scenario,
    settings: SCENARIOS[scenario].settings ?? {},
    eventTypes: count,
    requests,
    warming,
    usageEntries,
    usageTimeline,
    sessionEntryTypes: result.sessionEntryTypes,
    earlyExit: result.earlyExit,
  };
  fs.writeFileSync(path.join(result.root, "summary.json"), JSON.stringify(summary, null, 2));
  console.log(`场景：${scenario}——${SCENARIOS[scenario].summary}`);
  console.log(`录到 ${result.events.length} 行：${JSON.stringify(count)}`);
  console.log(`假服务收到 ${result.requests.length} 次请求（秒数以第一轮开始为 0）：${JSON.stringify(requests)}`);
  console.log(
    `保温请求一共 ${warming.total} 次：最后一轮进行中 ${warming.duringTurn} 次，回合结束后 ${warming.afterTurn} 次` +
      `（共 ${warming.turns} 轮；最后一轮从第 ${warming.lastTurnStartedAtSec} 秒开始，第 ${warming.settledAtSec} 秒结束）`,
  );
  console.log(`用量条目 ${usageEntries.length} 条；会话落盘里的条目：${JSON.stringify(result.sessionEntryTypes)}`);
  for (const line of usageTimeline) console.log(`  ${line}`);
  if (usageEntries[0]) console.log(`第一条：${JSON.stringify(usageEntries[0])}`);
  console.log(`结果目录：${result.root}`);
  const fixture = arg("--fixture");
  const machinePaths = [
    [result.root, "<probe>"],
    // 引擎的系统提示里带着它自己那份文档的绝对路径（在仓库的 third_party/pi 下）——也换掉
    [ROOT, "<repo>"],
    [os.tmpdir(), "<tmp>"],
    [os.homedir(), "<home>"],
  ];
  if (fixture) {
    const lines = fixtureLines(result.events, machinePaths);
    const to = path.resolve(ROOT, fixture);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.writeFileSync(to, lines.join("\n") + "\n");
    console.log(`夹具 ${lines.length} 行 → ${path.relative(ROOT, to)}`);
  }
  // 会话文件夹具：录到的第一个会话文件
  const sessionFixture = arg("--session");
  if (sessionFixture) {
    const source = result.sessionFiles[0];
    if (!source) {
      console.log("没录到会话文件——会话夹具没写");
    } else {
      const lines = sessionFixtureLines(fs.readFileSync(source, "utf8"), machinePaths);
      const to = path.resolve(ROOT, sessionFixture);
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.writeFileSync(to, lines.join("\n") + "\n");
      console.log(`会话夹具 ${lines.length} 行 → ${path.relative(ROOT, to)}`);
    }
  }
  if (result.earlyExit) {
    console.log(`引擎提前退出了：${JSON.stringify(result.earlyExit)}\n标准错误末尾：${result.stderr.slice(-800)}`);
    process.exit(1);
  }
}
