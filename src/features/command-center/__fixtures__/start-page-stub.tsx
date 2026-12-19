/**
 * 测试夹具（仅测试引用）：发起页测试用的会话页替身。
 *
 * 指挥台的发起页 = 常规新会话页 + 发起适配（`startAdapter`，v0.10.0 需求2 装包后第八轮反馈第 3 条）。真会话页在
 * jsdom 里挂不起来（会话内核、插件、事件各要一串替身），页面级用例用它代替：只照着适配的约定把外面给的东西
 * 画出来、把人的操作交回去。约定之外的行为这里一概不加——输入框自己的规矩（回车发送 / Shift+回车换行 /
 * 外面没准备好时不发 / 附件说明不进任务目标）在 `components/sessions/chat-input-start-adapter.test.tsx`
 * 用真输入框测；整页的样子（真会话页 + 适配）在开发实例上量（EC-D1 ~ D3）。
 */
import { useState, type ReactNode } from "react";
import type { StartComposerAdapter } from "@/features/chat-core/start-composer-adapter";

export const START_INPUT_NAME = "发起输入框";
export const START_SEND_NAME = "发送";

/** 最近一次挂出来的发起页拿到的适配：用例直接调它的 `submit`，验「外面交来的那句话怎么变成建任务的入参」。
 *  `error` 是替身替它接下的提交失败（真会话页是弹窗提示，见输入框的真渲染用例）。 */
export const startAdapterProbe: { current: StartComposerAdapter | null; error: unknown } = { current: null, error: null };

/** 最近一次画出来的会话页替身拿到的全部 props：用例核对「外面给了什么」（例如没给 `includeLeadSessions`）。 */
export const chatPageStubProps: { current: Record<string, unknown> | null } = { current: null };

type StubProps = {
  navigateToSession?: string | null;
  startAdapter?: StartComposerAdapter;
  [key: string]: unknown;
};

/** 页面级用例里 `@/pages/chat-page` 的替身：给了发起适配就是发起页，没给就是普通会话页（只留记号）。 */
export function ChatPageStub(props: StubProps) {
  const { navigateToSession, startAdapter, launchPending, listLeading } = props;
  chatPageStubProps.current = props;
  if (!startAdapter) return <div data-testid="chat-page" data-session={navigateToSession} />;
  startAdapterProbe.current = startAdapter;
  // 和真会话页一致（ChatPage 的 `launchPending`）：外面说「刚发起、主智能体的会话还没建出来」，这一页按会话页的
  // 样子画——标题栏写任务名、那句话画在消息列第一行（`listLeading`），不再是发起页的标题；输入框照常能打字、发不出去。
  const pending = launchPending as { title: string } | undefined;
  return <StartPageStub adapter={startAdapter} leading={pending ? (listLeading as ReactNode) : undefined} pendingTitle={pending?.title} />;
}

export function StartPageStub({ adapter, leading, pendingTitle }: { adapter: StartComposerAdapter; leading?: ReactNode; pendingTitle?: string }) {
  const [text, setText] = useState("");
  const [menu, setMenu] = useState<"none" | "chip" | "model">("none");
  // 外面说还没准备好接（候选没到齐）：能打字，发不出去。刚发起、等会话的那一段同样。
  const blocked = adapter.ready === false || pendingTitle !== undefined;
  const hasContent = text.trim().length > 0;
  const send = () => {
    if (blocked || !hasContent) return;
    // 和真输入框一样：首尾空白不发给外面；直播编号在发送那一刻造好（`pending-` 开头，和真输入框同一个写法），
    // 随那份参数交给外面（v0.10.2 需求2 第 3 件：后台起主智能体那一轮要用它）。
    const trimmed = text.trim();
    void adapter.submit(trimmed, { text: trimmed, toolIds: [], liveId: `pending-${Date.now()}` }).catch((error: unknown) => {
      startAdapterProbe.error = error;
    });
  };
  const modelLabel = adapter.model.options.find((option) => option.value === adapter.model.value)?.label ?? adapter.model.value;
  return (
    <form
      data-start-page=""
      data-session-pending={pendingTitle !== undefined ? "" : undefined}
      data-ready={blocked ? "false" : "true"}
      onSubmit={(event) => {
        event.preventDefault();
        send();
      }}
    >
      {/* 和真会话页一致：刚发起、等会话的那一段标题栏写任务名、那句话画在它下面；外面给了「顶上那句话」
          （用户刚发出去、任务还没建出来的那一句）就画它，不画标题。 */}
      {pendingTitle !== undefined ? (
        <>
          <span data-session-title="">{pendingTitle}</span>
          {leading}
        </>
      ) : (
        (leading ?? <h1 data-start-composer-heading="">{adapter.heading}</h1>)
      )}
      <textarea
        aria-label={START_INPUT_NAME}
        placeholder={adapter.placeholder}
        value={text}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
          event.preventDefault();
          send();
        }}
      />
      <button
        type="button"
        title={adapter.chip.title}
        aria-label={adapter.chip.title}
        data-chip=""
        onClick={() => setMenu(menu === "chip" ? "none" : "chip")}
      >
        {adapter.chip.icon}
        {adapter.chip.label}
      </button>
      {menu === "chip" && (
        <div role="menu" aria-label={adapter.chip.title} data-chip-menu="">
          {adapter.chip.options.map((option) => (
            <button
              key={option.value}
              type="button"
              role="menuitem"
              title={option.description}
              data-chip-option={option.value}
              onClick={() => {
                adapter.chip.onChange(option.value);
                setMenu("none");
              }}
            >
              {option.label}
            </button>
          ))}
        </div>
      )}
      {/* 和真输入框一致：那枚胶囊后面紧跟的一颗（指挥台发起页的「执行设置」）；没有就不画。 */}
      {adapter.afterChip}
      <button type="submit" aria-label={START_SEND_NAME} disabled={!hasContent || blocked}>
        {START_SEND_NAME}
      </button>
      {adapter.model.options.length === 0 ? (
        <span data-start-composer-model-empty="">{adapter.model.emptyText}</span>
      ) : (
        <button type="button" title={modelLabel} data-model="" onClick={() => setMenu(menu === "model" ? "none" : "model")}>
          {modelLabel}
        </button>
      )}
      {menu === "model" && (
        <div data-model-menu="">
          {adapter.model.options.map((option) => (
            <button
              key={option.value}
              type="button"
              title={option.value}
              data-model-option={option.value}
              onClick={() => {
                adapter.model.select(option.value);
                setMenu("none");
              }}
            >
              {option.label}
            </button>
          ))}
        </div>
      )}
      <div data-start-composer-footer="">{adapter.footer}</div>
      {adapter.notice && <div data-start-composer-notice="">{adapter.notice}</div>}
    </form>
  );
}
