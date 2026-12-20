import { describe, expect, it } from "vitest";
import { filterScopeProjects, scopeDisplayName, type ScopeProject } from "./scope-filter";

// 一台机器上的样子：机枢自己的目录下放着默认空间和一批一次性项目，路径里都带「.jishu-hub」；
// 用户自己的项目在别处。
const 默认空间: ScopeProject = { path: "C:\\Users\\u\\.jishu-hub\\JishuProjects", name: "默认空间", display_name: "默认空间" };
const 测试项目: ScopeProject = {
  path: "C:\\Users\\u\\.jishu-hub\\e2e-projects\\e2e-wt-1--367510",
  name: "e2e-wt-1--367510",
  display_name: "e2e-wt-1--367510",
};
const 机枢: ScopeProject = { path: "D:\\MyCodes\\jishu-hub", name: "jishu-hub", display_name: "jishu-hub" };
const 同名的: ScopeProject = { path: "D:\\work\\test", name: "test", display_name: "test（work）" };

describe("项目范围清单的搜索", () => {
  it("搜「jishu」名字对得上的排第一；放在机枢目录下的项目不因为路径里有 .jishu-hub 被带出来", () => {
    const got = filterScopeProjects([默认空间, 测试项目, 机枢], "jishu");
    expect(got[0]).toBe(机枢);
    // 路径里那一段是「.jishu-hub」——不是以 jishu 开头的目录名，不算对得上
    expect(got).not.toContain(测试项目);
    // 默认空间的目录名本来就是 JishuProjects，按目录名对得上，排在名字对得上的后面
    expect(got).toEqual([机枢, 默认空间]);
  });

  it("名字开头的排在名字中间对上的前面", () => {
    const 中心 = { path: "D:\\p\\hub-center", name: "hub-center", display_name: "hub-center" };
    expect(filterScopeProjects([机枢, 中心], "hub")).toEqual([中心, 机枢]);
  });

  it("路径按目录名对：搜某一级目录的名字能找到它下面的项目，别的目录不因为名字里带这几个字被带出来", () => {
    expect(filterScopeProjects([默认空间, 机枢], "mycodes")).toEqual([机枢]);
    expect(filterScopeProjects([默认空间, 机枢], "projects")).toEqual([]);
  });

  it("同名项目带上上级目录的名字也算名字", () => {
    expect(filterScopeProjects([机枢, 同名的], "work")).toEqual([同名的]);
  });

  it("不搜的时候原样返回，次序不变", () => {
    const all = [机枢, 默认空间, 测试项目];
    expect(filterScopeProjects(all, "")).toEqual(all);
    expect(filterScopeProjects(all, "   ")).toEqual(all);
  });

  it("大小写、首尾空白不影响", () => {
    expect(filterScopeProjects([机枢], "  Jishu ")).toEqual([机枢]);
  });

  it("显示名字取带上级目录的那一个", () => {
    expect(scopeDisplayName(同名的)).toBe("test（work）");
    expect(scopeDisplayName({ path: "D:\\x", name: "x" })).toBe("x");
  });
});
