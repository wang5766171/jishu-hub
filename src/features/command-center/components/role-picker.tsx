/**
 * 新建任务表单里的一组「角色选择」卡（v0.10.0 公司实测反馈轮第 3 条）：分派者、执行者各一张，
 * 每张里面是「智能体 + 模型」两个选择器。两张卡靠角色名、说明、图标和底色区分——用户原话
 * 「需要增加样式，增加区分」。
 */
import { ClipboardList, Hammer } from "lucide-react";
import { cn } from "@/lib/utils";
import type { AgentModels } from "../use-agent-models";
import { PickerMenu, type PickerOption } from "./picker-menu";

export type PickerRole = "dispatcher" | "executor";

export interface RolePickerProps {
  role: PickerRole;
  /** 角色名（「分派者」「执行者」）。 */
  title: string;
  /** 一句话说明这个角色干什么。 */
  hint: string;
  agentCaption: string;
  modelCaption: string;
  modelDefaultText: string;
  /** 候选清单（项目 / 智能体）还没读到。这时两组选择器写 `loadingText`，不拿「智能体」「智能体默认模型」冒充结果。 */
  loading?: boolean;
  /** 读取中的占位话。 */
  loadingText: string;
  agentId: string | null;
  agentOptions: PickerOption[];
  agentsDisabled: boolean;
  onAgentChange: (agentId: string | null) => void;
  models: AgentModels;
}

export function RolePicker({
  role,
  title,
  hint,
  agentCaption,
  modelCaption,
  modelDefaultText,
  loading = false,
  loadingText,
  agentId,
  agentOptions,
  agentsDisabled,
  onAgentChange,
  models,
}: RolePickerProps) {
  const dispatcher = role === "dispatcher";
  return (
    <div
      className={cn(
        "flex flex-col gap-2 rounded-lg border p-3",
        dispatcher ? "border-primary/40 bg-card" : "border-l2 bg-card",
      )}
      data-role-picker={role}
    >
      <div className="flex items-center gap-2">
        <span
          className={cn(
            "flex h-6 w-6 shrink-0 items-center justify-center rounded-md",
            dispatcher
              ? "bg-primary/10 text-primary-ink"
              : "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400",
          )}
          aria-hidden="true"
        >
          {dispatcher ? <ClipboardList className="h-3.5 w-3.5" /> : <Hammer className="h-3.5 w-3.5" />}
        </span>
        <div className="min-w-0">
          <p className="text-sm font-medium text-foreground" data-role-title={role}>
            {title}
          </p>
          <p className="text-xs text-muted-foreground">{hint}</p>
        </div>
      </div>
      <PickerMenu
        picker={`${role}-agent`}
        caption={agentCaption}
        value={agentId ?? ""}
        options={agentOptions}
        onChange={(value) => onAgentChange(value || null)}
        disabled={agentsDisabled}
        emptyText={loading ? loadingText : agentCaption}
      />
      <PickerMenu
        picker={`${role}-model`}
        caption={modelCaption}
        value={models.value}
        options={models.options.map((option) => ({ value: option.value, label: option.label }))}
        onChange={models.setValue}
        disabled={models.loading}
        // 智能体还没出来（候选清单在读）、或者换了智能体模型候选在重读：都是「读取中…」；读完了没有可选模型才是「智能体默认模型」。
        emptyText={loading || models.loading ? loadingText : modelDefaultText}
        mono
      />
    </div>
  );
}
