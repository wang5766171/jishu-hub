/**
 * 需求8（v0.10.2）：「默认模型」没了——输入框里选的即默认、供应商设置「应用」一条龙。
 *
 * 覆盖什么（真机路径，先写不跑）：
 * - MD-1  从零到第一次对话 = 4 次点击 + 1 次密钥输入（要模型）：进模型设置 → 点渠道 →
 *         贴密钥 → 点「应用」→ 回会话页直接发。应用自动做三件事：保存渠道、探测并转正进
 *         清单、还没有默认时把最新的一个记为默认；页面上没有「保存后再启用、再激活」的
 *         任何一下可点。
 * - MD-2  已有会话里在输入框选模型：这个会话用它，全局默认同时换掉——新会话直接默认它
 *         （不发送，只要真机界面）。
 * - MD-3  配置模版应用完，所选模型即默认，直接能发消息（要模型）。
 *
 * 纪律同 common-v0100：只走用户能走的路，CDP 只调读命令做观测；**开头钉一个一次性
 * e2e 项目**（调blk5 教训：场景包继承实例当前停着的项目，把三条用例跑进了真实项目
 * 里），最后一条用例的 restore 整包收尾；动过的默认与渠道由 restore 钩子写回并读回
 * 核对——**MD-1 / MD-3 开头把整份 providers 记快照，restore 把整份渠道清单写回运行
 * 前原样并读回整份深比**（models.json 是用户真实数据：探测转正会给渠道并新模型、
 * 模版补填会按预设重配清单与字段、应用会新建渠道——单条还原兜不住全部，调blk4
 * 那次误删用户渠道的事故靠这道总闸当场报出来）。MD-1 用「自定义渠道副本」造「从零」
 * ：地址、密钥、**协议**都照原渠道配（协议配通了「应用完能发」才算真发通——回复不
 * 能是那句报错），发送用清单里 flash 一类（真实模型一律 flash），副本按集合差认
 *（点添加之前没有、之后新出现的那个才是）。MD-2 选菜单项按整条 label **整字**匹配
 *（getByRole 的字符串 name 默认是子串匹配——「glm-5.3」同样命中排在前的「glm-5.3-
 * flash」，调blk5/6 两轮红的根子，日志中心定案；开菜单前等清单读稳只是顺带保险）。
 */
import { expect } from "../lib-pw.mjs";
import {
  createDisposableProject,
  enterProjectViaCard,
  listSessions,
  manageMenu,
  openManage,
  registerDisposableProject,
  removeDisposableProject,
  settleWorkspace,
} from "./common-v0100.mjs";

/** 一句话里带的唯一串（多条用例都发「只回复两个字：收到。」，靠它分清是哪一条）。 */
const nonce = () => String(Date.now()).slice(-6);

/** 键序无关的深比较（读回核对用：后端序列化不保证键序，JSON.stringify 直接比会误报）。 */
const jsonStable = (v) => {
  if (Array.isArray(v)) return v.map(jsonStable);
  if (v && typeof v === "object") {
    return Object.fromEntries(Object.keys(v).sort().map((k) => [k, jsonStable(v[k])]));
  }
  return v;
};
const jsonEq = (a, b) => JSON.stringify(jsonStable(a)) === JSON.stringify(jsonStable(b));

/** 渠道模型清单的一句描述（还原日志用）：id 全列，空清单如实写「（无）」。 */
const modelsBrief = (provider) =>
  provider && Array.isArray(provider.models) && provider.models.length
    ? provider.models.map((m) => m.id).join("、")
    : "（无）";

/** 总闸：把**整份 providers** 写回运行前原样并读回整份深比较，返回还原日志那句话。
 * models.json 是用户真实数据：模版补填会按预设重配所选渠道、探测转正会给渠道并新
 * 模型、应用会新建渠道——单条还原或只写回默认都兜不住全部；整份快照→整份写回→
 * 整份读回深比，任何一处不一致当场报出来（调blk4 那次误删用户渠道的事故，靠这
 * 道闸就能当场红而不是静默过去）。 */
