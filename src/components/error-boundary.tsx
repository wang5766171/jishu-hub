import { Component, type ReactNode } from "react";
import i18n from "@/i18n";
import { Button } from "@/components/ui/button";
import { ErrorNotice } from "@/components/ui/error-notice";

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

export class ErrorBoundary extends Component<Props, State> {
  constructor(props: Props) {
    super(props);
    this.state = { hasError: false };
  }

  static getDerivedStateFromError(error: Error): State {
    return { hasError: true, error };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo) {
    console.error("ErrorBoundary caught:", error, info.componentStack);
    this.setState({ componentStack: info.componentStack ?? null });
  }

  render() {
    if (this.state.hasError) {
      // 类组件里用不了 useTranslation，走 i18n 实例取文案（此前三句英文写死，中文界面整页报错时也是英文）。
      // v0.10.1 需求1 A3-1：默认的整页报错用「错误三段式」——出了什么事 / 原因原文 / 怎么办 + 技术信息，
      // 和全局兜底错误页同款（那一页是界面崩了以后用原生 DOM 画的，挂不了组件）。
      return this.props.fallback ?? (
        <div className="flex min-h-screen flex-col items-center justify-center gap-3 p-8">
          <ErrorNotice
            className="w-full max-w-[560px]"
            what={<h2 className="text-base font-semibold text-foreground">{i18n.t("errorBoundary.title")}</h2>}
            why={this.state.error?.message}
            how={i18n.t("errorBoundary.how")}
            action={
              <>
                <Button size="sm" onClick={() => this.setState({ hasError: false, error: undefined, componentStack: null })}>
                  {i18n.t("errorBoundary.retry")}
                </Button>
                <Button size="sm" variant="outline" onClick={() => window.location.reload()}>
                  {i18n.t("errorBoundary.reload")}
                </Button>
              </>
            }
            details={[this.state.error?.stack ?? "", this.state.componentStack ?? ""].filter(Boolean).join("\n\n") || null}
          />
        </div>
      );
    }
    return this.props.children;
  }
}
