/**
 * useDismiss（v0.10.1 需求1 A2-2：「浮层和表单一律 Esc 可关」）。
 * 对应用例：测试清单 B01-CU-4。
 *
 * 这个钩子把「点外面关」和「按 Esc 关」绑成一件事：自绘的下拉 / 弹层 / 表单不再各写一份
 * 「document 上挂 mousedown + contains」的监听——那种写法只有点外部才收，按 Esc 没反应。
 *
 * 弹层套弹层时只关最上面那个。判「谁最上面」不靠监听的注册顺序（外层通常先开着、内层后开，
 * 内层的监听反而后注册），靠钩子自己记的「现在开着谁」的栈：按 Esc 时只有栈顶那个动。
 */
import { fireEvent, render } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { useRef, useState } from "react";
import { useDismiss } from "./use-dismiss";

/** 最小的被测组件：一个根节点、一个开关、一个可见的面板。 */
function Overlay({
  open,
  onClose,
  label,
  children,
}: {
  open: boolean;
  onClose: () => void;
  label: string;
  children?: React.ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useDismiss(ref, open, onClose);
  return (
    <div ref={ref} data-testid={`root-${label}`}>
      <button type="button">trigger</button>
      {open && (
        <div data-testid={`panel-${label}`}>
          {label}
          {children}
        </div>
      )}
    </div>
  );
}

const key = () => fireEvent.keyDown(window, { key: "Escape" });

describe("useDismiss：开着的时候", () => {
  it("按 Esc = 关", () => {
    const onClose = vi.fn();
    render(<Overlay open onClose={onClose} label="a" />);
    key();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("点到根节点外面 = 关；点在里面不关", () => {
    const onClose = vi.fn();
    const { getByTestId } = render(
      <>
        <Overlay open onClose={onClose} label="a" />
        <button type="button" data-testid="outside">
          别处
        </button>
      </>,
    );
    fireEvent.mouseDown(getByTestId("panel-a"));
    fireEvent.mouseDown(getByTestId("root-a").querySelector("button") as HTMLElement);
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.mouseDown(getByTestId("outside"));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("别的键不关", () => {
    const onClose = vi.fn();
    render(<Overlay open onClose={onClose} label="a" />);
    fireEvent.keyDown(window, { key: "Enter" });
    fireEvent.keyDown(window, { key: "a" });
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe("useDismiss：没开着的时候什么都不做", () => {
  it("没开：按 Esc、点外面都不调关", () => {
    const onClose = vi.fn();
    const { getByTestId } = render(
      <>
        <Overlay open={false} onClose={onClose} label="a" />
        <button type="button" data-testid="outside">
          别处
        </button>
      </>,
    );
    key();
    fireEvent.mouseDown(getByTestId("outside"));
    expect(onClose).not.toHaveBeenCalled();
  });

  it("关掉以后不再听：再按 Esc 不会再调一次", () => {
    const onClose = vi.fn();
    const view = render(<Overlay open onClose={onClose} label="a" />);
    key();
    expect(onClose).toHaveBeenCalledTimes(1);
    view.rerender(<Overlay open={false} onClose={onClose} label="a" />);
    key();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("卸载以后不再听", () => {
    const onClose = vi.fn();
    const view = render(<Overlay open onClose={onClose} label="a" />);
    view.unmount();
    key();
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe("useDismiss：弹层套弹层，只关最上面那个", () => {
  /** 外层像一张表单（先开着），里面有一个可以打开的下拉。 */
  function Nested({
    outerClose,
    innerClose,
    outerDefault = true,
  }: {
    outerClose: () => void;
    innerClose: () => void;
    outerDefault?: boolean;
  }) {
    const [outer, setOuter] = useState(outerDefault);
    const [inner, setInner] = useState(false);
    return (
      <Overlay
        open={outer}
        onClose={() => {
          outerClose();
          setOuter(false);
        }}
        label="outer"
      >
        <span data-testid="outer-body">外层自己的内容</span>
        <button type="button" data-testid="open-inner" onClick={() => setInner(true)}>
          打开下拉
        </button>
        <Overlay
          open={inner}
          onClose={() => {
            innerClose();
            setInner(false);
          }}
          label="inner"
        />
      </Overlay>
    );
  }

  it("外层先开着、内层后开：按一次 Esc 只关内层，外层不动；再按一次才关外层", () => {
    const outerClose = vi.fn();
    const innerClose = vi.fn();
    const { getByTestId, queryByTestId } = render(<Nested outerClose={outerClose} innerClose={innerClose} />);
    expect(getByTestId("panel-outer")).toBeInTheDocument();

    fireEvent.click(getByTestId("open-inner"));
    expect(getByTestId("panel-inner")).toBeInTheDocument();

    key();
    expect(innerClose).toHaveBeenCalledTimes(1);
    expect(outerClose).not.toHaveBeenCalled();
    expect(queryByTestId("panel-inner")).toBeNull();
    expect(getByTestId("panel-outer")).toBeInTheDocument();

    key();
    expect(outerClose).toHaveBeenCalledTimes(1);
    expect(queryByTestId("panel-outer")).toBeNull();
  });

  it("内外层同一帧一起开（内层的监听先注册）：照样只关内层", () => {
    const outerClose = vi.fn();
    const innerClose = vi.fn();
    function Both() {
      return (
        <Overlay open onClose={outerClose} label="outer">
          <Overlay open onClose={innerClose} label="inner" />
        </Overlay>
      );
    }
    render(<Both />);
    key();
    expect(innerClose).toHaveBeenCalledTimes(1);
    expect(outerClose).not.toHaveBeenCalled();
  });

  it("两个互不嵌套的浮层各开各的：只关最后开的那个", () => {
    const first = vi.fn();
    const second = vi.fn();
    function Two() {
      const [a, setA] = useState(false);
      const [b, setB] = useState(false);
      return (
        <>
          <button type="button" data-testid="open-a" onClick={() => setA(true)}>
            a
          </button>
          <button type="button" data-testid="open-b" onClick={() => setB(true)}>
            b
          </button>
          <Overlay open={a} onClose={() => { first(); setA(false); }} label="a" />
          <Overlay open={b} onClose={() => { second(); setB(false); }} label="b" />
        </>
      );
    }
    const { getByTestId } = render(<Two />);
    fireEvent.click(getByTestId("open-a"));
    fireEvent.click(getByTestId("open-b"));
    key();
    expect(second).toHaveBeenCalledTimes(1);
    expect(first).not.toHaveBeenCalled();
    key();
    expect(first).toHaveBeenCalledTimes(1);
  });

  it("点内层的外面（但还在外层里面）：只关内层，外层不动", () => {
    const outerClose = vi.fn();
    const innerClose = vi.fn();
    const { getByTestId } = render(<Nested outerClose={outerClose} innerClose={innerClose} />);
    fireEvent.click(getByTestId("open-inner"));
    // 点在外层面板自己的内容上
    fireEvent.mouseDown(getByTestId("outer-body"));
    expect(innerClose).toHaveBeenCalledTimes(1);
    expect(outerClose).not.toHaveBeenCalled();
  });

  it("关掉的那个不会留在栈里：内层关了再按 Esc 轮到外层，不会又去关已经关掉的内层", () => {
    const outerClose = vi.fn();
    const innerClose = vi.fn();
    const { getByTestId, queryByTestId } = render(<Nested outerClose={outerClose} innerClose={innerClose} />);
    fireEvent.click(getByTestId("open-inner"));
    // 用「点外面」关内层，而不是 Esc
    fireEvent.mouseDown(getByTestId("outer-body"));
    expect(queryByTestId("panel-inner")).toBeNull();
    key();
    expect(innerClose).toHaveBeenCalledTimes(1);
    expect(outerClose).toHaveBeenCalledTimes(1);
  });

  it("关了再开，Esc 第二次照样关（关掉后要重新进栈）", () => {
    const closes: string[] = [];
    function Toggle() {
      const [open, setOpen] = useState(false);
      const ref = useRef<HTMLDivElement>(null);
      useDismiss(ref, open, () => { closes.push("close"); setOpen(false); });
      return (
        <div ref={ref}>
          <button type="button" data-testid="t" onClick={() => setOpen(true)}>
            t
          </button>
          {open && <span>panel</span>}
        </div>
      );
    }
    const { getByTestId, queryByText } = render(<Toggle />);
    fireEvent.click(getByTestId("t"));
    expect(queryByText("panel")).toBeInTheDocument();
    key();
    expect(queryByText("panel")).toBeNull();
    fireEvent.click(getByTestId("t"));
    expect(queryByText("panel")).toBeInTheDocument();
    key();
    expect(queryByText("panel")).toBeNull();
    expect(closes).toEqual(["close", "close"]);
  });
});

describe("useDismiss：换 close 函数不影响行为", () => {
  it("每次渲染传新的内联函数，照样关得了（调用方不必包 useCallback）", () => {
    const onClose = vi.fn();
    const { rerender } = render(<Overlay open onClose={() => onClose()} label="a" />);
    rerender(<Overlay open onClose={() => onClose()} label="a" />);
    rerender(<Overlay open onClose={() => onClose()} label="a" />);
    key();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("开着的时候根节点还没挂上（先 return null 的组件）：不报错，Esc 照关", () => {
    const onClose = vi.fn();
    function Late({ open }: { open: boolean }) {
      const ref = useRef<HTMLDivElement>(null);
      useDismiss(ref, open, onClose);
      if (!open) return null;
      return <div ref={ref}>panel</div>;
    }
    const view = render(<Late open={false} />);
    expect(() => key()).not.toThrow();
    view.rerender(<Late open />);
    key();
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe("useDismiss：卸载时把栈里自己那项拿掉，不挡住后面的", () => {
  it("内层开着的时候被卸载，再按 Esc 轮到外层", () => {
    const outerClose = vi.fn();
    function Parent({ withInner }: { withInner: boolean }) {
      const [outer, setOuter] = useState(true);
      return (
        <Overlay open={outer} onClose={() => { outerClose(); setOuter(false); }} label="outer">
          {withInner && <Overlay open onClose={() => {}} label="inner" />}
        </Overlay>
      );
    }
    const view = render(<Parent withInner />);
    view.rerender(<Parent withInner={false} />);
    key();
    expect(outerClose).toHaveBeenCalledTimes(1);
  });
});

describe("useDismiss：按 Esc 时不抢别人的默认行为", () => {
  it("Esc 事件照常到达页面上的输入框（不 preventDefault、不 stopPropagation）", () => {
    const seen = vi.fn();
    const onClose = vi.fn();
    const { getByTestId } = render(
      <>
        <Overlay open onClose={onClose} label="a" />
        <input data-testid="inp" onKeyDown={seen} />
      </>,
    );
    fireEvent.keyDown(getByTestId("inp"), { key: "Escape" });
    expect(seen).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe("useDismiss：上面已经有别的东西处理了这次 Esc（Radix 的下拉、输入区的建议列表）", () => {
  // 那些东西的监听挂在 document 上、先执行，关掉自己时调 preventDefault、但不拦冒泡；
  // 这里用同一种写法的监听扮演它们。
  // 按键要从真实的元素上派发：目标就是 window 的话事件不经过 document，扮演者一次都不会被调到，
  // 用例就成了空转（第一版就是这么假绿 / 假红的）。
  function standInForRadix(seen: () => void) {
    const handler = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        seen();
      }
    };
    document.addEventListener("keydown", handler);
    return () => document.removeEventListener("keydown", handler);
  }
  const escOn = (el: HTMLElement) => fireEvent.keyDown(el, { key: "Escape" });

  it("它处理了（preventDefault）：我的浮层不动——表单里的下拉开着时按 Esc，不能把表单也关了", () => {
    const onClose = vi.fn();
    const itRan = vi.fn();
    const { getByTestId } = render(
      <>
        <Overlay open onClose={onClose} label="form" />
        <input data-testid="inp" />
      </>,
    );
    const remove = standInForRadix(itRan);
    try {
      escOn(getByTestId("inp"));
      expect(itRan).toHaveBeenCalledTimes(1);
      expect(onClose).not.toHaveBeenCalled();
    } finally {
      remove();
    }
    // 它不在了：这次 Esc 归我
    escOn(getByTestId("inp"));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("上面那层只是开着、但这次没处理 Esc（它没 preventDefault）：照样归我关", () => {
    const onClose = vi.fn();
    const itSaw = vi.fn();
    const { getByTestId } = render(
      <>
        <Overlay open onClose={onClose} label="a" />
        <input data-testid="inp" />
      </>,
    );
    // 只看、不 preventDefault
    const handler = (e: KeyboardEvent) => {
      if (e.key === "Escape") itSaw();
    };
    document.addEventListener("keydown", handler);
    try {
      escOn(getByTestId("inp"));
      expect(itSaw).toHaveBeenCalledTimes(1);
      expect(onClose).toHaveBeenCalledTimes(1);
    } finally {
      document.removeEventListener("keydown", handler);
    }
  });

  it("它处理的是别的键（preventDefault 在 Enter 上）：Esc 照常归我", () => {
    const onClose = vi.fn();
    const { getByTestId } = render(
      <>
        <Overlay open onClose={onClose} label="a" />
        <input data-testid="inp" />
      </>,
    );
    const handler = (e: KeyboardEvent) => {
      if (e.key === "Enter") e.preventDefault();
    };
    document.addEventListener("keydown", handler);
    try {
      fireEvent.keyDown(getByTestId("inp"), { key: "Enter" });
      escOn(getByTestId("inp"));
      expect(onClose).toHaveBeenCalledTimes(1);
    } finally {
      document.removeEventListener("keydown", handler);
    }
  });
});

describe("useDismiss：两个浮层共用同一个根（输入区的「+」菜单和权限菜单就是这样）", () => {
  it("两个都开着：一次 Esc 关一个（后开的），再按一次关另一个；不会两个都不关", () => {
    const tool = vi.fn();
    const access = vi.fn();
    function Toolbar() {
      const ref = useRef<HTMLDivElement>(null);
      const [toolOpen, setToolOpen] = useState(false);
      const [accessOpen, setAccessOpen] = useState(false);
      useDismiss(ref, toolOpen, () => { tool(); setToolOpen(false); });
      useDismiss(ref, accessOpen, () => { access(); setAccessOpen(false); });
      return (
        <div ref={ref}>
          <button type="button" data-testid="t" onClick={() => setToolOpen(true)}>+</button>
          <button type="button" data-testid="a" onClick={() => setAccessOpen(true)}>权限</button>
          {toolOpen && <span data-testid="tool-panel" />}
          {accessOpen && <span data-testid="access-panel" />}
        </div>
      );
    }
    const { getByTestId, queryByTestId } = render(<Toolbar />);
    fireEvent.click(getByTestId("t"));
    fireEvent.click(getByTestId("a"));
    key();
    expect(access).toHaveBeenCalledTimes(1);
    expect(tool).not.toHaveBeenCalled();
    expect(queryByTestId("access-panel")).toBeNull();
    expect(queryByTestId("tool-panel")).toBeInTheDocument();
    key();
    expect(tool).toHaveBeenCalledTimes(1);
    expect(queryByTestId("tool-panel")).toBeNull();
  });

  it("只开着一个的时候：Esc 关它", () => {
    const tool = vi.fn();
    function Toolbar() {
      const ref = useRef<HTMLDivElement>(null);
      const [toolOpen, setToolOpen] = useState(true);
      useDismiss(ref, toolOpen, () => { tool(); setToolOpen(false); });
      useDismiss(ref, false, () => {});
      return <div ref={ref}>{toolOpen && <span>panel</span>}</div>;
    }
    render(<Toolbar />);
    key();
    expect(tool).toHaveBeenCalledTimes(1);
  });
});

describe("useDismiss：只要 Esc、不要「点外面」（表单用）", () => {
  it("传 { outside: false }：点外面不关，Esc 照关", () => {
    const onClose = vi.fn();
    function Form() {
      const ref = useRef<HTMLDivElement>(null);
      useDismiss(ref, true, onClose, { outside: false });
      return (
        <div ref={ref} data-testid="form">
          <input />
        </div>
      );
    }
    const { getByTestId } = render(
      <>
        <Form />
        <button type="button" data-testid="outside">
          别处
        </button>
      </>,
    );
    fireEvent.mouseDown(getByTestId("outside"));
    expect(onClose).not.toHaveBeenCalled();
    key();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("默认（不传选项）：点外面照旧关——老行为不变", () => {
    const onClose = vi.fn();
    function Panel() {
      const ref = useRef<HTMLDivElement>(null);
      useDismiss(ref, true, onClose);
      return <div ref={ref}>panel</div>;
    }
    const { getByTestId } = render(
      <>
        <Panel />
        <button type="button" data-testid="outside">
          别处
        </button>
      </>,
    );
    fireEvent.mouseDown(getByTestId("outside"));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
