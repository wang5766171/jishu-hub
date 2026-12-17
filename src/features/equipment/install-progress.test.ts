/**
 * 需求14：安装进度 store（模块级）。
 * 守的是：发起即有「安装中」（点击同一拍）、落定即清、后端事件按归一键
 * 更新步骤、键归一与 install.ts 在途互斥同规则。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

// 事件替身：捕获 listen 的 handler（订阅是模块级一次性的——handler 用
// hoisted holder 持久保存），测试里手动投递后端事件（测试环境没有 Tauri 桥；
// §12.1「替身 Tauri 事件」——与 plugin-market-busy 同款按文件 mock）。
const captured = vi.hoisted(() => ({
  handler: null as null | ((event: { payload: { source: string; stage: string } }) => void),
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(
    (_event: string, handler: (event: { payload: { source: string; stage: string } }) => void) => {
      captured.handler = handler;
      return Promise.resolve(() => {});
    },
  ),
}));

import {
  beginInstallProgress,
  endInstallProgress,
  installKeyOf,
  installProgressOf,
  resetInstallProgressForTest,
  stageLabelOf,
} from "./install-progress";

/** 投递一条后端进度事件（走捕获的 handler——与真实桥同形）。 */
function emitProgress(source: string, stage: string): void {
  captured.handler?.({ payload: { source, stage } });
}

const tr = (_key: string, fallback: string) => fallback;

beforeEach(() => {
  resetInstallProgressForTest();
});

describe("安装进度 store（需求14）", () => {
  it("发起即有在途条目：起点与空步骤（点击同一拍就有「安装中」的根）", () => {
    const before = Date.now();
    beginInstallProgress("pi:npm:pkg");
    const st = installProgressOf("pi:npm:pkg");
    expect(st).not.toBeNull();
    expect(st!.startedAt).toBeGreaterThanOrEqual(before);
    expect(st!.stage).toBeNull();
  });

  it("后端事件按归一键更新步骤：事件源带版本也能对上（npm:x@1.2.3 → pi:npm:x）", () => {
    beginInstallProgress("pi:npm:x"); // 首次发起时才懒订阅——handler 此后就绪
    emitProgress("npm:x@1.2.3", "download");
    const st = installProgressOf("pi:npm:x");
    expect(st!.stage).toBe("download");
    emitProgress("npm:x", "probe");
    expect(installProgressOf("pi:npm:x")!.stage).toBe("probe");
  });

  it("落定即清：成败都清（endInstallProgress）", () => {
    beginInstallProgress("pi:npm:y");
    expect(installProgressOf("pi:npm:y")).not.toBeNull();
    endInstallProgress("pi:npm:y");
    expect(installProgressOf("pi:npm:y")).toBeNull();
  });

  it("不是本会话发起的安装：事件到了也没有条目，不凭空造进度", () => {
    beginInstallProgress("pi:npm:warmup"); // 确保订阅已挂
    emitProgress("npm:ghost@9.9.9", "download");
    expect(installProgressOf("pi:npm:ghost")).toBeNull();
  });

  it("键归一与 install.ts 在途互斥同规则：pi: 前缀去版本、非 pi 原样", () => {
    expect(installKeyOf("pi:npm:pkg@1.0")).toBe("pi:npm:pkg");
    expect(installKeyOf("curated:foo")).toBe("curated:foo");
    expect(installKeyOf("pi:npm:x")).toBe(installKeyOf("pi:npm:x@2.0"));
  });

  it("步骤键 → 文案：已知键走词典，未知键如实显示键名", () => {
    expect(stageLabelOf("download", tr)).toBe("下载");
    expect(stageLabelOf("probe", tr)).toBe("试装载");
    expect(stageLabelOf("register", tr)).toBe("登记");
    expect(stageLabelOf("install", tr)).toBe("下载并登记");
    expect(stageLabelOf("selfcheck", tr)).toBe("自检");
    expect(stageLabelOf("disable", tr)).toBe("停用冲突项");
    expect(stageLabelOf("mystery", tr)).toBe("mystery");
  });
});
