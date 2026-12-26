// 需求27 批次01 R27-1：会话页骨架占位的源码契约（真会话页在 jsdom 里挂不起来，接线按源码守，
// 同 command-center-start.test.tsx 的先例）。
// 守四件事：①跳转在途不算空会话（发起屏只留给真·新空会话）；②头部骨架分支；
// ③覆盖层挂在消息区包裹层里、滚动容器外（需求8 链路零接触）；④加载态单一来源接进画面。
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const source = readFileSync(join(__dirname, "chat-page.tsx"), "utf8");
const lines = source.split("\n");

describe("页面分步渲染骨架占位（需求27 批次01）· chat-page 接线", () => {
  it("跳转在途不算空会话：pendingSessionOpen 判定在、showStartComposer 排除它（发起屏只留给真空会话）", () => {
    const pendingLine = lines.find((l) => l.includes("const pendingSessionOpen ="));
    expect(pendingLine).toBeTruthy();
    expect(pendingLine).toContain("!!navigateToSession && !selectedSession && !launchPending");
    const composerLine = lines.find((l) => l.includes("const showStartComposer ="));
    expect(composerLine).toContain('(!selectedSession || selectedSession === "new") && !launchPending');
    expect(composerLine).toContain("&& !pendingSessionOpen");
  });

  it("骨架可见性 = 跳转在途 或 选中且首屏消息在读——加载态单一来源接进画面（别处不再各算一套）", () => {
    const line = lines.find((l) => l.includes("const sessionSkeletonVisible ="));
    expect(line).toContain("pendingSessionOpen || (hasSelectedSession && messagesLoading)");
    // messagesLoading 来自 use-session-selection（打开链收口点置位 / 消息上屏出口复位）——页面不自算
    const selectionImport = lines.find((l) => l.includes("from \"./use-session-selection\""));
    expect(selectionImport).toBeTruthy();
  });

  it("头部骨架分支在链上：在途时不再落到「新对话」头部", () => {
    expect(source).toContain("<SessionHeaderSkeleton />");
    // 骨架分支插在完整会话头之后、「新对话」头部之前
    const headerSkeletonAt = source.indexOf(") : sessionSkeletonVisible ? (");
    const newChatAt = source.indexOf('>{t("sessions.newChat")}</span>');
    expect(headerSkeletonAt).toBeGreaterThan(-1);
    expect(newChatAt).toBeGreaterThan(headerSkeletonAt);
  });

  it("覆盖层挂在消息区包裹层里、滚动容器外：不进 messageAreaRef 的滚动内容、不改 scrollHeight（需求8 链路零接触）", () => {
    const overlayAt = source.indexOf("<SessionSkeletonOverlay active={sessionSkeletonVisible} />");
    expect(overlayAt).toBeGreaterThan(-1);
    // 滚动容器（ref={messageAreaRef}）的关闭发生在覆盖层之前；覆盖层在 SessionArtifactContext.Provider 之后
    const providerCloseAt = source.indexOf("</SessionArtifactContext.Provider>");
    const scrollerOpenAt = source.indexOf("ref={messageAreaRef}");
    expect(providerCloseAt).toBeGreaterThan(scrollerOpenAt);
    expect(overlayAt).toBeGreaterThan(providerCloseAt);
    // 骨架件自身不接滚动容器（组件源码里没有 scroll / overflow-y）
    const skeletonSource = readFileSync(join(__dirname, "../components/sessions/session-skeleton.tsx"), "utf8");
    expect(skeletonSource).not.toContain("overflow-y");
    expect(skeletonSource).not.toContain("scrollContainer");
  });

  it("覆盖层不带 z-index：停靠面板 / 侧边栏层（z-20）在其上不受影响（需求13 面板不背盖）", () => {
    const skeletonSource = readFileSync(join(__dirname, "../components/sessions/session-skeleton.tsx"), "utf8");
    const overlayClass = /data-session-skeleton-overlay=""[^;]*?className=\{\s*cn\(\s*"([^"]*)"/.exec(skeletonSource)?.[1] ?? "";
    expect(overlayClass).not.toMatch(/z-\d/);
  });

  it("胶囊位置占位：悬浮位空且骨架可见时补一条骨架胶囊；真实胶囊的接线（data-composer-above 与预留账）零改动", () => {
    expect(source).toContain('data-composer-above-skeleton=""');
    expect(source).toContain('data-composer-above=""');
    // 占位条件：只在悬浮位空时补位，不与真实胶囊同现
    const pillLine = lines.find((l) => l.includes("composerAbove == null && sessionSkeletonVisible"));
    expect(pillLine).toBeTruthy();
  });

  it("发起屏对真·新空会话照旧：发起屏分支（品牌区 + 居中输入框）与 launchPending 契约的既有断言同源", () => {
    expect(source).toContain("<StartComposerBrand");
    expect(source).toMatch(/\{launchPending \? \(/);
  });
});

// 需求27 批次02：恢复期（切回会话区闪发起屏反馈）——跳转指令上层约 500ms 就撤掉（app.tsx:370），
// deferred open 的挂起自己记着、等清单落定才开；指令撤掉之后到打开之前这段窗口，批次01 的两个加载态
// （pendingSessionOpen 只认指令、messagesLoading 只盖选中之后）都不为真，发起屏判定把恢复期当成
// 「新空会话」闪出（骨架 → 空发起屏 → 内容，2026-12-24 晚反馈）。恢复期纳入同一份加载态单源。
describe("页面分步渲染骨架占位（需求27 批次02）· 恢复期接线", () => {
  it("恢复期不算空会话：showStartComposer 排除 recoveryWaiting（骨架续住、不闪发起屏）", () => {
    const composerLine = lines.find((l) => l.includes("const showStartComposer ="));
    expect(composerLine).toContain("&& !pendingSessionOpen && !recoveryWaiting");
    // 恢复期只在「没有选中会话、非发起态」时算数：人自己在等待期选了别的（会话 / 新对话）以人选的为准
    const recoveryLine = lines.find((l) => l.includes("const recoveryWaiting ="));
    expect(recoveryLine).toContain("sessionRecoveryPending && !selectedSession && !launchPending");
  });

  it("骨架可见性含恢复期：指令撤掉后、清单落定打开之前，骨架续住不闪断", () => {
    const line = lines.find((l) => l.includes("const sessionSkeletonVisible ="));
    expect(line).toContain("|| recoveryWaiting");
  });

  it("恢复态来自加载态单一来源 store（use-session-selection，与 messagesLoading 同一份订阅），页面不自算", () => {
    const subLine = lines.find((l) => l.includes("useSyncExternalStore(subscribeToSessionRecovery"));
    expect(subLine).toBeTruthy();
    const importLine = lines.find((l) => l.includes("subscribeToSessionRecovery") && l.includes("from \"./use-session-selection\""));
    expect(importLine).toBeTruthy();
  });
});

// 需求31 页面跳转规范化（A2 / A3）：清单未到不算新空会话（发起屏骨架顶住、发起屏等清单到了再出）；
// 启动期会话名清单由 app 层读一次，会话页不再补发同一条。
describe("页面跳转规范化（需求31）· 清单等待期与启动去重", () => {
  it("R31-3 · 清单未到不算新空会话：showStartComposer 排除 startListWaiting（发起屏骨架顶住，清单到了同位置换真发起屏）", () => {
    const composerBlock = source.slice(source.indexOf("const showStartComposer ="), source.indexOf("const startListSkeleton ="));
    expect(composerBlock).toContain("&& !startListWaiting");
    // 判定来源：清单未落定且手里没有上一份（启动链 ChatPage 刚挂上那段；切项目 keepStale 手里有旧清单不算）
    const waitingLine = lines.find((l) => l.includes("const startListWaiting ="));
    expect(waitingLine).toContain("!sessionListSettled && sessions === null");
    // 等待期画发起屏内容骨架（与 app 层读盘期同一副，StartComposerContentSkeleton）
    expect(source).toContain("<StartComposerContentSkeleton />");
  });

  it("R31-3 · 清单等待期与发起屏同一副居中容器：composerCentered = showStartComposer || startListSkeleton（两段交接只有内容填充）", () => {
    const centeredLine = lines.find((l) => l.includes("const composerCentered ="));
    expect(centeredLine).toContain("showStartComposer || startListSkeleton");
    // 容器类名吃的是 composerCentered，不再是裸 showStartComposer
    const containerLine = lines.find((l) => l.includes("className={composerCentered"));
    expect(containerLine).toBeTruthy();
  });

  it("R31-4 · 启动期会话名只读一次：挂载后的第一次 [activeId, projectId] 效果在 namesDelegated（app 层在途或已读成）时不再补发", () => {
    const effectBody = source.slice(source.indexOf("const skipBootNames = skipBootNamesRef.current;"));
    expect(effectBody).toContain("if (!(skipBootNames && namesDelegated)) {");
    // 跳过只认挂载后的第一次（之后换项目 / 换智能体照旧由会话页发）；namesDelegated 不进依赖（翻转不重跑）
    expect(source).toContain("const skipBootNamesRef = useRef(true);");
    expect(source).toContain("skipBootNamesRef.current = false;");
    expect(effectBody).toContain("eslint-disable-next-line react-hooks/exhaustive-deps");
  });
});
