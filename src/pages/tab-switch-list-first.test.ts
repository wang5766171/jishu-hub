/**
 * 架构守卫（tab-switch-list-first）：切项目标签「先列表、后正文」与「一次切换只读一遍」的
 * 接线不被回退（v0.10.3 需求5 ②③）。
 *
 * 写法与 pages/no-task-invoke-names.test.ts 同款：读源码做断言，违规即测试红。
 * 这两条纪律 tsc 与行为单测都盖不全——
 *  - ③ 去重复读：切项目时 useInvoke 因入参变化自己读一次；chat-page 的 [activeId, projectId]
 *    effect 此前又 setListRefreshKey(Date.now()) 多触发一次同参数重读（界面用后一遍，前一遍
 *    白读）。这条「多出来的那一遍」谁也不会再故意加回去，但重构时容易顺手带回来——守卫钉住。
 *  - ② 先列表后正文：跳转指令（jumpToSession 通道）不再当场打开，改经 useDeferredSessionOpen
 *    等清单落定。守卫钉住「页面用的是延迟钩子」且「当场打开的旧 effect 不在了」。
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const chatPage = readFileSync(join(__dirname, "chat-page.tsx"), "utf8").replace(/\r\n/g, "\n");

/** [activeId, projectId, refetchNames] 这个 effect 的函数体（从它前面最近的一个 useEffect 切出来）。 */
function projectSwitchEffect(): string {
  const depsMarker = "}, [activeId, projectId, refetchNames]);";
  const depsAt = chatPage.indexOf(depsMarker);
  expect(depsAt, "[activeId, projectId, refetchNames] effect 必须能找到").toBeGreaterThan(-1);
  const before = chatPage.slice(0, depsAt);
  const effectStart = before.lastIndexOf("useEffect(() => {");
  expect(effectStart, "deps 前面必须有一个 useEffect 开头").toBeGreaterThan(-1);
  return before.slice(effectStart);
}

describe("切项目标签：先列表后正文、一次切换只读一遍（需求5 ②③）", () => {
  it("③ 切项目 / 切智能体的 effect 不再手动触发第二遍清单重读", () => {
    const effect = projectSwitchEffect();
    expect(effect, "切到的必须是 [activeId, projectId] 那个 effect（里面有 refetchNames）").toContain(
      "refetchNames(true)",
    );
    expect(
      effect.includes("setListRefreshKey("),
      "切项目时清单入参已经变了，useInvoke 自己会读一次；effect 里再 setListRefreshKey 就是同一份参数的第二遍（需求5 ③去重复读）：\n" +
        effect,
    ).toBe(false);
  });

  it("② 跳转指令不再当场打开：页面走 useDeferredSessionOpen，旧的当场打开 effect 不在了", () => {
    expect(
      chatPage.includes("useDeferredSessionOpen({"),
      "跳转指令要经 useDeferredSessionOpen 等清单落定再打开（需求5 ②先列表后正文）",
    ).toBe(true);
    expect(
      chatPage.includes("handleSelectSessionRef.current(navigateToSession);"),
      "旧的「拿到跳转指令当场打开」effect 应已移除（正文不等清单就是需求5 要修的毛病）",
    ).toBe(false);
  });
});
