/**
 * 积木：v0.10.0 需求6 §六 / 需求13——扩展包页签的开关、扩展更新后仍显示可更新（装包后反馈，2026-12-06）。
 * 对应需求6 `tests/06-测试清单.md` §六 的 EG-1、需求13 `tests/06-测试清单.md` 的 UG-1。
 *
 * 不需要模型：
 * - R6-EG1a  扩展包页签：每张卡有开关（git 源的卡没有）；开着的卡开关是开；关着的卡开关是关、带「已禁用」；页签上的数字 = 卡数（只读）
 * - R6-EG1b  关一个扩展包 → 卡还在（开关关、「已禁用」）→ 离开再进插件中心仍是关 → 打开恢复
 * 需要联网：
 * - R13-UG1  内置扩展包「卸载更新」→ 卡上只显示当前版本（不自动检查更新、「卸载更新」按钮收起）→
 *            点「检查更新」→ 显示可更新 → 点「更新」→ 卡上回到原版本（不自动复查）
 *
 * EG1b / UG1 走的是真实路径，会改真实环境（引擎设置里的扩展注册、登记簿、启停闸门，UG1 还有实装目录），所以单独成
 * 场景包 `v0100-extpkg`、不并进 full，点名才跑。两条都用读命令在开始时记一份状态，做完核对「结束 = 开始」；中途
 * 失败 / 超时 / 中断时由还原动作把它打开 / 更新回去，再核对一次，差在哪如实报出来。
 * 只走用户能走的路；CDP 只调读命令（readState 里的五个 + extension_check_update）。
 * UG1 只做「卸载更新 → 更新」能原路走回来的那种（实装版本 ≠ 内置版本，且实装的就是 npm 上的最新版）；只有「更新」可点的
 * 情况会把包升到新版、退不回去，不在本用例里做。「卸载更新」要是弹出「能力重叠」确认卡，按「取消」并如实跳过——
 * 继续安装会停用别的扩展，不在本用例范围内（取消时实装目录已被换成内置版本，还原动作会把原版本装回来）。
 */
import { expect } from "../lib-pw.mjs";
import { manageMenu, openManage } from "./common-v0100.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 包名 → 启停闸门插件 id。镜像后端 `agent/plugin.rs` 的 `PI_PACKAGE_PLUGIN_MAP`，只用来核对「关掉之后谁跟着变」——
 *  后端改了映射，这里会报「不相关的插件跟着变了」，照着改即可。 */
const GATE_OF = new Map([
  ["pi-subagents", "jishu-subagent"],
  ["@juicesharp/rpiv-ask-user-question", "interactive-qa"],
  ["@juicesharp/rpiv-todo", "pi-todo"],
  ["pi-lens", "pi-lens"],
  ["pi-web-access", "pi-web-access"],
]);

/** 源串 → 包名（`npm:@scope/pkg@1.2.3` / `npm:pkg@1.0.0` / `npm:pkg`），与页面 `packageKeyOf` 同一规则。 */
function pkgOf(source) {
  const rest = String(source).replace(/^npm:/, "");
  const m = rest.match(/^(@[^/]+\/[^@]+|[^@]+)@.*$/);
  return m ? m[1] : rest;
}

/** 源串上的版本号；没写版本返回 null。 */
function verOfSource(source) {
  const m = String(source).match(/^(?:@[^/]+\/[^@]+|[^@]+)@(.+)$/);
  return m ? m[1] : null;
}

/** 现状（全是读命令）：引擎配置里注册着的扩展源、登记簿、插件启停与显示名、实装版本、内置钉定版本。 */
async function readState(ctx) {
  const [sources, registry, plugins, versions, pins] = await Promise.all([
    ctx.app.invoke("pi_package_installed_sources"),
    ctx.app.invoke("extension_registry_list"),
    ctx.app.invoke("plugin_list"),
    ctx.app.invoke("pi_package_installed_versions"),
    ctx.app.invoke("pi_package_builtin_pins"),
  ]);
  const list = Array.isArray(plugins?.plugins) ? plugins.plugins : [];
  return {
    sources: (Array.isArray(sources) ? sources : []).map(String),
    entryOf: new Map((Array.isArray(registry) ? registry : []).map((e) => [String(e?.pkg_key ?? ""), e])),
    onOf: new Map(list.map((p) => [String(p?.id ?? ""), !!p?.enabled])),
    // 插件 id → 界面上叫它的名字（确认弹窗里用的是显示名，没有显示名才是 id）
    nameOf: new Map(list.map((p) => [String(p?.id ?? ""), String(p?.display_name || p?.id || "")])),
    versions: versions && typeof versions === "object" ? versions : {},
    pinOf: new Map((Array.isArray(pins) ? pins : []).map((p) => [String(p?.package ?? ""), p])),
  };
}