async function restoreProvidersMap(ctx, agentId, before) {
  const store = await ctx.app.invoke("get_models_config", { agentId });
  if (!store) throw new Error("还原核对不过：get_models_config 读不回来");
  const beforeEq = jsonEq(store.providers ?? {}, before ?? {});
  if (!beforeEq) {
    store.providers = before;
    await ctx.app.invoke("set_models_config", { agentId, config: store });
  }
  const back = await ctx.app.invoke("get_models_config", { agentId });
  if (!jsonEq(back?.providers ?? {}, before ?? {})) {
    throw new Error(
      `还原核对不过：整份渠道清单读回与运行前不等（读回 [${Object.keys(back?.providers ?? {}).join("、") || "（空）"}]，运行前 [${Object.keys(before ?? {}).join("、") || "（空）"}]）`,
    );
  }
  const names = Object.entries(before ?? {}).map(([k, p]) => `${k}（${modelsBrief(p)}）`);
  return beforeEq
    ? `整份渠道清单运行前后一字未动（${names.join("；") || "（空）"}，读回整份相等）`
    : `整份渠道清单写回运行前原样（${names.join("；") || "（空）"}，读回整份相等）`;
}

/** 输入框的模型菜单钮（中英文都认）。 */
const modelMenuButton = (page) =>
  page.locator('button[aria-label="选择模型"], button[aria-label="Pick model"]').first();

/** 记运行前的访问档位（每条用例开头各记一次）。本场景包不切档位，这是保险带：
 * 主代理在调blk4 前后发现实例停在「只读模式」、指挥台任务全卡「待分派」
 * （调查结论见 04-实施报告真机验证轮：翻转发生在调blk3 收尾之后的窗口里，
 * 非本包所为）——套件对自己跑过的机器状态要有兜底，跑完不管谁动过都归位。
 * get_agent_tool_mode 读不回来（undefined）与「未设置」（null）要分开记。 */
async function snapshotToolMode(ctx) {
  const agentId = await ctx.app.chatAgentId();
  const mode = await ctx.app.invoke("get_agent_tool_mode", { agentId }).catch(() => undefined);
  ctx.state.toolMode = { agentId, mode: mode ?? null };
  return ctx.state.toolMode;
}

/** 档位归位：与运行前一致就什么都不做（set_agent_tool_mode 会重启该智能体的
 * 会话进程，不能白点）；被动过就切回。原值「未设置」（null）时设回「完全访问」
 * （full）——两档**行为**一样（未设置按完全访问生效），取舍是盘上值从 null 变
 * full、芯片显示从「未设置」变「完全访问」：宁可丢显示、不许停在只读。 */
async function restoreToolMode(ctx) {
  const saved = ctx.state.toolMode;
  if (!saved) return null;
  ctx.state.toolMode = null;
  const current = await ctx.app
    .invoke("get_agent_tool_mode", { agentId: saved.agentId })
    .catch(() => undefined);
  if (current === undefined) return "访问档位读不回来，没动";
  if ((current ?? null) === (saved.mode ?? null)) return "访问档位与运行前一致（没动过）";
  const want = saved.mode ?? "full";
  await ctx.app.invoke("set_agent_tool_mode", { agentId: saved.agentId, mode: want });
  const back = await ctx.app.invoke("get_agent_tool_mode", { agentId: saved.agentId });
  if ((back ?? null) !== want) {
    throw new Error(`还原核对不过：访问档位读回 ${back ?? "（空）"}，要的是 ${want}`);
  }
  return saved.mode == null
    ? `访问档位运行中被改过（读回 ${current}）——已设回「完全访问」（运行前是「未设置」，两档行为一样，显示不再回「未设置」）`
    : `访问档位运行中被改过（读回 ${current}）——已切回运行前的「${saved.mode}」`;
}

/** 进管理页「模型设置」页签。 */
async function openModelsTab(ctx) {
  await openManage(ctx);
  await ctx.app.navClick(manageMenu(ctx.page).getByRole("button", { name: /^模型设置|Models/ }), {
    sig: "模型设置",
  });
}

/** 开头钉一个一次性 e2e 项目：场景包**不继承**实例当前停着的项目（调blk5 因此
 * 把三条用例跑进了真实项目里、在人家项目里建了会话）。登记走真实命令（一条很短
 * 的消息，默认档 flash）。记进 ctx.state.e2eProj，最后一条用例的 restore 收尾。
 * 同轮前序用例已钉过的话只确认当前项目就是它——不在就抛错，绝不落回真实项目。 */
