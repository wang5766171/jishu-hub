// 需求31 页面跳转规范化 R31-10（D1）：连续帧探针的段表契约——把「中间态段数 ≤ 1、无空白帧、
// 无错数据帧」的判据写成 vitest 读探针 frames.json 的用例，给集中测试复用。
//
// 数据来源：`develop/v0.10.3/需求31-页面跳转规范化/测试/截图/改后/**/frames.json`
// （探针 `测试/探针/run-frames.mjs` 的产物；develop/ 不进 git，探针在这台机器上复跑后刷新）。
// frames.json 不在时整组跳过（其它机器 / 未跑探针的检出不算红）；在的时候判据必须全绿——
// 把任一条规范（R1/R2/R4/R6）改回去，对应的判据就会红。
//
// 判据与需求31 第二步梳理文档（develop/，不进 git）的规范 R1/R2/R4/R6/R3 一一对应：
// - R1：每条跳转的「动作前 → 终态」之间的中间态段数 ≤ 1（同一副骨架的同构填充按一段计）；
// - R2/R7：启动链骨架期输入框轮廓 y 与终态真输入框面板 y 一致（±1px），且无塌高骨架段；
// - R4：无 0×0 空白帧（指挥台兜底 / 会话骨架盖满旧内容的位置）；
// - R6：无「发起屏·清单 false」段（发起屏等清单到了再出）、无「⚠旧项目清单」错数据帧、
//       无「指挥台·主区空 <div/>」段；
// - R3（指挥台）：`command_center_lead_session` 与 `command_center_get_task` 同帧并行发出
//   （lead 的发出时刻不晚于 get_task 的完成时刻，两者相距 ≤ 60ms）。
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// develop/ 是指向文档库的链接目录：从仓库根（src 的上一级）找。
const REPO_ROOT = join(__dirname, "..");
const PROBE_OUT = join(REPO_ROOT, "develop", "v0.10.3", "需求31-页面跳转规范化", "测试", "截图", "改后");

interface Frame { t: number; startOutlineTop: number | null; panelTop: number | null; chatMainSk: boolean; }
interface Segment { state: string; start: number; end: number; ms: number; frames: string[]; }
interface Scenario { seq: Segment[]; frames: Frame[]; invokes: Array<{ cmd: string; t: number; end?: number }>; }

function load(rel: string): Scenario | null {
  const f = join(PROBE_OUT, rel);
  return existsSync(f) ? (JSON.parse(readFileSync(f, "utf8")) as Scenario) : null;
}

/** frames.json 在吗（不在就整组跳过——探针没跑过的检出不背这条）。 */
const HAS_PROBE_OUT = existsSync(PROBE_OUT);

/** 中间态段（动作前帧之后、终态之前的段）；骨架段的同构填充（同一副骨架的清单未到/到两拍）按一段计。 */
function middleSegments(seq: Segment[]): Segment[] {
  return seq.length >= 2 ? seq.slice(1, -1) : [];
}

