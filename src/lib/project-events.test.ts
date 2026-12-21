/**
 * `projects-changed` 事件的载荷与「要不要重读项目清单」（v0.10.2 需求9 批次02）。
 */
import { describe, expect, it } from "vitest";
import { needsProjectRefetch, type ProjectsChangedPayload } from "./project-events";

const projects = [{ path: "D:\\p" }, { path: "D:/q" }];

describe("needsProjectRefetch：收到「项目可能变了」要不要重读", () => {
  it("带了路径、清单里没有它（命令行刚登记的）→ 重读", () => {
    const payload: ProjectsChangedPayload = { path: "D:\\new-project", source: "cli" };
    expect(needsProjectRefetch(payload, projects)).toBe(true);
  });

  it("带了路径、清单里已经有同路径的项目（斜杠、大小写写法不同也算同一个）→ 不重读", () => {
    expect(needsProjectRefetch({ path: "d:/P", source: "cli" }, projects)).toBe(false);
    expect(needsProjectRefetch({ path: "D:\\q\\", source: "cli" }, projects)).toBe(false);
  });

  it("没带路径（指挥台自动登记的那一份）、或载荷读不出来 → 重读", () => {
    expect(needsProjectRefetch(null, projects)).toBe(true);
    expect(needsProjectRefetch(undefined, projects)).toBe(true);
    expect(needsProjectRefetch({}, projects)).toBe(true);
    expect(needsProjectRefetch({ path: "", source: "cli" }, projects)).toBe(true);
    expect(needsProjectRefetch({ path: "   ", source: "cli" }, projects)).toBe(true);
    expect(needsProjectRefetch({ path: 42 } as unknown as ProjectsChangedPayload, projects)).toBe(true);
  });

  it("清单还没读回来 → 重读", () => {
    expect(needsProjectRefetch({ path: "D:\\p", source: "cli" }, null)).toBe(true);
    expect(needsProjectRefetch({ path: "D:\\p", source: "cli" }, undefined)).toBe(true);
  });
});