const sourceOf = (state, pkg) => state.sources.find((s) => pkgOf(s) === pkg) ?? null;

/** 页签里该有哪些卡：引擎配置里注册着的（npm 和 git 都算，页面按源串全列）∪ 登记簿里记着停用的（按包去重）——
 *  与页面 extSources 同一口径。git 源的卡按源串整个当「包名」。 */
function expectedCards(state) {
  const out = [];
  const seen = new Set();
  for (const source of state.sources) {
    const key = source.startsWith("npm:") ? pkgOf(source) : source;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ key, isNpm: source.startsWith("npm:") });
  }
  for (const entry of state.entryOf.values()) {
    const source = String(entry?.source ?? "");
    if (entry?.state !== "disabled" || !source.startsWith("npm:") || seen.has(pkgOf(source))) continue;
    seen.add(pkgOf(source));
    out.push({ key: pkgOf(source), isNpm: true });
  }
  return out;
}

/** 两份状态哪里不一样（给「结束 = 开始」的核对用）；一样返回空数组。
 *  实装版本表里还有提升上来的传递依赖，npm 重装可能顺带改它们的版本——需要精确核对时用 mentionOf 过滤。 */
function diffState(a, b) {
  const out = [];
  for (const s of a.sources) if (!b.sources.includes(s)) out.push(`引擎配置里少了「${s}」`);
  for (const s of b.sources) if (!a.sources.includes(s)) out.push(`引擎配置里多了「${s}」`);
  for (const [id, on] of a.onOf) {
    if (b.onOf.get(id) === on) continue;
    out.push(`插件「${id}」${on ? "开着" : "关着"} → ${b.onOf.has(id) ? (b.onOf.get(id) ? "开着" : "关着") : "不见了"}`);
  }
  for (const id of b.onOf.keys()) if (!a.onOf.has(id)) out.push(`插件清单里多了「${id}」`);
  for (const [pkg, v] of Object.entries(a.versions)) {
    if (b.versions[pkg] !== v) out.push(`「${pkg}」实装版本 ${v} → ${b.versions[pkg] ?? "读不到"}`);
  }
  return out;
}

// ── 界面定位 ──

const dialogOf = (page) => page.getByRole("alertdialog").or(page.getByRole("dialog")).first();
const extTabButton = (page) => page.getByRole("button", { name: /^扩展包/ });
/** 扩展包卡 = 包名那行文字往上第一个圆角容器。 */
const cardOf = (page, pkg) =>
  page
    .locator(`span.font-mono[title=${JSON.stringify(pkg)}]`)
    .first()
    .locator("xpath=ancestor::*[contains(@class,'rounded-lg')][1]");
/** 卡右上角的版本号（文字是 `v1.2.3`；「→ v1.2.3」那个更新箭头不以 v 开头，不会匹配）。 */
const versionText = (card) => card.locator("span", { hasText: /^v\d+(\.\d+)*\s*$/ }).first();

/** 这张卡上的更新态（界面）：有「更新」钮 = 可更新；写着「最新」= 最新；都没有 = 还没检查（动作做完就该是这个）。 */
async function markerOf(card) {
  if (await card.getByRole("button", { name: "更新", exact: true }).count()) return "可更新";
  if (await card.getByText("最新", { exact: true }).count()) return "最新";
  return "无";
}

async function openExtTab(ctx) {
  const { page } = ctx;
  await openManage(ctx);
  await ctx.app.navClick(page.getByRole("button", { name: "插件中心", exact: true }), { sig: "插件" });
  await sleep(900);
  await ensureExtTab(ctx);
}

async function ensureExtTab(ctx) {
  const { page } = ctx;
  await expect(page.getByRole("button", { name: "已安装", exact: true }), "插件中心的「已安装」").toBeVisible({ timeout: 10000 });
  await expect(extTabButton(page), "「扩展包」页签").toBeVisible({ timeout: 10000 });
  await extTabButton(page).click();
  await sleep(700);
}

