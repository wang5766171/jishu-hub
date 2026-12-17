/**
 * 项目记忆面板：项目页里的记忆区，与「记忆与进化」页同一套列表与编辑区
 * （MemoryManager），只换层参数与标题——「全局记忆」和「项目记忆」视觉与交互完全
 * 一致，学一次用两处。
 *
 * 项目层没有机制设置，也没有导入 / 导出（导出包是全局记忆目录）：这两个入口
 * 都不传。嵌在项目详情的窄面板里时用上下布局（列表在上、编辑区在下）。
 *
 * v0.10.0 公司实测反馈轮第 1 条：顶部一行「对哪些智能体生效」的说明——项目记忆对四家
 * 智能体都生效，不按智能体分；差别只在补发。
 */
import { useTranslation } from "react-i18next";
import { MemoryManager, type MemoryLayout } from "./memory-manager";

interface MemoryPanelProps {
  projectPath: string;
  /** 标题；缺省用「项目记忆」，空串 = 不显示标题（面板自带页签名时）。 */
  title?: string;
  layout?: MemoryLayout;
  /** 进来直接落新建态（记忆页「添加项目记忆」选完项目落进来，v0.10.2 需求9）。 */
  autoCreate?: boolean;
}

/** 「项目记忆对哪些智能体生效」的说明（项目详情的记忆页签与记忆页的项目分区共用）。 */
export function MemoryScopeNote() {
  const { t } = useTranslation();
  return (
    <p className="rounded-md border border-l2 bg-fill px-3 py-2 text-xs leading-relaxed text-muted-foreground" data-memory-scope-note>
      {t("memory.scopeNote")}
    </p>
  );
}

export function MemoryPanel({ projectPath, title, layout = "side", autoCreate = false }: MemoryPanelProps) {
  const { t } = useTranslation();
  return (
    <MemoryManager
      scope="project"
      projectPath={projectPath}
      title={title === undefined ? t("memory.projectTitle") : title}
      layout={layout}
      autoCreate={autoCreate}
      emptyTitleKey="memory.projectEmptyTitle"
      emptyDescKey="memory.projectEmptyDesc"
      banner={<MemoryScopeNote />}
    />
  );
}
