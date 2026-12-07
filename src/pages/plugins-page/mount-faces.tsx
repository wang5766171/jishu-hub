/** 插件卡的次挂载位标签（v0.10.1 需求1 B4-2：从 plugins-page.tsx 拆出来，只搬位置、不改行为）。 */
import { useTranslation } from "react-i18next";
import { Bell, FileCode2, Layers, LayoutDashboard, LayoutGrid, MousePointerClick, Palette, Pin, Rocket, Wrench } from "lucide-react";
import { listSessionPlugins } from "@/features/session-kernel/plugins/registry";
import { type FormValue, FORM_BADGE } from "./model";
// 第三轮评审修复：label 字段为死数据（十七轮⑤ 后展示只走 FORM_BADGE 词
// 表，此处仅剩 icon 用途）——删除防口径漂移。
const MOUNT_FACE_ICONS: Record<string, typeof LayoutGrid> = {
  "block-renderer": FileCode2,
  "dock-panel": LayoutDashboard,
  "sidebar-panel": LayoutDashboard,
  "rail-widget": Pin,
  "composer-trailing": Pin,
  "event-hook": Bell,
  "header-action": MousePointerClick,
  "tool-result-renderer": Wrench,
  "app-theme": Palette,
  "app-overlay": Layers,
};

/** 需求7 修1c：呈现位标签（文字化——用户看得懂「在哪用」，不再只悬停图标）。
 * 十七轮⑤：与形态徽章去重——主形态挂载位已由形态徽章承载（十六轮起
 * 挂载位即形态），此处只列**次挂载**（多挂载件的其余呈现位，如产物中心
 * = 侧边栏面板(主) + 事件钩子(次)）；文案统一形态徽章词表（同物同名），
 * pipeline 声明非挂载位，保留「流程」标注。 */
export function MountFaces({ pluginId, primary }: { pluginId: string; primary: FormValue }) {
  const { t } = useTranslation();
  const tr = (key: string, fallback: string) => (t(key) === key ? fallback : t(key));
  const desc = listSessionPlugins().find((p) => p.id === pluginId);
  const faces = [...new Set((desc?.mounts ?? []).map((m) => m.kind))]
    // 主形态挂载排除（theme ↔ app-theme 语义对应——app-theme 不在
    // PluginMount 联合但组合件运行时可能携带，字符串比较放宽；none/流水线
    // 无对应挂载不排）。
    .filter((k) => {
      const mount = k as string;
      return mount !== primary && !(primary === "theme" && mount === "app-theme");
    });
  const pipeline = desc?.pipeline ? ["pipeline"] : [];
  const all = [...faces, ...pipeline];
  if (all.length === 0) return null;
  return (
    <span className="inline-flex flex-wrap items-center gap-1">
      {all.map((k) => {
        const mount = k as string;
        const Icon = k === "pipeline" ? Rocket : MOUNT_FACE_ICONS[mount] ?? LayoutGrid;
        const f = k === "pipeline" || mount === "app-theme" ? null : FORM_BADGE[k as FormValue];
        const label =
          k === "pipeline" ? tr("plugins.mountPipeline", "流程")
          : mount === "app-theme" ? tr(FORM_BADGE.theme.key, FORM_BADGE.theme.fallback)
          : f ? tr(f.key, f.fallback)
          : mount;
        return (
          <span
            key={k}
            className="inline-flex items-center gap-0.5 rounded-full border border-l2 bg-muted/40 px-1.5 py-px text-2xs text-muted-foreground/80"
          >
            <Icon className="h-2.5 w-2.5" />
            {label}
          </span>
        );
      })}
    </span>
  );
}
