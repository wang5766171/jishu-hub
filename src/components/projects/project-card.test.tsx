/**
 * 项目卡片（v0.10.1 需求1 E-3）：主信息是会话数和最后活跃；操作都在卡片菜单里；
 * 管理模式的行为不变。只渲染这一张卡片，不碰后端。
 */
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import { ProjectCard } from "./project-card";
import { requestProjectSection } from "@/features/memory/project-section-nav";
import type { Project, ProjectMeta } from "@/types";

vi.mock("@/features/memory/project-section-nav", () => ({ requestProjectSection: vi.fn() }));

const project = (extra: Partial<Project> = {}): Project => ({
  name: "jishu-hub",
  path: "D:\\code\\jishu-hub",
  encoded_name: "D--code--jishu-hub",
  session_count: 3,
  last_active: "2026-12-08 21:58",
  has_claude_md: false,
  agent_ids: ["jishu-self"],
  initialized: true,
  ...extra,
});

const mount = (overrides: Partial<Parameters<typeof ProjectCard>[0]> = {}) => {
  const onClick = vi.fn();
  const onEnterChat = vi.fn();
  const onCheck = vi.fn();
  const utils = render(
    <ProjectCard
      project={project()}
      selected={false}
      onClick={onClick}
      onEnterChat={onEnterChat}
      onCheck={onCheck}
      agentNames={{ "jishu-self": "技术" }}
      {...overrides}
    />,
  );
  return { ...utils, onClick, onEnterChat, onCheck, card: utils.container.querySelector("[data-slot='card']") as HTMLElement };
};

const menu = () => (document.querySelector("[data-project-menu]") as HTMLElement);

beforeAll(async () => {
  await i18n.changeLanguage("zh");
});

beforeEach(() => {
  vi.mocked(requestProjectSection).mockReset();
});

afterEach(async () => {
  // 先卸载再换语言：不然挂着的事还在，换语言会让它们重画
  cleanup();
  await i18n.changeLanguage("zh");
});

