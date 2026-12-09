import { TurnCostLabel } from "./turn-cost-label";
import { SESSION_PLUGIN_CONTRACT_VERSION } from "../types";
import type { SessionPluginDescriptor } from "../types";

/**
 * 回合花销插件（v0.10.1 需求1 C-3）：混合插件的样例（hybrid-samples/turn-cost）转正成内置件。
 *
 * composer 尾部的常驻挂件——本轮花了多少钱，保温另起一段；复用 TurnCostLabel 组件
 *（数据面是 session-usage 缓存层，回合结束和打开会话时刷新；没有价格信息时组件自己不画）。
 * 挂件本体 `./turn-cost-label` 是这个插件自己的内容件，放在插件目录里（v0.10.1 评审 P1：内建插件不引用
 * 页面目录，DEVELOP_READ §8.1；它只有这一个使用方）。
 * 登记在后端的内置会话插件清单上：不在禁用集里就是启用（默认装）；装过的同名样例不再交给前端
 * 装配（同装去重，内置登记优先）。
 */
export const turnCostPlugin: SessionPluginDescriptor = {
  id: "session.turn-cost",
  displayNameKey: "sessionPlugins.turnCost.name",
  displayNameFallback: "回合花销",
  descriptionKey: "sessionPlugins.turnCost.description",
  descriptionFallback: "输入框旁常驻本轮花了多少钱；保温花费另列一段，没有价格信息时不显示",
  contractVersion: SESSION_PLUGIN_CONTRACT_VERSION,
  source: "builtin",
  permissions: ["read:session-usage"],
  mounts: [
    {
      kind: "composer-trailing",
      Component: function TurnCostWidget({ ctx }) {
        return <TurnCostLabel sessionId={ctx.sessionId} />;
      },
    },
  ],
};