/** 离开插件中心再回来（用户说的「重新进入」）。模型设置页上有渠道信息，这一步不截图。 */
async function reenterPluginCenter(ctx) {
  const { page } = ctx;
  await ctx.app.navClick(manageMenu(page).getByRole("button", { name: /^模型设置/ }), { sig: "模型设置" });
  await sleep(900);
  await ctx.app.navClick(page.getByRole("button", { name: "插件中心", exact: true }), { sig: "插件" });
  await sleep(1200);
  await ensureExtTab(ctx);
}

/** 点掉确认卡（点「取消」，点不到按 Esc），等它关上。 */
async function cancelDialog(ctx) {
  const dialog = dialogOf(ctx.page);
  const cancel = dialog.getByRole("button", { name: "取消", exact: true });
  if (await cancel.count()) await cancel.first().click();
  else await ctx.page.keyboard.press("Escape");
  await expect(dialog, "确认卡应已关上").toBeHidden({ timeout: 5000 });
}

/** 等卡上的版本号变成指定值（动作做完、界面重读之后才会变）；中途弹出确认卡就停下交给调用方。 */
async function waitVersion(page, card, version, timeoutMs) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (await dialogOf(page).isVisible().catch(() => false)) return "dialog";
    const text = await versionText(card).textContent().catch(() => null);
    if (text?.trim() === `v${version}`) return "ok";
    await sleep(400);
  }
  return "timeout";
}

const shownVersion = async (card) => (await versionText(card).textContent().catch(() => "(读不到)"))?.trim() ?? "(读不到)";

/** 卡上的动作做完没有：「卸载更新 / 卸载」那个钮忙的时候是灰的；做完后在（可点）或整个收起（已是内置版本，
 *  按用户裁决收起按钮）都算完。调用前版本号已经变到目标值（动作做完界面重读之后才会变），这里只是等忙态撤掉——
 *  「收起也算完」不能反过来说「按钮没回来也对」，那由各自后面 toHaveCount 的断言管。 */
async function waitCardSettled(card, name, timeoutMs = 30000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const btn = card.getByRole("button", { name });
    if ((await btn.count()) === 0) return;
    let enabled = false;
    try {
      enabled = await btn.first().isEnabled();
    } catch {
      // 按钮刚好在重渲染间隙被撤掉，下一轮再看
    }
    if (enabled) return;
    await sleep(400);
  }
  throw new Error(`卡上的动作 ${timeoutMs}ms 内没做完（按钮一直灰着）`);
}

/** 还原动作要用的东西：用例中断时留着包名和开始时的状态，用例自己核对通过后清掉。 */
let held = null;

// ── 需求6 §六 扩展包页签的开关 ──