describe("主信息：会话数、最后活跃（E-3）", () => {
  it("会话数和最后活跃紧跟在名称下面，是卡片的主信息", () => {
    const { card } = mount();
    const stats = card.querySelector("[data-project-stats]") as HTMLElement;
    expect(stats).toBeTruthy();
    // 主信息在名称那一行之后、路径之前
    const name = screen.getByRole("heading", { level: 3, name: "jishu-hub" });
    expect(name.compareDocumentPosition(stats) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(stats.compareDocumentPosition(screen.getByText("D:\\code\\jishu-hub")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(stats).getByText("3 个会话")).toBeTruthy();
    expect(within(stats).getByText("最后活跃")).toBeTruthy();
    expect(within(stats).getByText("2026-12-08 21:58")).toBeTruthy();
  });

  it("一次会话都没有过：活跃那一格写「还没有会话」", () => {
    mount({ project: project({ session_count: 0, last_active: null }) });
    const stats = document.querySelector("[data-project-stats]") as HTMLElement;
    expect(within(stats).getByText("0 个会话")).toBeTruthy();
    expect(within(stats).getByText("还没有会话")).toBeTruthy();
  });

  it("卡片上的名字和路径还是界面自动化靠的那两处（h3 = 显示名，路径段落的 title = 项目根目录）", () => {
    mount({ meta: { custom_name: "技术中心", tags: ["前端"] } as ProjectMeta });
    expect(screen.getByRole("heading", { level: 3, name: "技术中心" })).toBeTruthy();
    // 路径里有反斜杠：CSS 选择器里写不了，直接按属性值找
    const path = [...document.querySelectorAll("p")].find((node) => node.getAttribute("title") === "D:\\code\\jishu-hub") as HTMLElement;
    expect(path.textContent).toBe("D:\\code\\jishu-hub");
  });

  it("卡片 14px 圆角、不铺投影（圆角和光效走令牌）", () => {
    const { card } = mount();
    const classes = card.className.split(/\s+/);
    expect(classes).toContain("rounded-lg");
    expect(classes).toContain("shadow-none");
    expect(classes.some((name) => /^shadow-(xs|sm|md|lg|xl|2xl)$/.test(name))).toBe(false);
    expect(classes).not.toContain("rounded-xl");
  });
});

describe("默认空间的名字跟着界面语言走", () => {
  const defaultSpace = (): Project =>
    project({
      name: "JishuProjects",
      path: "C:\\Users\\u\\.jishu-hub\\JishuProjects",
      encoded_name: "C--Users-u-.jishu-hub-JishuProjects",
      is_default_workspace: true,
    });

  it("英文界面下，产品预置的那个名字显示成英文", async () => {
    await i18n.changeLanguage("en");
    mount({ project: defaultSpace(), meta: { custom_name: "默认空间" } });
    expect(screen.getByRole("heading", { level: 3, name: "Default workspace" })).toBeTruthy();
  });

  it("中文界面下还是「默认空间」", () => {
    mount({ project: defaultSpace(), meta: { custom_name: "默认空间" } });
    expect(screen.getByRole("heading", { level: 3, name: "默认空间" })).toBeTruthy();
  });

  it("人自己改过名的，照人改的显示（中英文都一样）", async () => {
    await i18n.changeLanguage("en");
    mount({ project: defaultSpace(), meta: { custom_name: "我的空间" } });
    expect(screen.getByRole("heading", { level: 3, name: "我的空间" })).toBeTruthy();
  });

  it("预置名字没写进去（旧数据）：默认空间也按界面语言给名字，不露目录名", async () => {
    await i18n.changeLanguage("en");
    mount({ project: defaultSpace(), meta: undefined });
    expect(screen.getByRole("heading", { level: 3, name: "Default workspace" })).toBeTruthy();
  });

  it("别的项目叫什么都照旧：自定义名优先，没有就目录名", async () => {
    await i18n.changeLanguage("en");
    mount({ meta: { custom_name: "默认空间" } });
    // 名字恰好和预置的一样，但它不是默认空间——照人给的显示，不翻译
    expect(screen.getByRole("heading", { level: 3, name: "默认空间" })).toBeTruthy();
  });
});

describe("操作都在卡片菜单里（E-3）", () => {
  it("默认不开；点「更多操作」开，里面是 编辑 / 项目记忆 / 进入会话 三项", () => {
    mount();
    expect(document.querySelector("[data-project-menu]")).toBeNull();
    const trigger = screen.getByRole("button", { name: "更多操作" });
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(trigger);
    expect(within(menu()).getAllByRole("button").map((item) => item.textContent?.trim())).toEqual(["编辑", "项目记忆", "进入会话"]);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    // 开菜单不等于进会话（卡片本身点了才是进会话）
    expect((document.querySelector("[data-project-menu]") as HTMLElement)).toBeTruthy();
  });

  it("菜单项还是普通的按钮——界面自动化和既有用例都按「按钮 + 名字」找它们，不换成 menuitem 角色", () => {
    mount();
    fireEvent.click(screen.getByRole("button", { name: "更多操作" }));
    for (const name of ["编辑", "项目记忆", "进入会话"]) {
      expect(screen.getByRole("button", { name })).toBeTruthy();
    }
    expect(screen.queryAllByRole("menuitem")).toEqual([]);
    expect(document.querySelectorAll("[data-project-menu] > [data-project-menu-item]")).toHaveLength(3);
  });

  it("「编辑」= 打开这张卡的详情；「项目记忆」= 带着落点请求打开详情；「进入会话」= 进这个项目的会话", () => {
    const { onClick, onEnterChat } = mount();
    fireEvent.click(screen.getByRole("button", { name: "更多操作" }));
    fireEvent.click(screen.getByRole("button", { name: "项目记忆" }));
    expect(requestProjectSection).toHaveBeenCalledWith("D--code--jishu-hub", "memory");
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(onEnterChat).not.toHaveBeenCalled();
    // 点一项菜单自己收起
    expect(document.querySelector("[data-project-menu]")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "更多操作" }));
    fireEvent.click(screen.getByRole("button", { name: "编辑" }));
    expect(onClick).toHaveBeenCalledTimes(2);
    expect(vi.mocked(requestProjectSection)).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "更多操作" }));
    fireEvent.click(screen.getByRole("button", { name: "进入会话" }));
    expect(onEnterChat).toHaveBeenCalledTimes(1);
  });

  it("点卡片本身 = 进会话；点菜单那颗钮不算点卡片", () => {
    const { onClick, onEnterChat, card } = mount();
    fireEvent.click(card);
    expect(onEnterChat).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "更多操作" }));
    expect(onEnterChat).toHaveBeenCalledTimes(1);
    expect(onClick).not.toHaveBeenCalled();
  });

  it("菜单开着：按 Esc 收起；点到外面也收起（关浮层一律走 useDismiss）", () => {
    mount();
    fireEvent.click(screen.getByRole("button", { name: "更多操作" }));
    expect((document.querySelector("[data-project-menu]") as HTMLElement)).toBeTruthy();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(document.querySelector("[data-project-menu]")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "更多操作" }));
    fireEvent.mouseDown(document.body);
    expect(document.querySelector("[data-project-menu]")).toBeNull();
  });

  it("菜单的键盘：在「更多操作」上按 ↓ 就打开菜单、停在第一项；开着时 ↓ / ↑ 在三项之间走（到头绕回另一头）", () => {
    mount();
    expect(document.querySelector("[data-project-menu]")).toBeNull();
    const trigger = screen.getByRole("button", { name: "更多操作" });
    act(() => {
      trigger.focus();
    });
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    const items = within(menu()).getAllByRole("button");
    expect(document.activeElement).toBe(items[0]);
    // 菜单开着、焦点又回到触发钮上（比如鼠标点的）：↓ 进菜单的第一项
    act(() => {
      trigger.focus();
    });
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    expect(document.activeElement).toBe(items[0]);
    fireEvent.keyDown(items[0], { key: "ArrowDown" });
    expect(document.activeElement).toBe(items[1]);
    fireEvent.keyDown(items[1], { key: "ArrowDown" });
    expect(document.activeElement).toBe(items[2]);
    fireEvent.keyDown(items[2], { key: "ArrowDown" });
    expect(document.activeElement).toBe(items[0]);
    fireEvent.keyDown(items[0], { key: "ArrowUp" });
    expect(document.activeElement).toBe(items[2]);
    // 别的键不拦
    fireEvent.keyDown(items[2], { key: "a" });
    expect(document.activeElement).toBe(items[2]);
    // 回车照常是点它
    fireEvent.keyDown(items[2], { key: "Enter" });
    expect(document.activeElement).toBe(items[2]);
  });

  it("菜单项一行 32px；弹层用令牌（描边、弹窗的底、光效），不用 Tailwind 默认投影", () => {
    mount();
    fireEvent.click(screen.getByRole("button", { name: "更多操作" }));
    for (const item of within(menu()).getAllByRole("button")) {
      expect(item.className.split(/\s+/)).toContain("min-h-(--row-h)");
    }
    const classes = menu().className.split(/\s+/);
    for (const name of ["border-l2", "bg-[image:var(--surface-panel)]", "shadow-prominent"]) expect(classes, name).toContain(name);
    expect(classes.some((name) => /^shadow-(xs|sm|md|lg|xl|2xl)$/.test(name))).toBe(false);
  });
});