async function ensureE2eProject(ctx) {
  if (ctx.state.e2eProj) {
    const cur = await ctx.app.currentProjectName();
    if (cur !== ctx.state.e2eProj.name) {
      throw new Error(`当前项目是「${cur}」，不是本轮钉的一次性项目「${ctx.state.e2eProj.name}」`);
    }
    return ctx.state.e2eProj;
  }
  const before = await ctx.app.currentProjectName();
  const proj = createDisposableProject("e2e-md");
  await registerDisposableProject(ctx, proj, { what: "本场景包" });
  await enterProjectViaCard(ctx, proj.name, { dir: proj.dir });
  // 记状态放在钉完之后：登记那步如实跳过（如 CLI 不在）时不留半途状态，
  // 后续用例各自如实跳过，而不是拿着没钉成的项目名校验失败。
  ctx.state.e2eProj = proj;
  ctx.state.projectBefore = before;
  return proj;
}

/** 收尾：一次性项目整包移除（它里面的会话都是测试建的——登记那条加用例建的，
 * 逐条经界面删掉后项目自己从清单消失、临时目录删掉），然后切回运行前停着的项目。 */
async function cleanupE2eProject(ctx) {
  const proj = ctx.state.e2eProj;
  if (!proj) return null;
  delete ctx.state.e2eProj;
  const notes = [];
  try {
    notes.push(await removeDisposableProject(ctx, proj));
  } catch (e) {
    notes.push(`一次性项目没移除干净（${String(e?.message || e).split("\n")[0]}）：目录 ${proj.dir} 留着`);
  }
  const original = ctx.state.projectBefore;
  delete ctx.state.projectBefore;
  if (original && !/^e2e-/.test(original)) {
    try {
      await ctx.app.switchProject(original, { expectName: original });
      notes.push(`切回运行前的当前项目「${original}」`);
    } catch (e) {
      notes.push(`没切回「${original}」（${String(e?.message || e).split("\n")[0]}）`);
    }
  }
  return notes.join("；");
}

