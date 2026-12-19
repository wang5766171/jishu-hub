/**
 * 需求12 · 代码框右下角的复制按钮（v0.10.2）——回放与直播共用的一副外壳。
 *
 * 为什么是一副外壳：`.markdown-prose pre` 是 `overflow-x: auto`（index.css），
 * 按钮放进 pre 里会随长代码横向滚走；外壳不滚，按钮钉在右下角。回放的
 * `MarkdownPreWithRenderers`（默认画法 + 插件接管两分支）与直播的
 * `StreamingPre` 都用它包一层——直播与回放必须同构（streaming-code-block-override
 * 头注释的既定约束），只改一边会出现两副面孔。
 *
 * 复制的内容就是框里的原文：取数用 `extractCodeText`（代码块咨询点的现成
 * 算子，hljs span 递归还原），与显示逐字一致。
 */
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Check, Copy } from "lucide-react";
import { useTranslation } from "react-i18next";

/** 右下角的复制按钮。`code` = 框里的原文；点击原样写进剪贴板。 */
export function CodeBlockCopyButton({ code }: { code: string }) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout>>(undefined);

  useEffect(() => {
    return () => clearTimeout(timerRef.current);
  }, []);

  const handleCopy = async (e: React.MouseEvent) => {
    e.stopPropagation();
    // 围栏语法会在 code 末尾留一个收尾换行（显示上看不见，粘贴时多一个空行）
    // ——复制时只去掉这一个，框内其它内容原样。
    await navigator.clipboard.writeText(code.replace(/\n$/, ""));
    setCopied(true);
    clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => setCopied(false), 1500);
  };

  return (
    <button
      type="button"
      onClick={handleCopy}
      // 界面装饰：不参与正文搜索的命中（按钮本就在搜索跳过的选择器里，这里双保险）。
      data-no-search=""
      data-code-copy-button=""
      className="absolute bottom-1.5 right-1.5 z-10 inline-flex h-6 w-6 items-center justify-center rounded-md border border-l2 bg-background/70 text-muted-foreground opacity-70 transition-fast hover:bg-background hover:text-foreground hover:opacity-100"
      title={t("sessions.copy")}
      aria-label={t("sessions.copy")}
    >
      {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
    </button>
  );
}

/**
 * 代码块外壳：`position: relative` 的容器 + 右下角复制按钮。children 是代码块本体
 * （裸 `<pre>` 或插件接管的卡）。外壳不滚，按钮不随横向滚动走。
 *
 * children 一个元素都没画出来（插件渲染件返回了 null——如方案卡在主会话里收进输入框上方的胶囊，
 * 02 的设计是「这块什么都不画」）：外壳自己也不画——不留下一颗孤零零的复制按钮（默认画法的
 * `<pre>` 恒有内容，只有插件接管才可能画空）。
 */
export function CodeBlockShell({ code, children }: { code: string; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const [empty, setEmpty] = useState(false);
  useLayoutEffect(() => {
    const el = ref.current;
    // 除按钮外一个元素都没有 = children 画了空。同值不重渲染，常态零成本。
    const painted = Boolean(el && [...el.children].some((node) => !node.hasAttribute("data-code-copy-button")));
    setEmpty(!painted);
  });
  if (empty) return null;
  return (
    <div className="group/code relative" data-code-block-shell="" ref={ref}>
      {children}
      <CodeBlockCopyButton code={code} />
    </div>
  );
}
