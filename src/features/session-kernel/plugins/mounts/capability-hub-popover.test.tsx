/**
 * 能力中心清单（v0.10.1 需求1 A2-1：会话页与任务看板原来各写一份，合成一个组件）。
 * 对应用例：docs/v0.10.1/需求1-UI规范与交互改造/批次/批次01-实施/测试/测试清单.md
 * B01-CG-2（合一与英文截断）、B01-CU-4（能力中心清单 Esc 可关）。
 */
import { fireEvent, render, screen } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import { useRef } from "react";
import { useDismiss } from "@/hooks/use-dismiss";
import { CapabilityHubPopover, hubTileLabel, type CapabilityHubEntry } from "./capability-hub-popover";

const Icon = () => <svg data-testid="tile-icon" />;

const entriesOf = (titles: string[]): CapabilityHubEntry[] =>
  titles.map((title, i) => ({ id: `p${i}`, title, icon: <Icon />, active: false }));

const mount = (entries: CapabilityHubEntry[], extra: Partial<Parameters<typeof CapabilityHubPopover>[0]> = {}) => {
  const onPick = vi.fn();
  const onClose = vi.fn();
  render(<CapabilityHubPopover entries={entries} onPick={onPick} onClose={onClose} anchor="test-hub" {...extra} />);
  return { onPick, onClose };
};

const entryButton = (id: string) =>
  document.querySelector(`[data-test-hub-list] [data-test-hub-entry="${id}"]`) as HTMLElement | null;

