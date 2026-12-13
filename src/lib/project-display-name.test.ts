// 默认空间的名字跟着界面语言走（v0.10.1）：显示名的取法只有这一处，卡片 / 标签 / 页头 / 新对话标题共用。
import { describe, expect, it } from "vitest";
import i18n from "@/i18n";
import { DEFAULT_WORKSPACE_PRESET_NAME, projectDisplayName } from "./project-display-name";

const t = i18n.t.bind(i18n);
const plain = { name: "jishu-hub" };
const defaultSpace = { name: "JishuProjects", is_default_workspace: true };

describe("项目的显示名 projectDisplayName", () => {
  it("别的项目：自定义名优先，没有就目录名", () => {
    expect(projectDisplayName(plain, { custom_name: "技术中心" }, t)).toBe("技术中心");
    expect(projectDisplayName(plain, undefined, t)).toBe("jishu-hub");
    expect(projectDisplayName(plain, { custom_name: "  " }, t)).toBe("jishu-hub");
  });

  it("默认空间、名字还是产品预置的那个：按界面语言给", async () => {
    await i18n.changeLanguage("zh");
    expect(projectDisplayName(defaultSpace, { custom_name: DEFAULT_WORKSPACE_PRESET_NAME }, t)).toBe("默认空间");
    await i18n.changeLanguage("en");
    expect(projectDisplayName(defaultSpace, { custom_name: DEFAULT_WORKSPACE_PRESET_NAME }, t)).toBe("Default workspace");
  });

  it("默认空间、预置名字没写进去（旧数据）：也按界面语言给，不露目录名", async () => {
    await i18n.changeLanguage("en");
    expect(projectDisplayName(defaultSpace, undefined, t)).toBe("Default workspace");
    expect(projectDisplayName(defaultSpace, { custom_name: "" }, t)).toBe("Default workspace");
  });

  it("默认空间、人自己改过名：照人改的显示，不翻译", async () => {
    await i18n.changeLanguage("en");
    expect(projectDisplayName(defaultSpace, { custom_name: "我的空间" }, t)).toBe("我的空间");
  });

  it("别的项目起了和预置一样的名字：不翻译", async () => {
    await i18n.changeLanguage("en");
    expect(projectDisplayName(plain, { custom_name: DEFAULT_WORKSPACE_PRESET_NAME }, t)).toBe(DEFAULT_WORKSPACE_PRESET_NAME);
  });

  it("老后端没给「是不是默认空间」这个标记：按普通项目处理", async () => {
    await i18n.changeLanguage("en");
    expect(projectDisplayName({ name: "JishuProjects", is_default_workspace: undefined }, { custom_name: DEFAULT_WORKSPACE_PRESET_NAME }, t)).toBe(
      DEFAULT_WORKSPACE_PRESET_NAME,
    );
    await i18n.changeLanguage("zh");
  });
});
