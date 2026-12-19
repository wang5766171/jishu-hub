/**
 * 被会话插件接管的代码块——外壳（右下角复制按钮）+ 右上角轻角标（谁接管了这块）+ 插件渲染件。
 *
 * 直播（`StreamingPre`）与回放（`MarkdownPreWithRenderers`）共用这一件：同一块两边画的是同一副
 * 样子（02 的约束「直播与回放必须同构」，见 streaming-code-block-override.tsx 头注释——只挂一边
 * 会出现两副面孔）。原先是回放独有的两小段，v0.10.2 需求15 把直播也接上同一个咨询点时抽出来，
 * 单源、两路共用，不再各画各的。渲染件画了空（返回 null）时外壳自己也不挂出来（见 CodeBlockShell）。
 */
import { useTranslation } from "react-i18next";
import { CodeBlockShell } from "./code-block-copy-button";
import type { CodeBlockRendererMount } from "@/features/session-kernel/plugins/types";

export function CodeBlockPluginHit({
  renderer,
  code,
  language,
}: {
  renderer: CodeBlockRendererMount;
  code: string;
  language: string;
}) {
  const { t } = useTranslation();
  const Renderer = renderer.Component;
  const source = renderer as { pluginId?: string; pluginLabel?: string };
  // v0.10.2 需求12（确认40）：被插件接管的代码块（画成动作卡/网页/流程图的）也带右下角复制按钮
  // ——外壳包住插件卡，复制的是接管前的原文 `code`。
  // 需求14 M1（K5）：接管可见性——右上角轻角标（hover 提亮，title 全称），「谁接管了这块」一眼可辨
  //（含遮蔽内置的场合）。角标是界面装饰，不参与搜索命中（否则正文里找不到的一处会被算进来）。
  const label = source.pluginLabel ?? source.pluginId;
  return (
    <CodeBlockShell code={code}>
      {label && source.pluginId ? (
        <div className="relative">
          <span
            data-no-search=""
            className="pointer-events-none absolute -top-0.5 right-1 z-10 rounded bg-background/70 px-1 text-2xs leading-4 text-muted-foreground/50"
            title={t("sessions.renderedByPlugin", { name: label, id: source.pluginId })}
          >
            ⚙ {label}
          </span>
          <Renderer code={code} language={language} />
        </div>
      ) : (
        <Renderer code={code} language={language} />
      )}
    </CodeBlockShell>
  );
}