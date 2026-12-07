/**
 * 场景包（suites）：把积木按「依赖」组合，供 run.mjs --suite 选择。
 *   smoke        不需要模型与网络——驱动能力 + 输入区菜单 + 导航 + 市场页面
 *   conversation 需要可用模型——会在当前项目新建测试会话（附件用例仅 Windows）
 *   market       需要联网——真实安装扩展（每个安装用例装完即卸；冲突卡一律取消；末条兜失败残留）
 *   fixround     v0.9.8 评审修复轮——十条修复的界面层验证（F7 联网真装一个冲突扩展并选
 *                「停用并安装」，验完卸载即自动恢复；末尾两块还原用例兜失败残留）
 *   compact      v0.9.8 需求7 补充轮——斜杠命令与上下文压缩（每个用例先往新会话发两条
 *                各约 9 万字符的消息使会话可压缩；EC-5 会真的取消一次压缩）
 *   search       v0.9.8 需求23 搜索体验优化与补充轮——SE-1~SE-3、SE-7、SE-8、SE-11、SE-13、SE-15 不需要模型；
 *                SE-4~SE-6、SE-9、SE-10、SE-12、SE-14 需要可用模型（SE-4 起新建一个带独一无二关键词的
 *                测试会话，往里发四条短消息，留在项目里；SE-14 另新建一个会话发一条带工具标签的消息）。
 *                SE-14、SE-15 是评审修复轮 R2 的工具标签用例（用户裁决 8）：SE-14 量内联形态（自己造数），
 *                SE-15 量尾随形态（在项目已有会话里找，找不到就跳过——这种形态没有可靠的自动化造数）
 *   unread       v0.9.8 需求24 行首绿点点击后无法消除——UN-1、UN-2 普通会话回归；
 *                需要可用模型（在会话里发一条慢消息，回合结束前切走，造出一笔未读）
 *   approval     v0.9.8 评审修复轮 R2（用户裁决 9）——工具执行审批：AP-1 同意 / AP-2 不同意 / AP-3 框架
 *                默认不替用户放行 + APX-1 还原；需要可用模型；会切换访问权限档位（用例内还原）
 *   memory       v0.10.0 需求1 记忆与指令体系——MC-1~MC-10 真实命令（隔离的临时 JISHU_HUB_HOME）、MG-1~MG-19 界面、
 *                MGX-1 还原核对；MG-9 / MG-15 / MG-18 要把一次性项目用真实命令 jishu-cli chat send 登记进项目列表
 *                （占少量模型用量；没有 jishu-cli 或模型时这三块跳过）
 *   memory-live  v0.10.0 需求1 对话场景——MM-1~MM-8 需要可用模型（每块新建测试会话，占模型用量；MM-6 如实跳过）
 *                + MGX-1 还原核对
 *   command      v0.10.0 需求2 任务指挥台——CC-1~CC-8 界面（CC-4 / CC-6 没有现成任务时会建一个并取消：分派要模型，
 *                没有模型它停在「需要你处理」；CC-8 回归收发要模型）+ 任务批次（原需求3）CB-1~CB-7 界面（只用档案里现成的任务：
 *                走完且有步骤的、多批次的任务没有时对应块如实跳过——多批次的数据要等 command-live 的 BM 跑过）
 *   command-live v0.10.0 需求2 真实路径——CM-1~CM-12 + 评审修复轮需模型的 CR-1~CR-8、CR-12、CR-13、CR-15、CR-16、CR-21（分派中取消/删除不复活）+ 任务批次（原需求3）BM-1~BM-2：每块经界面建真实任务（方案确认门：建完停在
 *                「待确认方案」，用例点「开始执行」）、让模型真的执行（占模型用量，每块 1~10 分钟）；
 *                目标是一次性项目（真实命令登记，要已构建的 jishu-cli）；CM-3~CM-5 会切换访问权限档位（用例内调回）
 *   command-feedback  v0.10.0 公司实测反馈轮·第一批——FB-1（不需要模型：点「新建任务」后点得回原任务）；
 *                FB-2 / FB-4（要模型：回合在后台跑时切档位不打断、切页回来用户消息还在、不切页再发一条）；
 *                FB-3（要模型 + 已构建的 jishu-cli：经界面建真实任务，步骤在跑时切档位，任务正常完成）。
 *                FB-2 / FB-3 会切换访问权限档位（用例内调回）；测试建的任务、会话、一次性项目留着（默认；要删得写 --cleanup）
 *                第八批（2026-12-01 装包后第三轮反馈·补充）——FB-21 / FB-22 / FB-23 / FB-24（都不需要模型：
 *                「需要你处理」是公共右侧栏、收起为胶囊；看板能力中心开日志中心；会话页产物中心 / 日志中心、会话头没有记忆按钮）
 *                第九批（2026-12-02）——FB-25（要模型：调整方案与方案卡片）/ FB-26（不需要模型：看板列 = 会话列、能力中心同位）
 *   claude-transport v0.10.0 需求11 / 需求12——Claude Code 两种启动方式（桥接 / 命令行）下的发消息与按停止；要 Claude Code 已装、
 *                它自己配置里的模型可用。平时启动的实例跑桥接方式的两条，用 start.mjs --dead-bridge-shim 启动的实例跑命令行方式的四条；
 *                CT-7 是 Jishu Agent 停止的回归（要模型，一律 flash）
 *   v0100-extpkg v0.10.0 需求6 §六 / 需求13（装包后反馈）——扩展包页签的开关（R6-EG1a 只读；R6-EG1b 真的关一个再打开）、
 *                扩展更新后仍显示可更新（R13-UG1 联网：内置包「卸载更新」→「更新」）。后两条改真实环境、用例里原路恢复并核对，
 *                所以不并进 full，点名才跑
 *   v0101-ui    v0.10.1 需求1 A 部分的界面层——氛围光开关 / 氛围层 / 滚动暂停 / 拨回关（UL-2 ~ UL-4 拨真实设置，
 *                收尾拨回）、弹窗与命令面板不透明的面、输入区聚焦光晕、全局兜底页三段式；不需要模型与网络
 *   full         smoke + conversation + market
 */