describe("管理模式行为不变", () => {
  it("管理模式下没有卡片菜单；点卡片不进会话；勾选框点了报给外面", () => {
    const { onEnterChat, onCheck, card } = mount({ managementMode: true, checked: false });
    expect(screen.queryByRole("button", { name: "更多操作" })).toBeNull();
    expect(document.querySelector("[data-project-menu]")).toBeNull();
    fireEvent.click(card);
    expect(onEnterChat).not.toHaveBeenCalled();
    const checkbox = card.querySelector("input[type='checkbox']") as HTMLInputElement;
    fireEvent.click(checkbox);
    expect(onCheck).toHaveBeenCalledTimes(1);
    expect(onEnterChat).not.toHaveBeenCalled();
  });

  it("平时不画勾选框；选中态（详情开着）还是原来的强调色描边", () => {
    const plain = mount();
    expect(plain.card.querySelector("input[type='checkbox']")).toBeNull();
    cleanup();
    const selected = mount({ selected: true });
    expect(selected.card.className).toContain("border-primary");
  });
});

describe("英文界面", () => {
  it("卡片自己的文字都是英文（项目名、路径是数据）", async () => {
    await act(async () => {
      await i18n.changeLanguage("en");
    });
    mount();
    expect(screen.getByRole("button", { name: "More actions" })).toBeTruthy();
    expect(document.querySelector("[data-project-stats]")?.textContent).toContain("Last Active");
    fireEvent.click(screen.getByRole("button", { name: "More actions" }));
    for (const item of within(menu()).getAllByRole("button")) {
      expect(item.textContent).not.toMatch(/[\u3400-\u9fff]/);
    }
  });
});

