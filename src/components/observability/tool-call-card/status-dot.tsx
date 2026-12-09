/**
 * 状态点住在会话内核里（v0.10.1 评审 P1）：轮组视图（内核）和工具卡（页面目录）都要用它——放在内核，两头都是
 * 上层依赖下层（DEVELOP_READ §8.1 四层单向依赖）。定义在页面目录的话，内核里那一行就得反向去引页面层。
 * 这一行再导出是留给同目录几张工具卡的：它们照旧从 ./status-dot 取，方向没变（页面 → 内核）。
 */
export { ToolStatusDot, overallStatus } from "@/features/session-kernel/shell/tool-status-dot";
