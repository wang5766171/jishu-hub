/**
 * 模型推荐目录的单源（原 config-sections.tsx 内的注册表与查表函数上移）：
 * 配置页与项目详情页的「默认模型」候选都从这一张表查，不再各写各的 if/else。
 */
import { CLAUDE_MODEL_CATALOG } from "./claude-models";
import { OPENCODE_MODEL_CATALOG } from "./opencode-models";

/** 模型推荐目录注册表：adapter 经 surface.model_catalog 声明使用哪份。 */
const MODEL_CATALOGS: Record<string, { value: string; labelKey: string }[]> = {
  claude: CLAUDE_MODEL_CATALOG,
  opencode: OPENCODE_MODEL_CATALOG,
};

/** 按声明目录取候选项（未声明 = 空目录，仅自由输入）。入参按结构收——配置页传
 *  ConfigSurfaceFlags、项目详情页传 ConfigSurface 联合，这里只读 model_catalog；
 *  kind 备着是让「没有 model_catalog 的联合成员」也能通过弱类型检查。 */
export function modelCatalogOptionsFor(
  surface: { kind?: string; model_catalog?: string | null } | undefined,
  t: (key: string) => string,
) {
  const catalog = surface?.model_catalog ? MODEL_CATALOGS[surface.model_catalog] : undefined;
  if (!catalog) return [];
  return catalog.map((m) => ({ value: m.value, label: t(m.labelKey) }));
}