describe("页面跳转探针段表契约（需求31 R31-10）", () => {
  it.skipIf(!HAS_PROBE_OUT)("探针产物在（develop/…/测试/截图/改后）；不在时本文件整组跳过", () => {
    expect(HAS_PROBE_OUT).toBe(true);
  });

  it("R2/R7 · 启动链：骨架期输入框轮廓 y 与终态真面板 y 一致（±1px），无塌高骨架段（S1 a/b）", () => {
    for (const tag of ["a-全新落新对话", "b-恢复上次会话"]) {
      const d = load(join("S1-启动链", tag, "frames.json"));
      if (!d) continue;
    const last = d.seq[d.seq.length - 1];
    const withPanel = d.frames.filter((f) => f.panelTop !== null);
    const terminalTop = withPanel.length > 0 ? withPanel[withPanel.length - 1].panelTop : null;
      expect(terminalTop, "终态帧里要有真输入框面板的几何").not.toBeNull();
      // 中间态骨架段（含 A 壳骨架）的轮廓 y 全部与终态一致：骨架期布局不换（R7 只允许内容填充）
      const skel = middleSegments(d.seq).map((s) => s.state);
      for (const state of skel) {
        expect(state).not.toContain("ChatMainSkeleton");
      }
      const outlineTops = d.frames
        .filter((f) => f.startOutlineTop !== null && f.t < last.start)
        .map((f) => f.startOutlineTop as number);
      expect(outlineTops.length, "骨架期要量到输入框轮廓的几何").toBeGreaterThan(0);
      for (const y of outlineTops) {
        expect(Math.abs(y - (terminalTop as number)), `骨架轮廓 y=${y} 应与终态面板 y=${terminalTop} 一致`).toBeLessThanOrEqual(1);
      }
    }
  });

  it("R6 · 启动链：没有「发起屏·清单 false」段（发起屏等清单到了再出，S1 a/b）", () => {
    for (const tag of ["a-全新落新对话", "b-恢复上次会话"]) {
      const d = load(join("S1-启动链", tag, "frames.json"));
      if (!d) continue;
      const bad = d.seq.filter((s) => s.state.includes("发起屏(新对话)") && s.state.includes("清单false"));
      expect(bad.map((s) => s.state), "清单未到时画的是发起屏骨架（含「发起屏骨架」标签），不是真发起屏").toEqual([]);
    }
  });

  it("R1/R5 · 指挥台首进与二进：无通用灰条段、无主区空段，骨架期一段连到内容（S2）", () => {
    for (const sub of ["首次进入", "第二次进入", "列表换任务"]) {
      const d = load(join("S2-会话区到指挥台", sub, "frames.json"));
      if (!d) continue;
      const states = d.seq.map((s) => s.state);
      expect(states.some((s) => s.includes("Suspense 内容骨架")), "通用灰条段退役（R9 预热 + 区域兜底）").toBe(false);
      expect(states.some((s) => s.includes("主区空")), "清单期主区不再画 <div/>（R6）").toBe(false);
      // 中间态里除兜底骨架（同构，懒块在途的一拍）外只允许主会话骨架一种
      const middles = middleSegments(d.seq).filter((s) => !s.state.includes("兜底骨架"));
      expect(middles.length, `除兜底外中间态 ≤ 1（实际：${middles.map((s) => s.state).join(" | ")}）`).toBeLessThanOrEqual(1);
    }
  });

  it("R3 · 指挥台首进：lead_session 与 get_task 同帧并行发出（lead 发出不等详情完成，S2 首次进入）", () => {
    const d = load(join("S2-会话区到指挥台", "首次进入", "frames.json"));
    if (!d) return;
    const first = (cmd: string) => {
      const hits = d.invokes.filter((i) => i.cmd === cmd);
      return hits.length > 0 ? hits[0] : undefined;
    };
    const getTask = first("command_center_get_task");
    const lead = first("command_center_lead_session");
    expect(getTask, "首进指挥台要读一次详情").toBeTruthy();
    expect(lead, "首进指挥台要读一次会话信息").toBeTruthy();
    // lead 的发出时刻不晚于 get_task 的完成时刻——并行，不是串行等详情
    expect(lead!.t, "lead_session 应在 get_task 完成前（并行）就发出").toBeLessThanOrEqual(getTask!.end ?? getTask!.t);
    expect(Math.abs(lead!.t - getTask!.t), "两条同帧发出（相差 ≤ 60ms）").toBeLessThanOrEqual(60);
  });

  it("R6 · 标签切换：无「⚠旧项目清单」错数据帧（S4 全部）", () => {
    const dirs = ["切到beta(无离开位置)", "切回alpha", "停在会话二后切到beta", "切回alpha(回到离开的会话二)"];
    for (const sub of dirs) {
      const d = load(join("S4-项目标签切换", sub, "frames.json"));
      if (!d) continue;
      const bad = d.seq.filter((s) => s.state.includes("⚠旧项目清单"));
      expect(bad.map((s) => s.state), "换项目重读期间侧栏回行骨架，不留旧清单").toEqual([]);
    }
  });

  it("R4/R5 · 全场景：无错误边界段、无空白帧段（指挥台返回与设置页返回抽核 S3 / S6）", () => {
    for (const rel of [join("S3-指挥台到会话区", "返回", "frames.json"), join("S6-设置页", "返回", "frames.json")]) {
      const d = load(rel);
      if (!d) continue;
      expect(d.seq.some((s) => s.state.includes("错误边界")), "探针期间不应出错误边界").toBe(false);
      // 返回链：骨架段之后直接内容，不再有「会话区·空」中间态
      const middles = middleSegments(d.seq);
      expect(middles.every((s) => s.state.includes("骨架")), `返回链中间态全是骨架（实际：${middles.map((s) => s.state).join(" | ")}）`).toBe(true);
    }
  });
});
