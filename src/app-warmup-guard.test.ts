// 指挥台懒块启动预热的源码契约（需求31 B1/R9）——变异检查 M16 的用例缺口，修复轮 C 补。
// 真会话页在 jsdom 里挂不起来、探针契约用例读的是落档静态数据（都不碰当前代码），
// 预热有没有在源码里按约定写，按源码守（同 chat-page-skeleton.test.ts 的先例）。
// 守两件事：①三个顶级页（chat-page / command-center-page / manage-page）的预热各自
// 恰好两处——模块顶层一发（比 AppContent 挂载还早一拍）+ 挂载兜底一发；②顶层那处
// 真在模块顶层（先于 AppContent 的状态声明）。两处同时被改坏（指挥台懒块永不预热）
// 时，本文件必红（变异检查 M16 的 expectRed 以这条为准）。
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const source = readFileSync(join(__dirname, "app.tsx"), "utf8");
const warmupLine = (page: string) => `void import("@/pages/${page}").catch(() => undefined);`;
const warmupCount = (page: string) => source.split(warmupLine(page)).length - 1;
const WARMUP_PAGES = ["chat-page", "command-center-page", "manage-page"] as const;

describe("指挥台懒块启动预热（需求31 B1）· app.tsx 源码契约（M16 守卫）", () => {
  it("三个顶级页的预热各自恰好两处：模块顶层一发 + 挂载兜底一发——M16 守卫", () => {
    for (const page of WARMUP_PAGES) {
      expect(warmupCount(page), `${page} 的预热应有恰好两处（模块顶层 + 挂载兜底），实际 ${warmupCount(page)} 处`).toBe(2);
    }
  });

  it("模块顶层那处真的在顶层：先于 AppContent 的状态声明（挂载兜底那处之前）", () => {
    const appContentStateAt = source.indexOf("const [chatPageMounted, setChatPageMounted]");
    expect(appContentStateAt).toBeGreaterThan(-1);
    for (const page of WARMUP_PAGES) {
      const topLevelAt = source.indexOf(warmupLine(page));
      expect(topLevelAt, `${page} 的第一处预热应出现在模块顶层（AppContent 之前）`).toBeGreaterThanOrEqual(0);
      expect(topLevelAt, `${page} 的第一处预热应在 AppContent 状态声明之前`).toBeLessThan(appContentStateAt);
    }
  });

  it("预热走的是懒加载块的同一批路径（与三个 lazy() 声明同一模块路径）", () => {
    for (const page of WARMUP_PAGES) {
      const lazyDecl = source.includes(`lazy(() => import("@/pages/${page}")`);
      expect(lazyDecl, `${page} 应有对应的 lazy() 懒块声明——预热预热的就是它`).toBe(true);
    }
  });
});
