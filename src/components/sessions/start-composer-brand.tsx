/**
 * 新对话页空态的品牌区（v0.10.1 需求1 B2-7，HDS Batch 6；评审 S2）：应用的标记 + 一句话，放在空态最上面。
 *
 * 空态只有这一套——下面照旧是 v0.9.8 就有的场景推荐条（在输入区里）和输入区；装后引导卡在插件市场页。
 * 那句话原来就是一个单独的标题（带着项目名），这里原样留着当 tagline；指挥台的发起页共用这一屏，标题文字由外面给。
 * 标记和标题栏是同一个图标，浅色配色下同样用浅色版。
 */
import type { ReactNode } from "react";
import logoSvg from "@/assets/logo.svg";
import logoLightSvg from "@/assets/logo-light.svg";
import { useTheme } from "@/hooks/use-theme";

export function StartComposerBrand({ heading }: { heading: ReactNode }) {
  const { theme } = useTheme();
  return (
    <div className="mb-14 flex w-full max-w-[var(--message-content-max-width)] flex-col items-center" data-start-composer-brand="">
      <img
        src={theme === "light" ? logoLightSvg : logoSvg}
        alt=""
        draggable={false}
        className="pointer-events-none mb-4 h-10 w-10 rounded-lg"
        data-start-composer-mark=""
      />
      <h1
        className="w-full text-center text-[2rem] font-medium leading-tight tracking-normal text-foreground"
        data-start-composer-heading=""
      >
        {heading}
      </h1>
    </div>
  );
}
