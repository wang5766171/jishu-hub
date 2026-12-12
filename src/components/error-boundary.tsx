import { Component, type ReactNode } from "react";
import i18n from "@/i18n";
import { devLog } from "@/lib/dev-log";

interface Props {
  children: ReactNode;
  fallback?: ReactNode;
}

interface State {
  hasError: boolean;
  error?: Error;
  /** 哪个组件抛的（React 给的组件栈）；技术信息用。 */
  componentStack?: string | null;
}

/**
 * 这一页只用原生元素，不依赖组件库（v0.10.1 评审 P2-12）：它是 React 树里某一块抛了异常以后画出来的，
 * 组件库（Button、ErrorNotice）自己出问题时这一页也得画得出来。文案照旧走 i18n 实例（和全局兜底页同一个规矩）。
 * 段落结构和「错误三段式」组件（components/ui/error-notice.tsx）是同一副：出了什么事 / 为什么 / 怎么办 / 动作 /
 * 技术信息，段名也用同一套 `data-error-part`——那边是组件，这边是原生元素各写一份，改一边时另一边要跟着改。
 */
const NOTICE_CLASS = "w-full max-w-[560px] rounded-lg border border-l2 bg-background p-3 text-left text-xs";
const LINE_CLASS = "mt-1 leading-snug text-muted-foreground";
/** 两颗钮：原生 button + 和基础 Button 的 sm 档同一套类名（照 components/ui/button.tsx 抄的，高度走令牌）。 */
const BUTTON_CLASS =
  "inline-flex h-(--control-h-md) shrink-0 items-center justify-center gap-1.5 rounded-md px-3 py-1 text-sm font-medium whitespace-nowrap transition-all outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50";
const PRIMARY_CLASS = `${BUTTON_CLASS} bg-primary text-primary-foreground hover:bg-primary/90`;
const OUTLINE_CLASS = `${BUTTON_CLASS} border border-l2 bg-background text-foreground shadow-lift hover:bg-hover hover:text-foreground dark:bg-input/30`;

export class ErrorBoundary extends Component<Props, State> {
  constructor(props: Props) {
    super(props);
    this.state = { hasError: false };
  }

  static getDerivedStateFromError(error: Error): State {
    return { hasError: true, error };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo) {
    devLog("ipc", "ErrorBoundary caught:", [error, info.componentStack]);
    this.setState({ componentStack: info.componentStack ?? null });
  }

  render() {
    if (this.state.hasError) {
      // 类组件里用不了 useTranslation，走 i18n 实例取文案（此前三句英文写死，中文界面整页报错时也是英文）。
      // v0.10.1 需求1 A3-1：默认的整页报错用「错误三段式」——出了什么事 / 原因原文 / 怎么办 + 技术信息，
      // 和全局兜底错误页同款（那一页是界面崩了以后用原生 DOM 画的，挂不了组件）。
      const details = [this.state.error?.stack ?? "", this.state.componentStack ?? ""].filter(Boolean).join("\n\n");
      const reason = this.state.error?.message;
      return this.props.fallback ?? (
        <div className="flex min-h-screen flex-col items-center justify-center gap-3 p-8">
          <div role="alert" data-error-notice="" className={NOTICE_CLASS}>
            <div data-error-part="what" className="font-medium leading-snug text-(--state-err-ink)">
              <h2 className="text-base font-semibold text-foreground">{i18n.t("errorBoundary.title")}</h2>
            </div>
            {reason ? (
              <div data-error-part="why" className={LINE_CLASS}>
                {reason}
              </div>
            ) : null}
            <div data-error-part="how" className={LINE_CLASS}>
              {i18n.t("errorBoundary.how")}
            </div>
            <div data-error-part="action" className="mt-2 flex flex-wrap items-center gap-2">
              <button
                type="button"
                className={PRIMARY_CLASS}
                onClick={() => this.setState({ hasError: false, error: undefined, componentStack: null })}
              >
                {i18n.t("errorBoundary.retry")}
              </button>
              <button type="button" className={OUTLINE_CLASS} onClick={() => window.location.reload()}>
                {i18n.t("errorBoundary.reload")}
              </button>
            </div>
            {details ? (
              <details data-error-part="details" className="mt-2">
                <summary className="cursor-pointer select-none text-muted-foreground transition-fast hover:text-foreground">
                  {i18n.t("errorBoundary.fatalDetails")}
                </summary>
                {/* 技术信息当文字写，不进 HTML */}
                <pre
                  data-error-details-text=""
                  className="mt-1.5 max-h-48 overflow-auto rounded-md border border-l2 bg-muted/30 p-2 font-mono leading-relaxed text-foreground whitespace-pre-wrap break-all"
                >
                  {details}
                </pre>
              </details>
            ) : null}
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}