export const extensionPackageCases = [
  {
    id: "R6-EG1a",
    name: "扩展包页签：npm 包每张卡有开关、开关与登记簿一致，git 源的卡没有开关；关着的卡带「已禁用」",
    feature: "扩展包页签的开关",
    steps: "进插件中心 → 已安装 → 扩展包页签 → 逐张卡看开关和徽标 → 对照页签上的数字",
    expect: "注册着的 + 登记簿里记着停用的包各有一张卡；npm 包每张卡一个开关，git 源的卡没有开关；登记簿说开着的开关是开，说停用的开关是关、卡上有「已禁用」；页签上的数字 = 卡数",
    needs: "none",
    run: async (ctx) => {
      const { page } = ctx;
      const state = await readState(ctx);
      const expected = expectedCards(state);
      if (!expected.length) ctx.skip("扩展包页签是空的（引擎配置里没有扩展包，登记簿里也没有停用的）");
      await openExtTab(ctx);
      let offCount = 0;
      let gitCount = 0;
      for (const { key, isNpm } of expected) {
        const card = cardOf(page, key);
        await expect(card, `「${key}」的卡`).toBeVisible({ timeout: 10000 });
        const sw = card.getByRole("switch");
        if (!isNpm) {
          // git 源不在登记簿 / 启停闸门那套体系里：卡在，但没有开关（给了也只是点了没反应）
          gitCount += 1;
          await expect(sw, `git 源「${key}」不该有开关`).toHaveCount(0);
          continue;
        }
        await expect(sw, `「${key}」的开关`).toHaveCount(1);
        const on = state.entryOf.get(`npm:${key}`)?.state !== "disabled";
        await expect(sw, `「${key}」的开关状态`).toHaveAttribute("aria-checked", on ? "true" : "false");
        const badge = card.getByText("已禁用", { exact: true });
        if (on) await expect(badge, `开着的「${key}」不该带「已禁用」`).toHaveCount(0);
        else {
          await expect(badge, `关着的「${key}」应带「已禁用」`).toBeVisible();
          offCount += 1;
        }
      }
      const tabText = ((await extTabButton(page).textContent()) ?? "").replace(/\s+/g, "");
      const digits = tabText.match(/(\d+)$/);
      if (digits) {
        if (Number(digits[1]) !== expected.length) throw new Error(`页签上写着 ${digits[1]}，页签里的卡是 ${expected.length} 张`);
      } else ctx.warn?.(`页签上没有读到数字（「${tabText}」），页签计数没核对`);
      await ctx.shot("R6-EG1a-扩展包页签");
      return { 卡数: expected.length, 其中关着的: offCount, 其中git源: gitCount };
    },
  },
  {
    id: "R6-EG1b",
    name: "关一个扩展包：卡还在、开关是关 → 重进插件中心仍是关 → 打开恢复",
    feature: "扩展包页签的开关",
    steps: "记下现状 → 挑一个开着的 npm 扩展包（有启停闸门的优先）→ 点开关关掉 → 看卡、读后端 → 离开再进插件中心 → 看卡 → 点开关打开 → 看卡、读后端",
    expect: "关掉后卡还在、开关是关、带「已禁用」；引擎配置里不再注册它，登记簿记停用（没有替代者），它的启停闸门和依赖它的界面插件停用，别的插件不动；重进仍是关；打开后都恢复，结束时的状态与开始时逐项相同",
    needs: "none",
    run: async (ctx) => {
      const { page } = ctx;
      const before = await readState(ctx);
      // 候选只认 npm 包：git 源没有开关（后端启停只支持 npm）
      const on = [...new Set(before.sources.filter((s) => s.startsWith("npm:")).map(pkgOf))].filter(
        (pkg) => before.entryOf.get(`npm:${pkg}`)?.state !== "disabled",
      );
      if (!on.length) ctx.skip("没有开着的 npm 扩展包");
      // 挑哪个：有启停闸门的优先（关掉时闸门跟着停、打开时跟着恢复，这条最管用）；没有界面插件依赖它的优先（不弹确认）；
      // 同级里「实装版本 ≠ 内置版本」的优先（打开时登记的应是实装的那一版）；最后按包名。
      const depsOn = (pkg) => (before.entryOf.get(`npm:${pkg}`)?.adapters ?? []).filter((a) => a.enabled).map((a) => a.plugin_id);
      const rank = (pkg) => (GATE_OF.has(pkg) ? 0 : 10) + (depsOn(pkg).length ? 5 : 0);
      const updated = (pkg) => before.pinOf.has(pkg) && before.versions[pkg] && before.versions[pkg] !== before.pinOf.get(pkg)?.version;
      const pkg = [...on].sort((a, b) => rank(a) - rank(b) || Number(updated(b)) - Number(updated(a)) || a.localeCompare(b))[0];
      const gate = GATE_OF.get(pkg) ?? null;
      const deps = depsOn(pkg);
      held = { pkg, before };

      await openExtTab(ctx);
      const card = cardOf(page, pkg);
      const sw = card.getByRole("switch");
      await expect(sw, `「${pkg}」的开关`).toHaveAttribute("aria-checked", "true", { timeout: 10000 });
      await sw.click();
      if (deps.length) {
        const dialog = dialogOf(page);
        await expect(dialog, "关掉带界面插件的扩展前应弹确认").toBeVisible({ timeout: 5000 });
        const text = (await dialog.textContent()) ?? "";
        // 弹窗里叫这些插件用的是显示名（没有显示名才是 id）
        for (const id of deps) {
          const name = before.nameOf.get(id) ?? id;
          if (!text.includes(name)) throw new Error(`确认弹窗里没有提到界面插件「${name}」（${id}）：${text.slice(0, 200)}`);
        }
        await ctx.shot("R6-EG1b-关闭确认");
        await dialog.getByRole("button", { name: "仍然关闭", exact: true }).click();
      }
      await expect(sw, "关掉后的开关").toHaveAttribute("aria-checked", "false", { timeout: 30000 });
      await expect(sw, "动作做完后开关应能再点").toBeEnabled({ timeout: 30000 });
      await expect(card, "关掉的包应留在清单里").toBeVisible();
      await expect(card.getByText("已禁用", { exact: true }), "关掉的卡应带「已禁用」").toBeVisible();
      await ctx.shot("R6-EG1b-关掉后");

      const off = await readState(ctx);
      if (sourceOf(off, pkg)) throw new Error(`关掉后引擎配置里仍注册着「${sourceOf(off, pkg)}」`);
      const entry = off.entryOf.get(`npm:${pkg}`);
      if (entry?.state !== "disabled") throw new Error(`关掉后登记簿里它的状态是「${entry?.state ?? "没有这一条"}」，应为停用`);
      const stoppedBy = (entry.replaced_by ?? "").trim();
      if (stoppedBy !== "") throw new Error(`关掉后登记簿记的停用原因是「${stoppedBy}」，用户关的应为空`);
      // 跟着变的只能是它的启停闸门和依赖它的界面插件，方向都是 开 → 关
      const allowed = new Set([...(gate ? [gate] : []), ...entry.adapters.map((a) => a.plugin_id)]);
      const turnedOff = [...before.onOf].filter(([id, v]) => v && off.onOf.get(id) === false).map(([id]) => id);
      const turnedOn = [...off.onOf].filter(([id, v]) => v && before.onOf.get(id) === false).map(([id]) => id);
      const strangers = turnedOff.filter((id) => !allowed.has(id));
      if (strangers.length) throw new Error(`关掉「${pkg}」时，不相关的插件也停了：${strangers.join("、")}`);
      if (turnedOn.length) throw new Error(`关掉「${pkg}」时有插件被打开：${turnedOn.join("、")}`);
      if (gate && before.onOf.get(gate) && !turnedOff.includes(gate)) {
        throw new Error(`关掉「${pkg}」后它的启停闸门「${gate}」没有停用`);
      }
      if (gate && !before.onOf.has(gate)) ctx.warn?.(`插件清单里没有「${pkg}」的启停闸门「${gate}」，闸门这一半没核对`);

      await reenterPluginCenter(ctx);
      const back = cardOf(page, pkg);
      await expect(back, "重进后卡应还在").toBeVisible({ timeout: 10000 });
      await expect(back.getByRole("switch"), "重进后开关应仍是关").toHaveAttribute("aria-checked", "false");
      await expect(back.getByText("已禁用", { exact: true }), "重进后卡上应仍有「已禁用」").toBeVisible();
      await ctx.shot("R6-EG1b-重进后仍是关");

      await back.getByRole("switch").click();
      await expect(back.getByRole("switch"), "打开后的开关").toHaveAttribute("aria-checked", "true", { timeout: 30000 });
      await expect(back.getByText("已禁用", { exact: true }), "打开后不该再有「已禁用」").toHaveCount(0, { timeout: 10000 });
      const after = await readState(ctx);
      const drift = diffState(before, after);
      if (drift.length) throw new Error(`打开后没有回到开始时的状态：${drift.join("；")}`);
      held = null;
      await ctx.shot("R6-EG1b-打开后");
      return { 包: pkg, 启停闸门: gate ?? "无", 跟着停了又恢复的插件: turnedOff, 有界面插件依赖: deps.length > 0 };
    },
    restore: async (ctx) => {
      if (!held) return "用例自己核对过：结束时的状态与开始时相同";
      const { pkg, before } = held;
      held = null;
      await openExtTab(ctx);
      const now = await readState(ctx);
      const drift = diffState(before, now);
      if (!drift.length) return `用例中断，但状态与开始时相同（没动到「${pkg}」）`;
      const sw = cardOf(ctx.page, pkg).getByRole("switch");
      if (sourceOf(now, pkg) || (await sw.getAttribute("aria-checked")) !== "false") {
        throw new Error(`「${pkg}」没停在关着的状态，还原动作没动它。与开始时的差别：${drift.join("；")}`);
      }
      await sw.click();
      await expect(sw, "还原：打开后的开关").toHaveAttribute("aria-checked", "true", { timeout: 30000 });
      const left = diffState(before, await readState(ctx));
      if (left.length) throw new Error(`还原后仍与开始时不同：${left.join("；")}`);
      return `用例中断，已把「${pkg}」打开，状态与开始时相同`;
    },
  },

  // ── 需求13 扩展更新后仍显示可更新 ──

  {
    id: "R13-UG1",
    name: "内置扩展包「卸载更新」后卡上只显示当前版本；点「检查更新」→「更新」后回到原版本、不自动复查",
    feature: "扩展更新后的状态",
    steps: "挑一个「实装版本 ≠ 内置版本、且实装的就是最新版」的内置扩展包 → 点「卸载更新」→ 不离开页面看卡 → 点「检查更新」→ 看卡 → 点「更新」→ 看卡、读后端",
    expect: "卸载更新做完：卡上的版本 = 内置版本，不显示可更新也不自动检查（要更新得自己点「检查更新」），「卸载更新」按钮收起，引擎配置里登记的也是内置版本；点「检查更新」后显示可更新；更新做完：卡上的版本 = 原来的版本，不自动复查，「卸载更新」按钮重新出现，登记跟着回来；结束时的状态与开始时相同",
    needs: "network",
    timeoutMs: 900000,
    run: async (ctx) => {
      const { page } = ctx;
      const before = await readState(ctx);
      const builtins = [...new Set(before.sources.filter((s) => s.startsWith("npm:")).map(pkgOf))].filter(
        (pkg) => before.pinOf.has(pkg) && before.entryOf.get(`npm:${pkg}`)?.state !== "disabled",
      );
      if (!builtins.length) ctx.skip("没有装着的内置 npm 扩展包");
      // 「卸载更新」要有看得见的变化，而且做完还能点「更新」回到原样：实装版本 ≠ 内置版本，且实装的就是 npm 上的最新版。
      const differs = builtins.filter((pkg) => (before.versions[pkg] ?? "") !== String(before.pinOf.get(pkg)?.version ?? ""));
      let pkg = null;
      let was = "";
      for (const candidate of [...differs].sort()) {
        const status = await ctx.app.invoke("extension_check_update", { package: candidate });
        if (status?.has_update || String(status?.latest ?? "") !== (before.versions[candidate] ?? "")) continue;
        pkg = candidate;
        was = before.versions[pkg];
        break;
      }
      if (!pkg) {
        ctx.skip(
          `没有「实装版本 ≠ 内置版本、且实装的就是最新版」的内置扩展包（实装版本与内置版本不同的：${differs.join("、") || "无"}）` +
            "——「卸载更新 → 更新」在这台机器上做不了；只点「更新」会把包升到新版、退不回去，不在本用例里做",
        );
      }
      const pin = String(before.pinOf.get(pkg)?.version ?? "");
      held = { pkg, before };

      await openExtTab(ctx);
      const card = cardOf(page, pkg);
      await expect(card, `「${pkg}」的卡`).toBeVisible({ timeout: 10000 });
      await expect(versionText(card), `开始时「${pkg}」的版本`).toHaveText(`v${was}`, { timeout: 10000 });
      const revertBtn = () => card.getByRole("button", { name: "卸载更新", exact: true });

      // 一步：卸载更新（按内置版本重装）
      await revertBtn().click();
      const a = await waitVersion(page, card, pin, 300000);
      if (a === "dialog") {
        const text = ((await dialogOf(page).textContent()) ?? "").replace(/\s+/g, " ");
        await cancelDialog(ctx);
        // 取消 ≠ 什么都没发生：预检已经把实装目录换成了内置版本，注册还是原版本。还原动作（restore）会把原版本装回来。
        ctx.skip(`「卸载更新」弹出「能力重叠」确认卡，没点继续（继续会停用别的扩展）：${text.slice(0, 120)}`);
      }
      if (a === "timeout") throw new Error(`「卸载更新」5 分钟内没做完：卡上的版本是「${await shownVersion(card)}」，应为 v${pin}`);
      await waitCardSettled(card, /^(卸载更新|卸载)$/);
      // 做完只显示当前版本：不自动检查更新（没有箭头、没有「最新」、没有「更新」钮），「卸载更新」收起
      await expect
        .poll(() => markerOf(card), { message: "卸载更新做完，卡上不该有任何更新态（不自动检查更新）", timeout: 15000 })
        .toBe("无");
      await expect(revertBtn(), "已是内置版本，「卸载更新」按钮应收起").toHaveCount(0, { timeout: 15000 });
      const registeredAfterRevert = sourceOf(await readState(ctx), pkg);
      if (verOfSource(registeredAfterRevert) !== pin) {
        throw new Error(`卸载更新后引擎配置里登记的是「${registeredAfterRevert}」，版本应为 ${pin}`);
      }
      await ctx.shot("R13-UG1-卸载更新后");

      // 二步：用户自己点「检查更新」→ 显示可更新
      await card.getByRole("button", { name: "检查更新", exact: true }).click();
      await expect(card.getByRole("button", { name: "更新", exact: true }), "检查后应出「更新」钮").toBeVisible({ timeout: 60000 });
      const truth = await ctx.app.invoke("extension_check_update", { package: pkg });
      if (!truth?.has_update) throw new Error(`检查说没有更新（npm 最新 ${truth?.latest}）——开始时实装的 v${was} 装不回来，这一条要人工看`);
      const target = String(truth.latest);

      // 三步：更新（回到开始时的版本；npm 上这几分钟里出了新版的话就是那个新版）
      await card.getByRole("button", { name: "更新", exact: true }).click();
      const b = await waitVersion(page, card, target, 300000);
      if (b === "dialog") {
        await cancelDialog(ctx);
        throw new Error("点「更新」弹出了确认卡（更新不该撞名），已取消");
      }
      if (b === "timeout") throw new Error(`「更新」5 分钟内没做完：卡上的版本是「${await shownVersion(card)}」，应为 v${target}`);
      await waitCardSettled(card, /^(卸载更新|卸载)$/);
      // 做完同样不自动复查
      await expect
        .poll(() => markerOf(card), { message: "更新做完，卡上不该有任何更新态（不自动复查）", timeout: 15000 })
        .toBe("无");
      await expect(revertBtn(), "实装又比内置版本新了，「卸载更新」按钮应重新出现").toHaveCount(1, { timeout: 15000 });
      const after = await readState(ctx);
      if (verOfSource(sourceOf(after, pkg)) !== target) {
        throw new Error(`更新后引擎配置里登记的是「${sourceOf(after, pkg)}」，版本应为 ${target}`);
      }
      // 结束 = 开始。版本表里还有传递依赖，npm 重装可能顺带改它们——这里只要求这个包自己的行没变
      const drift = diffState(before, after).filter((line) => line.includes(pkg));
      if (drift.length) throw new Error(`更新后没有回到开始时的状态：${drift.join("；")}`);
      held = null;
      await ctx.shot("R13-UG1-更新后");
      return {
        包: pkg,
        做了: [`卸载更新 → v${pin}（卡上无更新态、按钮收起）`, `检查更新 → 可更新`, `更新 → v${target}（卡上无更新态）`],
        结束时: target === was ? "与开始时相同" : `v${target}（开始时 v${was}；npm 上出了新的版本，装的是新版）`,
      };
    },
    restore: async (ctx) => {
      if (!held) return "用例自己核对过：结束时的状态与开始时相同";
      const { pkg, before } = held;
      held = null;
      const was = before.versions[pkg] ?? "";
      const what = async () => diffState(before, await readState(ctx)).filter((line) => line.includes(pkg)).join("；");
      try {
        await openExtTab(ctx);
        if (!(await what())) return `用例中断，但状态与开始时相同（没动到「${pkg}」）`;
        // 可能停在两种半路上：实装被换成内置版本（卸载更新做完或取消后），或停在别的版本。
        // 统一走用户能走的路：点「检查更新」让「更新」钮出来，点它把开始时的版本装回来。
        const card = cardOf(ctx.page, pkg);
        const updateBtn = card.getByRole("button", { name: "更新", exact: true });
        if (!(await updateBtn.count())) {
          await card.getByRole("button", { name: "检查更新", exact: true }).click();
          await expect(updateBtn, "还原：「更新」钮应出来").toBeVisible({ timeout: 60000 });
        }
        await updateBtn.click();
        const r = await waitVersion(ctx.page, card, was, 300000);
        if (r !== "ok") throw new Error(`「更新」后卡上的版本是「${await shownVersion(card)}」，应为 v${was}`);
        const left = await what();
        if (left) throw new Error(`更新回 v${was} 后仍有不同`);
        return `用例中断，已把「${pkg}」更新回 v${was}，状态与开始时相同`;
      } catch (e) {
        throw new Error(`还原没做成（「${pkg}」开始时是 v${was}）：${String(e?.message || e)}。${await what() || "无差别"}`);
      }
    },
  },
];