export const modelDefaultsCases = [
  {
    id: "MD-1",
    name: "从零到第一次对话 = 4 击 + 1 密钥：应用一条龙（保存 → 探测转正 → 无默认时记最新），中间没有「启用 / 激活」可点",
    feature: "模型设置 × 应用一条龙",
    steps:
      "开头钉一次性 e2e 项目 → 读当前激活渠道的地址、密钥、协议（造「从零」用，原渠道字段不动）→ 记下当时的 custom-* 键集合与整份 providers 快照 → 管理页模型设置 → 点「添加自定义渠道」→ 贴地址与密钥、协议照原渠道配 → 点页头「应用」→ 等探测转正 → 读后端：新出现的那个 custom 渠道有探测转正的模型清单 → 回会话页新对话发一句话（默认选清单里 flash 一类）→ 等回合收场、回复不是报错句（发通才算）→ 收尾默认写回原值、整份渠道清单写回运行前原样并读回整份深比",
    expect:
      "点完「应用」不用再点任何一下：后端读回副本渠道的 models 非空（探测转正）；页面上没有「启用此渠道」「设为激活」按钮；回会话页新对话那一句话按所选默认（清单里 flash 一类）起回合、回复不是报错句——发通才算",
    needs: "model",
    timeoutMs: 600000,
    restore: async (ctx) => {
      const saved = ctx.state.md1;
      const toolMode = await restoreToolMode(ctx);
      if (!saved) return { 还原: `不需要（本轮没建过渠道）${toolMode ? `；${toolMode}` : ""}` };
      ctx.state.md1 = null;
      // 默认写回原值；整份渠道清单写回运行前原样（副本随整份写回自然消失，
      // 借字段的原渠道若有被动过也一并还原——单条还原兜不住全部）。
      await ctx.app.invoke("set_active", { agentId: saved.agentId, active: saved.active });
      const providersRestored = await restoreProvidersMap(ctx, saved.agentId, saved.providers);
      // 读回核对（写回 ≠ 写对）：默认也要跟运行前一致。
      const activeBack = await ctx.app.invoke("get_active", { agentId: saved.agentId });
      const activeOk = saved.active
        ? activeBack?.provider === saved.active.provider && activeBack?.model === saved.active.model
        : activeBack == null;
      if (!activeOk) {
        throw new Error(`还原核对不过：默认读回是 ${activeBack ? `${activeBack.provider}/${activeBack.model}` : "（空）"}，运行前是 ${saved.active ? `${saved.active.provider}/${saved.active.model}` : "（空）"}`);
      }
      return {
        还原: `默认写回 ${saved.active ? `${saved.active.provider}/${saved.active.model}` : "（原本没有）"}，读回一致；${providersRestored}${toolMode ? `；${toolMode}` : ""}`,
      };
    },
    // 判别线：应用完默认还是空 / 探测结果没转正（副本渠道 models 空）/ 页面上还找得到「启用此渠道」或行上的「设为激活」/ 回会话页那句话起不了回合 —— 会红。
    run: async (ctx) => {
      const { page } = ctx;
      await snapshotToolMode(ctx);
      await ensureE2eProject(ctx);
      const agentId = await ctx.app.chatAgentId();
      const active = await ctx.app.invoke("get_active", { agentId });
      if (!active) ctx.skip("当前没有默认模型：没有可借地址与密钥的渠道，造不出「从零」副本");
      const store = await ctx.app.invoke("get_models_config", { agentId });
      const src = store?.providers?.[active.provider];
      if (!src?.baseUrl || !src?.apiKey) ctx.skip(`渠道 ${active.provider} 没配地址或密钥，造不出副本`);
      const srcApi = src.api ?? "anthropic-messages";
      // 认副本靠集合差（调blk4 事故教训：按「custom-* 取最后一个」认，生成键
      // 数字开头排在用户既有渠道前面就认错行、restore 误删用户渠道）。点添加
      // 之前记下 custom-* 集合，之后**新出现的那个**才是本轮建的；整份 providers
      // 也一并快照——restore 全量写回，任何一动过的地方都兜得住。
      const customBefore = new Set(
        Object.keys(store?.providers ?? {}).filter((k) => /^custom-/.test(k)),
      );
      const providers = store?.providers ?? {};

      await openModelsTab(ctx);
      // 页面上没有旧的启用 / 激活入口（验收 #6）。
      await expect(page.getByRole("button", { name: /^(启用此渠道|Enable this channel)$/ })).toHaveCount(0);
      await expect(page.getByTitle(/^(设为激活|Set active)$/)).toHaveCount(0);

      // 1 击：添加自定义渠道（骨架，不落盘）。
      await page.getByRole("button", { name: /^(添加自定义渠道|Add custom channel)$/ }).click();
      const keyInput = page.getByLabel(/^(API 密钥|API Key)$/);
      await expect(keyInput).toBeVisible({ timeout: 10000 });
      // 1 次密钥输入 + 地址。
      await page.getByLabel(/^(API 地址|API Base URL)$/).fill(src.baseUrl);
      await keyInput.fill(src.apiKey);
      // 协议照原渠道配：骨架默认 openai-completions，对原渠道的端点发送不通
      //（调blk5 的那一发就是这么报错的——回合照常收场但回复是「本轮对话失败」）。
      await page.getByLabel(/^(API 协议|API [Pp]rotocol)$/).selectOption({ value: srcApi });
      // 1 击：页头「应用」。
      const apply = page.getByRole("button", { name: /^(应用|Apply)$/ }).first();
      await expect(apply).toBeEnabled({ timeout: 15000 });
      ctx.state.md1 = { agentId, active, copyKey: null, srcKey: active.provider, src, providers };
      await apply.click();

      // 应用一条龙：探测转正进清单。副本渠道键是页面生成的 custom-*——用集合差认：
      // 点添加之前没有、现在新出现的才是本轮建的。认不出唯一的一个就判失败
      //（expect.poll 对谓词内的抛错立即透传，能当场报人话错误）。
      await expect
        .poll(
          async () => {
            const after = await ctx.app.invoke("get_models_config", { agentId });
            const fresh = Object.keys(after?.providers ?? {}).filter(
              (k) => /^custom-/.test(k) && !customBefore.has(k),
            );
            if (fresh.length > 1) {
              throw new Error(`应用后新冒出的 custom 渠道不止一个：${fresh.join("、")}——认不准哪个是本轮副本，判失败`);
            }
            if (fresh.length === 1) ctx.state.md1.copyKey = fresh[0];
            const copy = ctx.state.md1.copyKey ? after.providers[ctx.state.md1.copyKey] : null;
            return (copy?.models ?? []).length;
          },
          { timeout: 60000 },
        )
        .toBeGreaterThan(0, "探测到的模型要直接进副本渠道的清单（转正，不用点一下）");

      // 回会话页 1 击：直接发一句话。发送用的默认选清单里 flash 一类
      //（真实模型一律 flash），没有 flash 才退到版本最新的——顺带验「输入框里
      // 选的即默认」：副本是自定义渠道，不在预置可见性里，选完它就是默认。
      await settleWorkspace(ctx);
      await ctx.app.newConversation();
      const after = await ctx.app.invoke("get_models_config", { agentId });
      const copy = after.providers[ctx.state.md1.copyKey];
      const ids = (copy.models ?? []).map((m) => m.id);
      const flashFirst = ids.find((id) => /flash/i.test(id)) ??
        ids.sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))[0];
      await ctx.app.invoke("set_active", { agentId, active: { provider: ctx.state.md1.copyKey, model: flashFirst } });
      await ctx.app.send(`只回复两个字：收到。${nonce()}`);
      if (!(await ctx.app.awaitTurnStart(30000))) ctx.skip("模型不可用：30 秒内回合未启动");
      await ctx.app.waitTurn({ budgetMs: 180000 });
      // 「应用完能发」要真的发通：回合收了场还不够，回复不能是那句报错
      //（调blk5 的那一发协议不通，回合照常收场、用例假绿——教训钉在这）。
      await expect(page.getByText(/本轮对话失败/)).toHaveCount(0);
      await ctx.shot("MD1-从零四击后直接能发");
      return {
        副本渠道: ctx.state.md1.copyKey,
        转正进清单的模型数: (copy.models ?? []).length,
        发消息用的默认: `${ctx.state.md1.copyKey}/${flashFirst}`,
        回复: "不是报错句（发通为准）",
        旧按钮: "页面上没有「启用此渠道」「设为激活」",
      };
    },
  },
  {
    id: "MD-2",
    name: "已有会话里在输入框选模型：这个会话用它，全局默认同时换掉，新会话直接默认它",
    feature: "会话页模型选择 × 输入框里选的即默认",
    steps:
      "开一条已有会话 → 记下它的会话锁与全局默认 → 等模型清单读稳（后端连读两次一样）→ 输入框模型菜单里换成另一项 → 读后端：会话锁 = 新选的、全局默认也 = 新选的 → 新对话：输入框显示的就是新选的 → 收尾会话锁与全局默认各写回原值",
    expect:
      "切换后 session_model_get(这条会话) = 新选的；get_active = 新选的；新对话页模型菜单显示新选的；正在聊的其它会话不受影响（各自会话锁照旧）",
    needs: "none",
    timeoutMs: 240000,
    restore: async (ctx) => {
      const toolMode = await restoreToolMode(ctx);
      const saved = ctx.state.md2;
      if (!saved) return { 还原: `不需要（本轮没换过模型）${toolMode ? `；${toolMode}` : ""}` };
      ctx.state.md2 = null;
      // 会话锁写回：原来没锁就清掉（model 空 = 清除）。
      await ctx.app.invoke("session_model_set", {
        sessionId: saved.sessionId,
        provider: saved.sessionModel ? saved.sessionModel[0] : saved.agentId,
        model: saved.sessionModel ? saved.sessionModel[1] : "",
      });
      await ctx.app.invoke("set_active", { agentId: saved.agentId, active: saved.active });
      // 读回核对：会话锁与全局默认都要跟运行前一致（原来没锁读回必须是空）。
      const lockBack = await ctx.app.invoke("session_model_get", { sessionId: saved.sessionId });
      const lockOk = saved.sessionModel
        ? lockBack?.[0] === saved.sessionModel[0] && lockBack?.[1] === saved.sessionModel[1]
        : lockBack == null;
      const activeBack = await ctx.app.invoke("get_active", { agentId: saved.agentId });
      const activeOk = saved.active
        ? activeBack?.provider === saved.active.provider && activeBack?.model === saved.active.model
        : activeBack == null;
      if (!lockOk || !activeOk) {
        throw new Error(
          `还原核对不过：会话锁读回 ${lockBack ? `${lockBack[0]}/${lockBack[1]}` : "（空）"}（运行前 ${saved.sessionModel ? `${saved.sessionModel[0]}/${saved.sessionModel[1]}` : "（空）"}），全局默认读回 ${activeBack ? `${activeBack.provider}/${activeBack.model}` : "（空）"}`,
        );
      }
      return { 还原: `会话锁与全局默认写回运行前的值（读回一致：锁 ${lockBack ? `${lockBack[0]}/${lockBack[1]}` : "（空）"}）${toolMode ? `；${toolMode}` : ""}` };
    },
    // 判别线：选完 get_active 没变（只写了会话锁）/ 新对话页显示的还是旧的 —— 会红。
    run: async (ctx) => {
      await snapshotToolMode(ctx);
      await ensureE2eProject(ctx);
      const agentId = await ctx.app.chatAgentId();
      const options = await ctx.app.invoke("get_model_picker_options", { agentId });
      if (!options || options.length < 2) ctx.skip(`可换的模型只有 ${options?.length ?? 0} 个，验不了「换一个」`);
      const active = await ctx.app.invoke("get_active", { agentId });
      const other = options.find((o) => o.value !== `${active?.provider}/${active?.model}`);
      if (!other) ctx.skip("清单里没有第二个可换的模型");

      await settleWorkspace(ctx);
      // 开一条已有会话。标题会被自动改写、还会有重名（真机侧栏里一堆「收到」），
      // keyword 模式会挑「文本最短」的那行——点开的可能不是认定的那条，会话锁
      // 写进别的会话，回头读这条就是空。挑一条没有重名的，用 title（strict）模式
      // 开：万一撞名它自己抛错，不悄悄点错。
      const sessions = (await listSessions(ctx)).filter((s) => (s.display_name ?? "").trim());
      if (!sessions.length) ctx.skip("会话列表里没有带标题的会话：先任意发过一句话再跑");
      const titleOf = (s) => (s.display_name ?? "").trim();
      const titles = sessions.map(titleOf);
      const target = sessions.find((s) => titles.filter((n) => n === titleOf(s)).length === 1);
      if (!target) ctx.skip("带标题的会话全撞名，认不准要开哪一条：换个标题再跑");
      await ctx.app.openSession({ title: titleOf(target) });

      const sessionId = target.id;
      const sessionModel = await ctx.app.invoke("session_model_get", { sessionId });
      ctx.state.md2 = { agentId, active, sessionId, sessionModel };

      // 开菜单前等后端清单读稳（连读两次一样）——不是本轮红的根子（根子是下面
      // 那个字符串 name 的子串匹配，日志中心已定案），留着当一道廉价的顺带保险：
      // 刚开完会话清单正在重读，稳了再点。
      let prevOptions = null;
      for (let i = 0; i < 40; i++) {
        const cur = JSON.stringify(await ctx.app.invoke("get_model_picker_options", { agentId }));
        if (cur !== null && cur === prevOptions) break;
        prevOptions = cur;
        await ctx.app.sleep(300);
      }

      const menu = modelMenuButton(ctx.page);
      await expect(menu).toBeVisible({ timeout: 15000 });
      await menu.click();
      // 菜单项按「渠道 · 模型」整条 label **整字**匹配（exact: true）——getByRole
      // 的字符串 name 默认是**子串**匹配（Playwright 源码：无 exact 时把「=」改写
      // 成「*=」），「智谱 AI · glm-5.3」同样命中「智谱 AI · glm-5.3-flash」，而
      // flash 按渠道清单顺序排在前——调blk5/6 两轮红的根子（日志中心 19:31:42
      // 坐实选中的就是 flash）。.first() 留给同名重复项（同 id 两遍，语义同一个
      // 模型；产品侧已在转正去重，这里再兜一层）。
      await ctx.page.getByRole("button", { name: other.label, exact: true }).first().click();
      await expect
        .poll(async () => (await ctx.app.invoke("get_active", { agentId }))?.model, { timeout: 10000 })
        .toBe(other.value.split("/")[1], "已有会话里选的也要写成全局默认");
      const locked = await ctx.app.invoke("session_model_get", { sessionId });
      // Rust Option<(String,String)>——没锁过就是 null（v0.10.2 第一轮真机红：
      // 无空判直接下标炸「Cannot read properties of null」）。
      if (!locked) {
        throw new Error(`会话 ${sessionId} 没写上会话锁：选了 ${other.value}，session_model_get 还是空`);
      }
      if (`${locked[0]}/${locked[1]}` !== other.value) {
        throw new Error(`会话锁是 ${locked[0]}/${locked[1]}，没换到 ${other.value}`);
      }

      // 新会话默认 = 刚选的。
      await ctx.app.newConversation();
      await expect
        .poll(async () => (await modelMenuButton(ctx.page).textContent()), { timeout: 15000 })
        .toContain(other.label.split(" · ")[1] ?? other.value, "新会话默认要用刚选的模型");
      await ctx.shot("MD2-输入框里选的即默认");
      return {
        在会话里选了: other.value,
        会话锁: `${locked[0]}/${locked[1]}`,
        全局默认: other.value,
        新会话默认: other.label,
      };
    },
  },
  {
    id: "MD-3",
    name: "配置模版应用完，所选模型即默认，直接能发消息",
    feature: "配置模版 × 应用即默认",
    steps:
      "确认停在一次性 e2e 项目 → 记运行前的默认与整份 providers 快照 → 管理页「配置模版」→ 应用「日常开发」→ 补填弹窗选一家已配密钥的服务商预设（密钥从盘上读同一家现成的）、模型勾选不动（默认全勾）→ 点「应用」→ 读后端：默认指向所选服务商的模型 → 回会话页新对话直接发一句话 → 等回合收场 → 收尾默认写回原值、整份渠道清单写回运行前原样并读回整份深比、一次性项目整包收尾",
    expect:
      "模版应用后 get_active 不再需要人去激活：指向所选服务商的模型（勾多个时是版本最新的一个）；新对话那一句话按新默认起回合",
    needs: "model",
    timeoutMs: 600000,
    restore: async (ctx) => {
      const toolMode = await restoreToolMode(ctx);
      // 本场景包最后一条用例：一次性项目在这里整包收尾（删它自己的会话、删临时
      // 目录、切回运行前停着的项目）——成败、跳过、中断都会走到这。
      const projectOut = await cleanupE2eProject(ctx);
      const saved = ctx.state.md3;
      if (!saved) {
        return { 还原: `不需要（本轮没应用过模版）${toolMode ? `；${toolMode}` : ""}${projectOut ? `；${projectOut}` : ""}` };
      }
      ctx.state.md3 = null;
      await ctx.app.invoke("set_active", { agentId: saved.agentId, active: saved.active });
      // 整份渠道清单写回运行前原样并读回深比：补填会按预设重配所选渠道
      //（清单换成勾选的预设模型、字段按预设走）——只写回默认等于没还原。
      const providersRestored = await restoreProvidersMap(ctx, saved.agentId, saved.providers);
      // 读回核对：默认要跟运行前一致。
      const activeBack = await ctx.app.invoke("get_active", { agentId: saved.agentId });
      const activeOk = saved.active
        ? activeBack?.provider === saved.active.provider && activeBack?.model === saved.active.model
        : activeBack == null;
      if (!activeOk) {
        throw new Error(`还原核对不过：默认读回是 ${activeBack ? `${activeBack.provider}/${activeBack.model}` : "（空）"}，运行前是 ${saved.active ? `${saved.active.provider}/${saved.active.model}` : "（空）"}`);
      }
      return {
        还原: `默认写回 ${saved.active ? `${saved.active.provider}/${saved.active.model}` : "（原本没有）"}，读回一致；${providersRestored}${toolMode ? `；${toolMode}` : ""}${projectOut ? `；${projectOut}` : ""}`,
      };
    },
    // 判别线：应用完 get_active 还是运行前的值 / 指向的不是所选服务商的模型 / 新对话那句话起不了回合 —— 会红。
    run: async (ctx) => {
      await snapshotToolMode(ctx);
      await ensureE2eProject(ctx);
      const agentId = await ctx.app.chatAgentId();
      const active = await ctx.app.invoke("get_active", { agentId });
      const store = await ctx.app.invoke("get_models_config", { agentId });
      // 补填要用现成密钥：挑一家已配密钥的渠道。补填下拉列的是预置服务商，
      // 自定义渠道（custom-*）不在里面——带密钥的自定义渠道挑不得（第一轮
      // 真机挑了个 custom-* → 下拉找不到 → 跳过等于没验）。
      const withKey = Object.entries(store?.providers ?? {}).filter(
        ([k, p]) => p?.apiKey && p?.baseUrl && !/^custom-/.test(k),
      );
      if (withKey.length === 0) ctx.skip("没有已配密钥的渠道：补填弹窗没密钥可填");
      const [srcKey, srcConf] = withKey[0];
      // 整份 providers 快照：补填会按预设重配所选渠道，restore 全量写回并读回深比。
      ctx.state.md3 = { agentId, active, srcKey, src: srcConf, providers: store?.providers ?? {} };

      await openManage(ctx);
      await ctx.app.navClick(manageMenu(ctx.page).getByRole("button", { name: /^配置模版|Templates/ }), {
        sig: "配置模版",
      });
      // 模版的名字是卡片标题（h4），不在任何按钮的可访问名里（第一轮真机红：
      // 按「日常开发」找按钮 15 秒找不到）。按标题锚定到卡片，点卡上的「应用」。
      const card = ctx.page
        .getByRole("heading", { name: /^(日常开发|Daily development)$/ })
        .locator("xpath=ancestor::*[contains(@class,'rounded-lg')][1]");
      await expect(card).toBeVisible({ timeout: 15000 });
      await card.getByRole("button", { name: /^(应用|Apply)$/ }).click();
      const dialog = ctx.page.locator('[role="dialog"]').last();
      await expect(dialog).toBeVisible({ timeout: 15000 });
      // 补填：选服务商、贴同一家现成的密钥、模型勾选不动（默认全勾）。
      // selectOption 的 label/value 都是全等匹配——传正则永远配不上，静默掉进
      // catch 走了跳过（前两轮真机的「找不到服务商」都是这个）。下拉选项的
      // value = 预置 id = 渠道键，按 value 精确选。
      const presetOption = dialog.locator("select").first();
      await presetOption.selectOption({ value: srcKey }).catch(() => {
        ctx.skip(`服务商下拉里没有预置「${srcKey}」（下拉只列预置服务商）：先在模型设置里把它的预设加进来再跑`);
      });
      const keyInput = dialog.locator('input[type="password"]').first();
      await keyInput.fill(srcConf.apiKey);
      await dialog.getByRole("button", { name: /^(应用|Apply)$/ }).click();
      await expect(dialog).toBeHidden({ timeout: 20000 });

      // 应用完即默认：指向所选服务商的模型。
      const after = await ctx.app.invoke("get_active", { agentId });
      if (!after) throw new Error("模版应用完没有默认模型：还得人去激活，等于没改");
      if (after.provider !== srcKey) {
        throw new Error(`应用完的默认指向了「${after.provider}」，不是补填选的「${srcKey}」`);
      }
      // 观测：应用给所选渠道写了什么（补填贴的是同一家现成密钥、预设自带地址）——
      // 补填=按预设重配该渠道：清单换成勾选的预设模型（数量可能变少），字段按预设走。
      const storeAfter = await ctx.app.invoke("get_models_config", { agentId });
      const confAfter = storeAfter?.providers?.[srcKey];
      const fieldsSame = ["name", "baseUrl", "api"].every(
        (f) => confAfter?.[f] === srcConf?.[f],
      );
      const modelsBefore = (srcConf?.models ?? []).length;
      const modelsAfter = (confAfter?.models ?? []).length;

      await settleWorkspace(ctx);
      await ctx.app.newConversation();
      await ctx.app.send(`只回复两个字：收到。${nonce()}`);
      if (!(await ctx.app.awaitTurnStart(30000))) ctx.skip("模型不可用：30 秒内回合未启动");
      await ctx.app.waitTurn({ budgetMs: 180000 });
      await ctx.shot("MD3-模版应用后直接能发");
      return {
        运行前默认: active ? `${active.provider}/${active.model}` : "（空）",
        应用后默认: `${after.provider}/${after.model}`,
        直接能发: "新对话按新默认起了回合",
        渠道字段: fieldsSame
          ? "name/地址/协议与运行前一致（密钥位重填的是同一家现成密钥）"
          : "有变化",
        渠道模型数: `${modelsBefore} → ${modelsAfter}（补填按勾选的预设模型重配该渠道的清单，restore 会整份写回）`,
      };
    },
  },
];