import { driverCases } from "./blocks/driver.mjs";
import { composerCases } from "./blocks/composer.mjs";
import { navigationCases } from "./blocks/navigation.mjs";
import { marketCases, marketViewCases } from "./blocks/market.mjs";
import { conversationCases } from "./blocks/conversation.mjs";
import { fixRoundCases, fixRoundCleanupCases, fixRoundReloadCases, fixRoundViewCases } from "./blocks/fix-round.mjs";
import { compactCases } from "./blocks/compact.mjs";
import { searchCases } from "./blocks/search.mjs";
import { unreadCases } from "./blocks/unread.mjs";
import { approvalCases } from "./blocks/approval.mjs";
import { commandCenterFeedbackCases } from "./blocks/command-center-feedback.mjs";
import { memoryCleanupCases, memoryCliCases, memoryGuiCases, memoryModelCases } from "./blocks/memory.mjs";
import { commandCenterBatchCases, commandCenterBatchModelCases, commandCenterCases, commandCenterCleanupCases, commandCenterModelCases, commandCenterReviewCases, commandCenterReviewModelCases } from "./blocks/command-center.mjs";
import { requirement5Cases, requirement6Cases, requirement7Cases, requirement7PackCases } from "./blocks/v0100-experience.mjs";
import { extensionPackageCases } from "./blocks/extension-packages.mjs";
import { closeoutCases, closeoutModelCases } from "./blocks/closeout.mjs";
import { closeoutLiveCases } from "./blocks/closeout-live.mjs";
import { notesCases } from "./blocks/notes.mjs";
import { seventhFeedbackCases } from "./blocks/seventh-feedback.mjs";
import { eighthFeedbackCases } from "./blocks/eighth-feedback.mjs";
import { leadVisibilityCases } from "./blocks/lead-visibility.mjs";
import { leadStartHygieneCases } from "./blocks/lead-start-hygiene.mjs";
import { artifactScrollCases } from "./blocks/artifact-scroll.mjs";
import { claudeTransportCases } from "./blocks/claude-transport.mjs";
import { v0101UiCases } from "./blocks/v0101-ui.mjs";

// 安装类执行顺序：纯键盘安装在前（候选靠前的留给它），鼠标安装在后，还原最后
const orderedMarket = [...marketCases].sort((a, b) => Number(b.id === "C3") - Number(a.id === "C3") || Number(a.cleanup) - Number(b.cleanup));

const smoke = [...driverCases, ...composerCases, ...navigationCases, ...marketViewCases];
// 修复轮：页面类在前，对话类随后，真装冲突扩展，会重载页面的套装用例（F6）排在全部对话用例
// 之后（重载后几秒内界面未落定，紧跟的对话用例会误判），还原收尾
const fixround = [...fixRoundViewCases, ...fixRoundCases, ...fixRoundReloadCases, ...fixRoundCleanupCases];

