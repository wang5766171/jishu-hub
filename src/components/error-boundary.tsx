import { Component, type ReactNode } from "react";
import i18n from "@/i18n";

interface Props {
  children: ReactNode;
  fallback?: ReactNode;
}

interface State {
  hasError: boolean;
  error?: Error;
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
  }

  render() {
    if (this.state.hasError) {
      // v0.10.0 收口批 C5：类组件里用不了 useTranslation，走 i18n 实例取文案
      //（此前三句英文写死，中文界面整页报错时也是英文）。
      return this.props.fallback ?? (
        <div style={{ padding: 32, textAlign: "center" }}>
          <h2>{i18n.t("errorBoundary.title")}</h2>
          <p style={{ color: "#888" }}>{this.state.error?.message}</p>
          <div style={{ display: "flex", gap: 8, justifyContent: "center", marginTop: 16 }}>
            <button onClick={() => this.setState({ hasError: false, error: undefined })}>
              {i18n.t("errorBoundary.retry")}
            </button>
            <button onClick={() => window.location.reload()}>
              {i18n.t("errorBoundary.reload")}
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}