describe("能力中心清单：按 Esc 关、点条目调度并关", () => {
  afterEach(async () => {
    await i18n.changeLanguage("zh");
  });

  it("清单开着按 Esc = 关清单；别的键不关", () => {
    const { onClose } = mount(entriesOf(["产物中心"]));
    fireEvent.keyDown(window, { key: "a" });
    fireEvent.keyDown(window, { key: "Enter" });
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("点一个条目 = 调度它，并关清单", () => {
    const { onPick, onClose } = mount(entriesOf(["产物中心", "待办"]));
    fireEvent.click(entryButton("p1") as HTMLElement);
    expect(onPick).toHaveBeenCalledWith("p1");
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("关掉的清单不再听 Esc（不残留监听）", () => {
    const onPick = vi.fn();
    const onClose = vi.fn();
    const view = render(
      <CapabilityHubPopover entries={entriesOf(["产物中心"])} onPick={onPick} onClose={onClose} anchor="test-hub" />,
    );
    view.unmount();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();
  });

  // v0.10.1 评审 P2-3：清单原来自己手写一份 Esc 监听，不在 useDismiss「浮层套浮层只关最上面那个」的协议里。
  it("清单里套着别的自绘浮层时按 Esc：只关最上面那个（内层），清单自己不关（E63）", () => {
    const onClose = vi.fn();
    const closeInner = vi.fn();
    function Inner() {
      const ref = useRef<HTMLDivElement>(null);
      useDismiss(ref, true, closeInner);
      return (
        <div ref={ref}>
          <button type="button">内层浮层里的一项</button>
        </div>
      );
    }
    render(
      <CapabilityHubPopover entries={entriesOf(["产物中心"])} onPick={vi.fn()} onClose={onClose} anchor="test-hub" lead={<Inner />} />,
    );
    fireEvent.keyDown(window, { key: "Escape" });
    expect(closeInner).toHaveBeenCalledTimes(1);
    expect(onClose, "内层浮层处理了这次 Esc，清单不该跟着关").not.toHaveBeenCalled();
  });

  it("上面已经有别的东西处理了这次 Esc（它标记了已处理）：清单让路，不跟着关（E64）", () => {
    const { onClose } = mount(entriesOf(["产物中心"]));
    const handled = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    handled.preventDefault();
    window.dispatchEvent(handled);
    expect(onClose).not.toHaveBeenCalled();
  });

  // v0.10.1 评审 P2-4：会 Tab 进去的自绘浮层，关掉以后把焦点还回触发钮（原来焦点掉到页面根上）。
  it("焦点进了清单再按 Esc：清单关了以后，焦点回到打开它之前停着的那一个", () => {
    const trigger = document.createElement("button");
    trigger.type = "button";
    trigger.textContent = "触发钮";
    document.body.appendChild(trigger);
    trigger.focus();
    const onClose = vi.fn();
    const view = render(
      <CapabilityHubPopover entries={entriesOf(["产物中心"])} onPick={vi.fn()} onClose={onClose} anchor="test-hub" />,
    );
    entryButton("p0")?.focus();
    expect(document.activeElement).toBe(entryButton("p0"));

    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
    view.unmount(); // 宿主关清单 = 清单卸载
    expect(document.activeElement, "焦点要还回触发钮").toBe(trigger);
    trigger.remove();
  });

  it("底部「管理插件…」= 关清单并去插件中心", () => {
    const { onClose } = mount(entriesOf(["产物中心"]));
    const manage = screen.getByRole("button", { name: /管理插件/ });
    fireEvent.click(manage);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe("能力中心清单：条目名字", () => {
  afterEach(async () => {
    await i18n.changeLanguage("zh");
  });

  it("中文名照旧最多四个字（2026-11-15 裁决）；悬浮和读屏给的都是全称", () => {
    mount(entriesOf(["开发日志中心", "产物中心"]));
    const devLog = entryButton("p0") as HTMLElement;
    expect(devLog.textContent).toBe("开发日志");
    expect(devLog).toHaveAttribute("title", "开发日志中心");
    expect(devLog).toHaveAttribute("aria-label", "开发日志中心");
    const artifacts = entryButton("p1") as HTMLElement;
    expect(artifacts.textContent).toBe("产物中心");
  });

  it("英文名不按字数切：整名交给面板卡换行，不再出现半截词", () => {
    mount(entriesOf(["Dev Log Center", "Session outline", "Conversation memory"]));
    expect(entryButton("p0")?.textContent).toBe("Dev Log Center");
    expect(entryButton("p1")?.textContent).toBe("Session outline");
    expect(entryButton("p2")?.textContent).toBe("Conversation memory");
    expect(entryButton("p0")).toHaveAttribute("title", "Dev Log Center");
  });

  it("面板卡上的名字最多两行、按宽度裁（条目里的名字块带 line-clamp-2）", () => {
    mount(entriesOf(["Dev Log Center"]));
    const label = (entryButton("p0") as HTMLElement).querySelector("[data-hub-tile-label]") as HTMLElement;
    expect(label.className).toContain("line-clamp-2");
  });

  it("正开着的面板在清单里是按下态（aria-pressed）", () => {
    mount([{ id: "p0", title: "产物中心", icon: <Icon />, active: true }, { id: "p1", title: "待办", icon: <Icon />, active: false }]);
    expect(entryButton("p0")).toHaveAttribute("aria-pressed", "true");
    expect(entryButton("p1")).toHaveAttribute("aria-pressed", "false");
  });
});

describe("hubTileLabel：面板卡上显示的那一段名字", () => {
  it("含汉字的名字取前四个字；不足四个字原样", () => {
    expect(hubTileLabel("产物中心")).toBe("产物中心");
    expect(hubTileLabel("待办")).toBe("待办");
    expect(hubTileLabel("开发日志中心")).toBe("开发日志");
    expect(hubTileLabel("上下文水位环")).toBe("上下文水");
  });

  it("汉字与字母混写的照四个字算，切完不带尾空格", () => {
    expect(hubTileLabel("HTML 实时渲染")).toBe("HTML");
    expect(hubTileLabel("A 结语")).toBe("A 结语");
  });

  it("不含汉字的名字（英文等）不按字数切，原样返回", () => {
    expect(hubTileLabel("Dev Log Center")).toBe("Dev Log Center");
    expect(hubTileLabel("Conversation memory")).toBe("Conversation memory");
    expect(hubTileLabel("Todos")).toBe("Todos");
  });

  it("按字符数而不是按 UTF-16 编码单元数", () => {
    expect(hubTileLabel("😀😀😀😀日")).toBe("😀😀😀😀");
    expect(hubTileLabel("日😀😀😀日")).toBe("日😀😀😀");
  });

  it("空名字给空串", () => {
    expect(hubTileLabel("")).toBe("");
  });
});

describe("能力中心清单：英文界面", () => {
  afterEach(async () => {
    await i18n.changeLanguage("zh");
  });

  it("标题、组名、底部的面板数与管理入口都是英文", async () => {
    await i18n.changeLanguage("en");
    mount(entriesOf(["Artifacts", "Dev Log Center"]));
    const list = document.querySelector("[data-test-hub-list]") as HTMLElement;
    expect(list.textContent).toContain("Capability Hub");
    expect(list.textContent).toContain("Panels · click to toggle");
    expect(list.textContent).toContain("2 panels");
    expect(screen.getByRole("button", { name: /Manage plugins/ })).toBeInTheDocument();
  });
});

describe("能力中心清单只有一份：会话页那一层与看板那一层挂的是同一个组件", () => {
  const srcRoot = join(__dirname, "..", "..", "..", "..");
  const read = (rel: string) => readFileSync(join(srcRoot, rel), "utf8");
  const SESSION_LAYER = "features/session-kernel/plugins/mounts/session-panel-layer.tsx";
  const BOARD_HUB = "features/command-center/components/right-sidebar.tsx";
  /** 自己画清单的痕迹：两处原来的写法（清单容器 / 条目上的锚点属性，或按字数切名字）。 */
  const HAND_ROLLED_HUB = /data-(session|board)-hub-(list|entry)\s*=|slice\(\s*0\s*,\s*4\s*\)/;

  it("两处都渲染 CapabilityHubPopover", () => {
    for (const file of [SESSION_LAYER, BOARD_HUB]) {
      expect(read(file), file).toMatch(/<CapabilityHubPopover\b/);
    }
  });

  it("两处都不再自己画条目格", () => {
    for (const file of [SESSION_LAYER, BOARD_HUB]) {
      expect(read(file), `${file} 里不该再有自己写的能力中心清单`).not.toMatch(HAND_ROLLED_HUB);
    }
  });

  it("守卫自检：两处原来的写法都会被认出来（不是空转）", () => {
    const oldSession = '<div className="grid grid-cols-4 gap-1.5" data-session-hub-list="">';
    const oldBoard = 'data-board-hub-entry={plugin.id}';
    const oldSlice = "{entry.title.length > 4 ? entry.title.slice(0, 4) : entry.title}";
    for (const old of [oldSession, oldBoard, oldSlice]) {
      expect(old).toMatch(HAND_ROLLED_HUB);
    }
    // 现在的写法（只给锚点名）不误报
    expect('anchor="board-hub"').not.toMatch(HAND_ROLLED_HUB);
    expect('data-board-hub-attention-entry=""').not.toMatch(HAND_ROLLED_HUB);
  });
});