export const SUITES = {
  smoke: { name: "基础冒烟", desc: "不需要模型与网络；C4c 会切换访问权限档位（用例内切回并读回）", cases: smoke },
  conversation: { name: "对话", desc: "需要可用模型；在当前项目新建测试会话（测试会话留着）。C6 让智能体写一个 html 文件并用 preview_html 预览它，那个文件也留在项目里；C7 让模型输出一段读不出来的 jishu-plan 代码块", cases: conversationCases },
  market: { name: "市场安装", desc: "需要联网；真实安装扩展，装完即卸", cases: orderedMarket },
  fixround: {
    name: "评审修复轮",
    desc: "需要可用模型；F7 另需联网（真装冲突扩展并选「停用并安装」，验完自动恢复）；还原用例始终执行",
    cases: fixround,
  },
  compact: {
    name: "斜杠命令与压缩",
    desc: "需要可用模型；每个用例先往新会话发两条各约 9 万字符的消息使会话可压缩（占用模型用量，测试会话留在项目里）；EC-5 会真的取消一次压缩；EC-10、EC-11 验证回合进行中发的 /compact 进待发送区、回合结束才执行；EC-11 另在 /compact 前后各排一条消息，核对三条按顺序执行",
    cases: compactCases,
  },
  search: {
    name: "搜索体验",
    desc: "v0.9.8 需求23 搜索体验优化与补充轮 + 评审修复轮 R2 的工具标签用例：SE-1~SE-3、SE-7、SE-8、SE-11、SE-13、SE-15 不需要模型；SE-4~SE-6、SE-9、SE-10、SE-12、SE-14 需要可用模型（新建一个带独一无二关键词的测试会话，往里发四条短消息；SE-14 另新建一个会话发一条带工具标签的消息；都留在项目里）。SE-15 会打开侧栏搜「@[」命中的最多 5 个已有会话",
    cases: searchCases,
  },
  unread: {
    name: "未读标记",
    desc: "v0.9.8 需求24：行首绿点 / 红点（没看过的回合结果）点开后不再出现——UN-1、UN-2 普通会话回归；需要可用模型（发一条慢消息并在回合结束前切走，造出未读；会话留在项目里）",
    cases: unreadCases,
  },
  approval: {
    name: "工具执行审批",
    desc: "v0.9.8 评审修复轮 R2（用户裁决 9：同意与不同意各有自动化）——AP-1 点「仅本次允许」命令真的执行、AP-2 点「拒绝」命令没有执行、AP-3 框架默认不替用户放行（按 Esc 拒绝并报错）；需要可用模型；会切换访问权限档位（用例内 try/finally 切回、APX-1 兜底、切回后读回核对）",
    cases: approvalCases,
  },
  memory: {
    name: "记忆与指令体系",
    desc: "v0.10.0 需求1：MC-1~MC-10 真实命令（隔离的临时 JISHU_HUB_HOME）、MG-1~MG-19 界面（公司实测反馈轮：MG-10 能力中心「对话记忆」卡片与悬浮窗（会话头不再有记忆按钮）、MG-19 记忆页全局 / 项目切换；MG-9 / MG-15 / MG-18 要把一次性项目用真实命令 jishu-cli chat send 登记进项目列表，占少量模型用量；没有 jishu-cli 或模型时这三块跳过）+ MGX-1 还原核对。测试建的记忆经界面删除；个性化指令历史会留下测试版本（产品没有清空历史的入口）",
    cases: [...memoryCliCases, ...memoryGuiCases, ...memoryCleanupCases],
  },
  "memory-live": {
    name: "记忆与指令体系·对话",
    desc: "v0.10.0 需求1 对话场景：MM-1~MM-8 需要可用模型（每块新建测试会话并发消息，占模型用量；MM-6 需要过线 / 压缩后的长会话，如实跳过；测试会话与测试记忆用完经界面删除）+ MGX-1 还原核对",
    cases: [...memoryModelCases, ...memoryCleanupCases],
  },
  command: {
    name: "任务指挥台",
    desc: "v0.10.0 需求2：CC-1~CC-8 界面（CC-4 / CC-6 没有现成任务时会经界面建一个任务并取消——分派要模型，没有模型它停在「需要你处理」；CC-8 回归收发要模型）+ 任务批次（原需求3）CB-1~CB-7 界面（只用档案里现成的任务，不发分派；多批次的数据没有时 CB-6 / CB-7 如实跳过）+ 装包后第九轮反馈（2026-12-05）CC-11~CC-15：会话页「任务」面板只显示当前任务、主会话里也认得出任务、方案卡片点一步进它的会话、看板上点列表不跳会话（只用档案里现成的任务，没有合用的数据时如实跳过）；装包后补充调整（2026-12-05 晚）CC-17：会话页「任务」面板上进看板的图标钮（方形、只有图标、悬停提示「进入任务看板」、点了落在这个任务的看板；只用档案里现成的任务，会话落盘已不在的跳过）",
    cases: [...commandCenterCases, ...commandCenterReviewCases, ...commandCenterBatchCases, ...commandCenterCleanupCases],
  },
  "command-live": {
    name: "任务指挥台·真实路径",
    desc: "v0.10.0 需求2 真实路径：CM-1~CM-12 每块经界面建真实任务、让模型真的执行（占模型用量，每块 10~25 分钟）；目标是一次性项目，用真实命令 jishu-cli chat send 登记（要已构建的 jishu-cli，临时目录在 <home>/.jishu-hub-e2e-projects）；CM-3~CM-5 会切换访问权限档位（用例内调回）；CM-6 会把「疑似卡住」阈值调到 1 分钟（用例内调回）。任务批次（原需求3）BM-1~BM-2：做完一批再安排一批 / 取消之后接着做（各要两轮分派与执行，占模型用量）。装包后第九轮反馈 CC-16：步骤一开始执行，看板上的「进入会话」随即出现（flash；建一个只跑一条约 3 分钟命令的任务，量完经界面取消）；同一条里顺带核对步骤会话面板上的看板图标钮点了落在看板",
    cases: [...commandCenterModelCases, ...commandCenterReviewModelCases, ...commandCenterBatchModelCases, ...commandCenterCleanupCases],
  },
  "command-feedback": {
    name: "公司实测反馈轮·第一至八批",
    desc: "v0.10.0 公司实测反馈轮第一至七批。第一批：FB-1 点「新建任务」先进会话页签的新会话页、表单在「看板」页签里、点得回原任务（不需要模型；装包后第八轮反馈第 3 / 4 条起）；FB-2 回合在后台跑时切换访问权限档位不打断、输出中切到管理页再回来用户消息还在（要模型）；FB-3 经界面建真实任务，步骤在跑时切档位，步骤不被打断、任务正常完成，步骤会话首轮就看得到派发的那条消息（要模型和已构建的 jishu-cli，目标是一次性项目）；FB-4 不切页、输出中再发一条，两条都在（要模型）。第二批：FB-5 勾「方案出来后直接开始执行」建任务，不停下来等确认（要模型和已构建的 jishu-cli）；FB-6 新建表单两组选择器里不能选的智能体带原因（不需要模型）；FB-7 进指挥台落在哪（不需要模型；会整页刷新一次）。第三批：FB-8 新建表单的分派者、执行者两组「按钮 + 弹层」选择器（不需要模型）；FB-9 执行模型定格——建完任务后在聊天页换掉全局激活模型，步骤照旧用建任务时选的（要模型和已构建的 jishu-cli；会切换聊天页的全局激活模型，用例内调回）；FB-10 新建表单记住上次选的执行者（要模型；开发实例的这个页面会记住那个执行者）。第四批：FB-11 步骤受阻后分派者自己处置——引擎请分派者看一眼，时间线 / 处理卡 / 分派者对话里都看得到（要模型和已构建的 jishu-cli）。第五批：FB-12 会话模式里和主智能体说话（要模型和已构建的 jishu-cli）；FB-13 顶部任务条与看板 / 会话切换（不需要模型）。第六批：FB-14 产物页签——任务做完后按批次 / 步骤列出它写过的文件，点开预览（要模型和已构建的 jishu-cli）；FB-15 产物页签的空态与任务条三项（不需要模型）。第七批（2026-12-01 装包后第三轮）：FB-18 会话页签里的会话页原样铺满右栏（要模型和已构建的 jishu-cli）；FB-19 步骤在后台跑长命令、人没在它的会话页上，之后点「进入会话」按进行中显示——停止键 + 进行中提示，回合结束后恢复可发送、任务完成（要模型和已构建的 jishu-cli；约 6 分钟）；FB-20 同 FB-18 的量法，用档案里现成的任务（不需要模型；装了新包之后的冒烟用）。第八批（2026-12-01 装包后第三轮反馈·补充，都不需要模型）：FB-21 看板里「需要你处理」是公共右侧栏——标题行与主区顶边对齐、收起为右上角胶囊；FB-22 会话页签里同上（与会话头对齐）；FB-23 看板能力中心 → 日志中心开在右侧栏，切会话页签不丢、不重复画，回得去「需要你处理」；FB-24 会话页的产物中心 / 日志中心在公共右侧栏里，会话头没有记忆按钮（对话记忆从能力中心打开）。第九批（2026-12-02）：FB-25 待确认方案时看板点「调整方案」→ 会话里的方案卡片 → 说一句怎么改 → 新卡片 → 在卡片上开始执行（要模型）；FB-26 看板内容列与会话列左右缘对齐、两页的能力中心在同一个位置（不需要模型）。FB-2 / FB-3 会切换访问权限档位（用例内调回）；测试建的任务、会话、一次性项目留着",
    cases: commandCenterFeedbackCases,
  },
  "v0100-exp": {
    name: "需求5/6/7·界面",
    desc: "v0.10.0 需求5 / 6 / 7 的界面层（都不需要模型）：命令卡折叠（现成会话里找得到才算）、git 分支徽标（git 项目显示 / 非 git 项目不显示）、标签栏「+」、思考档位按会话记、插件中心里随包扩展的卡、首次关闭弹窗、设置页「关闭窗口时」。会真的关一次开发实例的窗口（点取消）、会改一次关闭行为设置（用例内调回）；内置扩展真的启停那几条等用户裁决，如实跳过",
    cases: [...requirement5Cases, ...requirement6Cases, ...requirement7Cases].filter((c) => c.needs !== "model"),
  },
  "v0100-exp-live": {
    name: "需求5/6/7·真实路径",
    desc: "v0.10.0 需求5 / 6 / 7 需要模型的三条：临时仓库里切分支 / 新建分支（项目用 jishu-cli 真实登记，占一点模型用量，用例收尾移除）、A 会话选高档位后新开 B 仍是模型默认、回合在跑时请求退出的确认弹窗。各发一到两条很短的消息",
    cases: [...requirement5Cases, ...requirement6Cases, ...requirement7Cases].filter((c) => c.needs === "model"),
  },
  "v0100-pack": {
    name: "需求7·直启冒烟",
    desc: "v0.10.0 需求7 要真实构建的五条：装包后直启正式构建再跑（WEBVIEW2_USER_DATA_FOLDER=<仓库外的临时目录> node scripts/e2e/start.mjs --exe src-tauri/target/release/jishu-hub.exe）。按顺序跑、后一条接着前一条的状态：首次关闭选托盘并记住 → 缩在托盘时再启动一次把窗口叫回来（单实例）→ 记住生效直接进托盘 → 设置「直接退出」后回合在跑时点关闭走退出确认（要模型，新对话发一条数数的慢消息）→ 不勾「记住」点「直接退出」程序退出。最后一条跑完应用就退出了；托盘图标上的单击、托盘菜单留给人手点。开发实例上第二条跳过",
    cases: requirement7PackCases,
  },
  "v0100-extpkg": {
    name: "扩展包开关与更新状态",
    desc: "v0.10.0 需求6 §六 / 需求13（2026-12-06 装包后反馈的两处修复），开发实例或直启的正式构建上跑：R6-EG1a 扩展包页签每张卡有开关、开关与登记簿一致（只读）；R6-EG1b 真的关一个扩展包（有启停闸门的优先）→ 卡还在、开关是关、带「已禁用」→ 离开再进仍是关 → 打开恢复；R13-UG1 联网：内置扩展包「卸载更新」后卡上立刻是「可更新」→ 点「更新」后立刻是「最新」。后两条改真实环境（引擎设置里的扩展注册、登记簿、启停闸门，UG1 还有实装目录），做完核对「结束 = 开始」，中途失败 / 超时 / 中断由还原动作恢复并再核对一次；UG1 只做能原路走回来的那种（实装版本 ≠ 内置版本且实装的就是最新版），「卸载更新」弹出「能力重叠」确认卡时取消并如实跳过",
    cases: extensionPackageCases,
  },
  closeout: {
    name: "收口批·界面",
    desc: "v0.10.0 收口批（不占需求编号）：SK-CG-1 移除项目后能在「已隐藏的项目」里取消隐藏（加一个一次性项目、经界面移除再找回；收尾再移除并删目录）；SK-CG-2 首次右键菜单丢失的复现与验证（整页重载后立刻打开短 / 长 / 带图片的会话并右键，记下每个 scroll 事件）；SK-CG-4 整页报错界面如实跳过。都不需要模型",
    cases: closeoutCases,
  },
  "closeout-live": {
    name: "收口批·真实路径",
    desc: "v0.10.0 收口批需要模型或改真实环境的用例：删会话立即停引擎、关内置扩展 → 重启仍关 → 再开恢复（D17-A，6a 与 6b 之间要重启开发实例；做完恢复）、生成中打断 ≥5 次（T2）、「打断并继续」（C4）、任务思考等级回归、托盘态任务推进、有任务时从托盘退出弹窗。SK-CG-3 要环境变量 JISHU_E2E_DEV_LOG 指向开发实例的日志",
    cases: [...closeoutLiveCases, ...closeoutModelCases],
  },
  notes: {
    name: "一页纸批注·界面",
    desc: "v0.10.0 收口批之后的一页纸批注与 2026-12-04 的三条界面反馈（都不需要模型；只用档案里现成的任务，没有的如实跳过）：ON-1 看板右上角的设置钮直达插件中心「任务指挥台」卡的设置页（七项）；ON-2 新建任务的默认值跟着那张卡走（分派者 / 执行者都是内置智能体，默认审批方式与「自动执行」默认勾选取卡里的设置；用例里改两次卡里的设置、收起又放回「上次建任务选的」）；ON-3 同一件事不写两遍（任务标题 / 需要你处理 / 批次状态 / 步骤的项目与执行者）；ON-4 看板上点产物 = 右侧栏里打开会话页那一个产物中心。指挥台的设置本身（CC-7）在 command 场景包里，能力中心贴右上角（FB-26）在 command-feedback 里",
    cases: notesCases.filter((c) => c.needs !== "model"),
  },
  "notes-live": {
    name: "一页纸批注·真实路径",
    desc: "v0.10.0 一页纸批注需要模型的两条，分三段：ON-6a 建一个步骤要跑约 3 分钟长命令的任务，等到它正在执行就停（要模型和已构建的 jishu-cli，目标是一次性项目）；ON-7 趁着那一步还在跑，核对退出弹窗的说法和「重启后自动重试」的开关一致（开关开着说任务步骤下次启动会自动接着跑，关着才是原句；两次都点「继续等待」，应用不退）；然后重启开发实例；ON-6b 核对那一步被自动重新执行、接着原来的会话把任务做完（要模型）。默认就保留测试数据（写了 --cleanup 的话 ON-6a 收尾会把任务取消删掉）",
    cases: notesCases.filter((c) => c.needs === "model"),
  },
  feedback7: {
    name: "装包后第七轮反馈·界面",
    desc: "v0.10.0 装包后第七轮反馈（2026-12-04 晚）不需要模型的两条，只用档案里现成的任务（没有的如实跳过）：SF-1 进指挥台默认在「会话」页签、左栏「新建任务」先进会话页签的新会话页、表单在「看板」页签里（第八轮反馈第 3 / 4 条起；会整页刷新一次）；SF-2 会话里的方案卡片和看板同一份步骤、有宽度上限、步骤多列",
    cases: seventhFeedbackCases.filter((c) => c.needs !== "model"),
  },
  "feedback7-live": {
    name: "装包后第七轮反馈·真实路径",
    desc: "v0.10.0 装包后第七轮反馈需要模型的七条（一律 flash；测试建的任务、会话、一次性项目留着，默认就保留，要删得写 --cleanup）：SF-3 在会话里一句话发起任务（事项明确）→ 主智能体不问、回复里写了它定的验收标准、直接出方案 → 出方案期间会话里有「正在出方案」在动、引擎的提示词和方案文字不露出 → 方案卡片 = 看板步骤（第八轮反馈第 1 / 2 条起：会话上方没有飘着的按钮、事项明确不问）；SF-4 话很含糊的一条：主智能体问了就验「只问一次、选项里带不填」，它不问就如实跳过（不算通过）；SF-4b / SF-4c 话里明说要它问（「你来问我，我选不填」/「先问清楚我的想法再出方案」）：只问一次、选项里带「不填」、人答完不再问第二个问题、直接出方案；SF-5 步骤写了没登记的真实目录 → 自动登记成项目（分派者没照做就如实跳过）；SF-6 看板表单发起的任务出方案中途切到会话页签，照样看得到「正在出方案」；TL-D1 模型设置里按模型选「默认思考」→ 新会话实际用的就是那一档（需求6 第 4 条；两条很短的消息；会临时改当前激活模型的默认思考，收尾调回）。SF-3 / SF-4 / SF-4b / SF-4c / SF-5 / SF-6 会把「任务指挥台」卡的「自动执行」默认临时改成不勾（收尾调回）；发起页上换过的分派模型 / 智能体建完任务会被产品记成「上次选的」，收尾写回运行前的值",
    cases: seventhFeedbackCases.filter((c) => c.needs === "model"),
  },
  feedback8: {
    name: "装包后第八轮反馈·界面",
    desc: "v0.10.0 装包后第八轮反馈（2026-12-05 凌晨）不需要模型的三条（需求2 第 3 / 4 条、需求10）：EF-1 指挥台的发起页就是常规新会话页那一屏（标题 / 输入框 /「+」/ 审批方式胶囊 / 模型 / 底行的项目范围与智能体；1440 与 2400 都量、都截图）；斜杠面板里没有扩展命令，手输一条扩展命令点发送 → 弹窗提示、不建任务；EF-2 新会话页 ⇄ 新建表单随页签切换、草稿不丢、取消回新会话页；EF-3 输入框下面那一行：「项目」这一组贴着自己的内容、组里的切换钮到「智能体」只隔这一行自己的间距（常规新会话页 1440 / 2400 / 窄窗口，发起页 1440 / 2400）。EF-1 / EF-3 会临时改视口尺寸（收尾调回）；开过表单的用例半路失败留下草稿时收尾经界面点「取消」",
    cases: eighthFeedbackCases.filter((c) => c.needs !== "model"),
  },
  "feedback8-live": {
    name: "装包后第八轮反馈·真实路径",
    desc: "v0.10.0 装包后第八轮反馈需要模型的一条（flash；测试建的任务、一次性项目留着，带 --keep 跑；要已构建的 jishu-cli）：EF-4 发起页上选的分派模型 / 审批方式 / 项目范围（一次性项目；有别的已安装智能体时还有分派者）都进了建任务入参；「+」挂一个技能（有「扩展」分组再挂一个扩展）发起，落在新任务的会话页签上，主智能体会话的第一句里带着它、任务标题和目标里不带、第一条用户气泡里画着它（建完就读、随即取消任务）。会把「自动执行」默认临时改成不勾；发起页上换的分派模型 / 智能体建完任务会被产品记成「上次选的」，收尾写回运行前的值",
    cases: eighthFeedbackCases.filter((c) => c.needs === "model"),
  },
  "lead-visibility": {
    name: "主智能体的会话不进常规会话区",
    desc: "v0.10.0 需求2 装包后反馈（用户：「任务主会话，在常规会话中也能看到……常规会话区不应该能看到才对」；裁决「只能给会话ID打标记」）：LV-D1 发起一个任务、等主智能体回话，项目清单里没有主智能体的工作目录、默认读的会话清单里没有主智能体的会话（点名要才有），项目页搜不到它的卡片，任务区的「会话」页签照旧；LV-D2 把主智能体的工作目录「打开目录」添加成项目（系统的选目录对话框由 user32 代填），进去左栏里只有普通会话（主智能体的会话一条不列），开一条普通会话后项目页清单里有它、左栏和普通会话清单各多 1 条，搜普通会话自己的话命中、搜主智能体的话 0 命中（聊天模型临时换成 flash，收尾写回）。一律 flash；测试建的任务、会话、添加的项目留着（默认就保留，要删得写 --cleanup），两条都能重复跑。**hub 目录应当是隔离的**（跑在真实 hub 目录上时 LV-D2 会在真实的主智能体工作目录里留一条测试会话，这个目录从此作为项目出现在项目页里）；隔离目录别放在系统临时目录下（扫描规则是「临时目录不算项目」，LV-D2 后半会误报）；装着开发实例和安装版两个窗口时按程序路径认实例（环境变量 JISHU_HUB_EXE，否则仓库 target 目录下的那个）",
    cases: leadVisibilityCases,
  },
  "lead-start-hygiene": {
    name: "主智能体起手那一轮不乱动工具",
    desc: "装 08:13 的包之后产物中心里多出 …/command-center/dispatcher/nul（用户：「我想查的是为何他会写一个nul，能不能解决，而不是不让他有写的权限」）：LH-1 经界面发起 N 个任务（环境变量 JISHU_E2E_LH_TRIALS，默认 5），每个等主智能体回完起手那一轮、读它的会话落盘，这一轮里不该有 write / edit 的工具结果；读完立刻取消任务，执行者不会动手。LH-2 / LH-3 是「它先用提问卡问、人答完、它再交方案动作」那一下（LH-3 的话里另点了一个真实存在的一次性项目目录）：人答完之后那一段不该有 write / edit 的工具结果；它没问的那次不算数。工具名是从会话落盘的 tools 数组里读的（timeline 的工具结果条目上没有名字），用例开头先拿一份假落盘自检。每次明细里记「怎么交的」（jishu_action 工具 / 文字里的动作块 / 没交）——12-05 下午用户选定「给它一个交动作的工具」之后，内置主智能体的动作应当经工具交；写成文字里的动作块引擎照样认，不算乱写，次数如实汇总。要模型，一律 flash；测试建的任务留着（默认就保留，要删得写 --cleanup）；**hub 目录必须是隔离的**。改提示词前后各跑一轮、N 大一点，就是对照实验",
    cases: leadStartHygieneCases,
  },
  "artifact-scroll": {
    name: "需求9·产物中心滚动",
    desc: "v0.10.0 需求9 产物中心：产物很多时下方的看不到、没法滚动。CM-1 要模型（flash）：真实会话里写 40 个文本文件和长 txt / 长 Markdown / HTML，再打开产物中心把清单滚到底、点最后一项、把长文本预览滚到底（目标是一次性项目，用真实命令登记，要已构建的 jishu-cli；测试建的会话和项目留着，默认就保留，要删得写 --cleanup）。CG-1 ~ CG-4 / CG-6 / CG-7 不需要模型：在 CM-1 留下的会话（或以前跑 CM-1 留下的）上量文件清单浮层、预览正文（长文本 / 长 Markdown / HTML 内部）、标签条横向滚动、窗口 600px 高；CG-6 会临时改视口尺寸（用例内调回）。CG-5（看板上的产物中心）没有产物很多的任务时如实跳过",
    cases: artifactScrollCases,
  },
  "claude-transport": {
    name: "Claude Code 两种启动方式",
    desc: "v0.10.0 需求11 / 需求12：Claude Code 经桥接程序启动、和桥接程序不在时改走的命令行方式，下发消息与按停止（要 Claude Code 已装、它自己配置里的模型可用；测试建的会话留在当前项目里）。实例按平时的办法启动时跑桥接方式的两条：CT-1 新对话发一句带双引号、百分号、竖线这些符号的话，回答原样带回；CT-2 第二轮按停止，回合停下、停完还能接着聊。实例用 node scripts/e2e/start.mjs --dead-bridge-shim 启动时跑命令行方式的四条：CT-3 新对话发同一句话，回答原样带回；CT-4 续聊的第二轮，回答原样带回；CT-5 第二轮按停止，回合 40 秒内收场、这一轮起的进程结束、停完还能接着聊；CT-6 第一轮按停止（被停下来的那一轮气泡末尾有一行「Process exited without a completion event」，拿它当凭据）。CT-7 是 Jishu Agent 的回归（第二轮按停止、停完接着聊）。对不上当前启动方式的那几条如实跳过、写明怎么换方式。会临时改输入区的当前智能体（CT-7 另把聊天模型换成 flash），每条用例的收尾钩子调回",
    cases: claudeTransportCases,
  },
  "v0101-ui": {
    name: "需求1·界面规范与质感",
    desc: "v0.10.1 需求1 A 部分的界面层（不需要模型与网络；开发实例或直启的正式构建上都能跑）：UL-1 外观页的「氛围光」一组、UL-2 拨开后会话页出现氛围层（两个光斑、没有滤镜）、UL-3 内容区滚动时光斑停下来、停下之后接着漂、UL-4 拨回关后氛围层消失、UL-5 重命名弹窗的面自己带不透明的底、UL-6 弹窗里的「取消」是描边按钮、UL-7 输入区聚焦时叠一圈光晕、UL-8 命令面板的面自己带不透明的底、UL-9 全局兜底页是三段式且重新加载能恢复、UL-10 插件中心「核心引擎」在英文界面下没有中文、UL-11 侧栏行系统（量行高 / 缩进 / 圆角 / 重按钮 / 安静滚动条 / 底部渐隐）、UL-12 侧栏折叠（逐帧录「先淡出再滑动」，收起后是带五个钮的图标栏，点「搜索」展开后焦点在搜索框；指挥台那边的图标栏也核）、UL-13 输入区（和消息列同宽，窄的时候工具条不折行）、UL-14 消息区与工具卡（气泡淡底、工具卡不铺投影带状态点、间距分级）、UL-15 git 分支浮层（打开时不露半行；当前项目不是 git 仓库时经「+」切到环境变量 JISHU_UI_GIT_PROJECT 指定的项目）、UL-16 标签栏（标签不窄于可读宽度，放不下时横向滚；经「+」逐个加项目标签加到放不下为止，最多 12 个）、UL-17 看板上切到没产物的任务时产物中心不收起（进指挥台的看板、在左栏逐个点任务找有 / 没产物的，收尾回会话工作区）、UL-18 会话页上人点开的产物中心切会话不收起（设了 JISHU_UI_ARTIFACT_PROJECT 时先经「+」切到那个项目；当前项目没有带产物的会话时如实跳过）、UL-19 指挥台（任务条徽标完整；看板和新建任务表单按令牌：进看板选标题最长的任务量卡片 / 单选卡 / 行，经左栏「新建任务」进一次表单并展开一个选择器）、UL-20 记忆（搜索框的占位放得下且有悬浮全称；列表框 / 页签 / 编辑卡 / 钉住页按令牌：管理 → 记忆与进化量搜索框、筛选、列表框、页签，800 宽再量一遍，个性化指令量编辑卡，切英文读一次悬浮提示；当前项目有标题唯一的会话时进会话打开钉住页量标题行、面、列表框）。UL-2 ~ UL-4 会拨真实设置里的氛围光开关，各块收尾拨回运行前的状态并读回；要在会话里量的几块，当前项目一个标题唯一的会话都没有时如实跳过；系统开着「减少动画」时氛围光那三块跳过；UL-9 会故意让页面抛一个异常再重新加载（页面错误记录里多一条）；UL-10 会临时切到英文，收尾切回中文；UL-11 会把视口临时压矮再恢复；UL-12 会把侧栏收起再展开（两个工作区各一遍），收尾是展开态；UL-13 收尾整页重载（把右侧栏收掉）；UL-15 / UL-16 / UL-18 收尾切回原来的项目、关掉这一趟经「+」新加的标签；UL-17 / UL-18 的右侧栏要是还开着，收尾整页重载收掉；UL-19 会进指挥台点左栏的任务、进一次新建任务表单（点「取消」退出），收尾回会话工作区；UL-20 会临时切到英文，收尾切回中文，把视口临时压到 800 宽再恢复、进一个会话打开钉住页（量完点「返回会话」），不建任何东西",
    cases: v0101UiCases,
  },
  full: { name: "全量", desc: "冒烟 + 对话 + 市场；不含评审修复、斜杠命令与压缩、搜索、未读标记、工具执行审批、记忆与指令体系、任务指挥台这几个专项包（各自有模型用量或环境代价，单独跑）", cases: [...smoke, ...conversationCases, ...orderedMarket] },
};