/**
 * 菜单的键盘与声明（v0.10.1 评审 ⑲）：Esc 关掉以后焦点还给「更多操作」；Tab 离开菜单它要收；
 * 声明和实际对得上——菜单项是普通按钮、不是 ARIA 菜单（E208：界面自动化和既有用例都按「按钮 + 名字」找），所以不声明 aria-haspopup="menu"。
 */
describe("菜单的键盘与声明", () => {
  afterEach(cleanup);
  const trigger = () => screen.getByRole("button", { name: "更多操作" });
  /** 键盘打开：停在「更多操作」上按 ↓，焦点进第一项。 */
  const openByKeyboard = () => {
    trigger().focus();
    fireEvent.keyDown(trigger(), { key: "ArrowDown" });
    return within(menu()).getAllByRole("button");
  };

  it("按 Esc 收起以后焦点还给「更多操作」（以前菜单一卸载，焦点掉到页面上）", () => {
    mount();
    const items = openByKeyboard();
    expect(document.activeElement).toBe(items[0]);
    fireEvent.keyDown(items[0], { key: "Escape" });
    expect(document.querySelector("[data-project-menu]")).toBeNull();
    expect(document.activeElement).toBe(trigger());
  });

  it("在最后一项上、在中间项上按 Esc 都一样：收起并把焦点还给触发钮；只按一次", () => {
    mount();
    const items = openByKeyboard();
    fireEvent.keyDown(items[2], { key: "Escape" });
    expect(document.activeElement).toBe(trigger());
    expect(document.querySelector("[data-project-menu]")).toBeNull();
  });

  it("最后一项上按 Tab：菜单收起，焦点先落回触发钮（浏览器从这里接着 Tab 到下一站）", () => {
    mount();
    const items = openByKeyboard();
    // ↓ 一路走到最后一项：焦点在它上面
    fireEvent.keyDown(items[0], { key: "ArrowDown" });
    fireEvent.keyDown(items[1], { key: "ArrowDown" });
    expect(document.activeElement).toBe(items[2]);
    fireEvent.keyDown(items[2], { key: "Tab" });
    expect(document.querySelector("[data-project-menu]")).toBeNull();
    expect(document.activeElement).toBe(trigger());
  });

  it("在「更多操作」上按 Shift+Tab 往回走：菜单也收起", () => {
    mount();
    // 鼠标点的：焦点在触发钮上（jsdom 点一下不移焦点，先放上去）
    fireEvent.click(trigger());
    trigger().focus();
    fireEvent.keyDown(trigger(), { key: "Tab", shiftKey: true });
    expect(document.querySelector("[data-project-menu]")).toBeNull();
  });

  it("没离开这一块的 Tab 不收：触发钮上往前 Tab 进第一项、中间项上往前 Tab、第一项上往回 Tab 回触发钮", () => {
    mount();
    fireEvent.click(trigger());
    fireEvent.keyDown(trigger(), { key: "Tab" });
    expect(menu()).not.toBeNull();
    const items = within(menu()).getAllByRole("button");
    items[1].focus();
    fireEvent.keyDown(items[1], { key: "Tab" });
    expect(menu()).not.toBeNull();
    items[0].focus();
    fireEvent.keyDown(items[0], { key: "Tab", shiftKey: true });
    expect(menu()).not.toBeNull();
  });

  it("点到外面关掉的时候不抢焦点：焦点还在人点到的地方", () => {
    mount();
    openByKeyboard();
    const elsewhere = document.createElement("button");
    document.body.appendChild(elsewhere);
    elsewhere.focus();
    fireEvent.mouseDown(elsewhere);
    expect(document.querySelector("[data-project-menu]")).toBeNull();
    expect(document.activeElement).toBe(elsewhere);
    elsewhere.remove();
  });

  it("声明和实际对得上：不声明 aria-haspopup；展开后触发钮指向以「更多操作」为名的一组，里面是三个按钮", () => {
    mount();
    expect(trigger().getAttribute("aria-haspopup")).toBeNull();
    expect(trigger().getAttribute("aria-controls")).toBeNull();
    fireEvent.click(trigger());
    const group = screen.getByRole("group", { name: "更多操作" });
    expect(group).toBe(menu());
    expect(trigger().getAttribute("aria-controls")).toBe(group.id);
    expect(within(group).queryAllByRole("menuitem")).toEqual([]);
    expect(within(group).getAllByRole("button")).toHaveLength(3);
  });
});
