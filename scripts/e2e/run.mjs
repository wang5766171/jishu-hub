#!/usr/bin/env node
/**
 * run.mjs —— jishu-hub 自动化测试运行入口
 *
 * 用法（仓库根目录）：
 *   node scripts/e2e/run.mjs --suite smoke                  基础冒烟（不需要模型与网络）
 *   node scripts/e2e/run.mjs --suite conversation           对话（需要可用模型；会新建测试会话）
 *   node scripts/e2e/run.mjs --suite market                 市场安装（需要联网；装一个扩展并卸载）
 *   node scripts/e2e/run.mjs --suite fixround               十条修复的界面验证（需要模型；F7 另需联网，真装冲突扩展选「停用并安装」）
 *   node scripts/e2e/run.mjs --suite compact                斜杠命令与上下文压缩（需要模型；会往测试会话发很长的消息）
 *   node scripts/e2e/run.mjs --suite search                 搜索体验与工具标签（SE-1~SE-3、SE-7、SE-8、SE-11、SE-13、SE-15 不需要模型；其余需要可用模型）
 *   node scripts/e2e/run.mjs --suite unread                 未读标记（需要模型；发一条慢消息并在回合结束前切走）
 *   node scripts/e2e/run.mjs --suite approval               工具执行审批：同意 / 不同意 / 默认不表态（需要模型；会切访问权限档位，用例内还原）
 *   node scripts/e2e/run.mjs --suite memory                 记忆与指令体系：真实命令 jishu-cli memo / memory（隔离的临时 JISHU_HUB_HOME）+ 管理页 / 会话头的界面
 *                                                          （要已构建的 jishu-cli；MG-9 / MG-15 / MG-18 要用真实命令登记一次性项目，占少量模型用量）
 *   node scripts/e2e/run.mjs --suite memory-live            记忆与指令体系·对话：注入块写进了哪条用户消息（需要模型；测试会话与测试记忆用完经界面删除）
 *   node scripts/e2e/run.mjs --suite command                任务指挥台：入口 / 新建表单 / 英文态 / 档位 / 设置 / 侧边面板 / 档案库位置（CC-8 回归要模型）
 *   node scripts/e2e/run.mjs --suite command-live           任务指挥台·真实路径：每块建一个真实任务让模型执行（需要模型与已构建的 jishu-cli；占模型用量，每块 10~25 分钟）
 *   node scripts/e2e/run.mjs --suite full                   全量
 *   node scripts/e2e/run.mjs --suite structure              结构快照：纯重构（只搬位置、不改行为）的前后对照——重构前、重构后各跑一轮到不同目录，
 *                                                          再用 node scripts/e2e/compare-structure.mjs <前> <后> 逐字节比对
 *   node scripts/e2e/run.mjs --plan <测试计划.md> --estimate 按测试计划估时（--write 写回计划；不带 --plan 时 --suite <名> [--only I1,I3] --estimate 估单个场景包）
 *   node scripts/e2e/run.mjs --plan <测试计划.md> --run      按计划跑（--dry-run 先列分组；报告骨架用 scripts/e2e/report.mjs 生成）
 *   可选：--project <项目名>   在指定项目里跑（默认：应用当前所在项目）
 *         --out <目录>        结果输出目录（默认 scripts/e2e/results/<时间戳>/，已 gitignore；已存在会告警）
 *         --only I1,I3        只跑指定编号（还原类用例始终执行）
 *         --cleanup           测完清理：各块收尾取消并删除自己建的任务 / 会话 / 一次性项目（清道夫式的还原用例仍要点名才跑）。
 *                            **默认不清理**。这条规矩原先靠「记得带 --keep」，之后又漏过三次
 *                            （一次删了 62 个测试任务；另有两遍漏带），
 *                            所以默认值翻过来；`--keep` 仍然认，写了等于没写。
 *         --list              列出场景包里的用例
 *         --checklist         输出四字段用例清单（markdown）
 *         --no-lang-switch    界面不是中文时不自动切换（默认：临时切中文，结束后还原并读回）
 *
 * 退出码：0 = 全部通过（跳过不算失败）；1 = 有失败（含还原没做成、界面语言没还原）；2 = 无法运行（未附着 /
 * 前置不满足）；130 = 用户中断。
 * 产物：<out>/result.json、<out>/test-log.md、<out>/screenshots/*.png
 *
 * 用例超时与用户中断：
 * - 超时后原用例被「终止」：它拿到的是一条专用的驱动视图（lib-pw 的 forCase）——超时那一刻起，它再调任何
 *   驱动方法都立即抛错，正在进行的轮询等待下一轮就退出，不会带着界面操作活到下一条用例、并发地改界面；
 * - 块上登记的 restore（如审批用例的「切回原档」）无论成败、超时、中断都会执行；
 * - Ctrl+C：不再开始新用例，当前用例立刻收场，还原类（cleanup: true）执行完再退出；再按一次立即退出。
 *
 * 约定：积木（blocks/）里不写死任何机器信息——项目名、会话标题、已装扩展都运行时探测。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SUITES } from "./suites.mjs";
import { Skip, ensureDemoPng } from "./kit.mjs";
import { open, expect, readSessionUsers } from "./lib-pw.mjs";
import { acquireInstanceLock, lockHeldMessage } from "./lock.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..", "..");

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      if (eq > 0) out[a.slice(2, eq)] = a.slice(eq + 1);
      else {
        const k = a.slice(2);
        const nxt = argv[i + 1];
        if (nxt !== undefined && !nxt.startsWith("--")) {
          out[k] = nxt;
          i++;
        } else out[k] = true;
      }
    } else out._.push(a);
  }
  return out;
}

const USAGE = `用法：node scripts/e2e/run.mjs --suite <${Object.keys(SUITES).join("|")}> [--project 名] [--out 目录] [--only I1,I3]
       node scripts/e2e/run.mjs --suite <名> --list        列出用例
       node scripts/e2e/run.mjs --suite <名> --checklist   输出四字段用例清单（markdown）
场景包：${Object.entries(SUITES)
  .map(([k, v]) => `\n  ${k.padEnd(13)} ${v.name}——${v.desc}`)
  .join("")}`;

const NEEDS_TEXT = { none: "无", model: "可用模型", network: "联网", build: "正式构建" };
/**
 * 各场景包写进 test-log.md「副作用」一节的提示（模型用量、留在项目里的东西、动过的设置）。
 * 判断一律用场景包的键名——曾经拿中文译名去比，条件恒假，提示一次都没写进去过。
 */
const SUITE_NOTES = {
  "install-progress": [
    "真实安装扩展，装完即卸；冲突卡一律取消；冲突取消留在共享池的包文件由用例内 npm 卸载清掉",
  ],
  fixround: [
    "F7 会真装一个冲突扩展并选「停用并安装」（临时停用与它撞名的已装扩展）；用例内卸载即自动恢复，登记簿若仍有冲突停用记录说明还原未完",
  ],
  compact: [
    "本场景包向每个测试会话发送两条各约 9 万字符的「接口清单」消息（让会话大到可压缩），**占用模型用量**；这些会话留在当前项目里，标题较长",
    "EC-10、EC-11 另各发一条要写长篇故事的慢消息（回合要跑到结束，排队的压缩才执行）",
  ],
  search: [
    "需要模型的用例新建两个测试会话：一个连发四条短消息，一个（SE-14 工具标签）发一条带工具标签的消息（各占用少量模型用量），留在当前项目里",
    "SE-14 会重载应用页面回到它自己那个会话（有会话的回合在跑时不重载）；SE-15 会打开侧栏搜「@[」命中的最多 5 个已有会话（清掉它们的未读标记）",
  ],
  unread: [
    "每次运行新建一个对话，并往项目里列表最前面的那个已有会话里发一条慢消息（占用少量模型用量）——都留在当前项目里",
    "UN-1 第一步会把会话列表里已有的绿点 / 红点逐个点开清掉（产品的「查看即已读」行为）",
  ],
  approval: [
    "**会切换「访问权限」档位**：切到「变更前审批」（没有这一档时退到「智能审批」）做验证；用例内 try/finally 切回原档、还原用例 APX-1 兜底，切回后读回档位与触发钮文案核对",
    "切档是产品行为：会重启该智能体全部会话的引擎进程（有回合在跑时用例跳过，不去打断用户的回合）",
    "运行前从未设置过档位时，切回后后端会留下显式的「完全访问」——行为相同（都不弹审批），产品没有清除选择的入口；日志的「访问权限档位」一行会如实写出",
    "每次运行新建三个对话，各让模型执行一条 echo 命令（占用少量模型用量），留在当前项目里",
  ],
  memory: [
    "MC-1~MC-10 在隔离的临时 JISHU_HUB_HOME 里跑真实命令 jishu-cli memo / memory，不碰真实的记忆；jishu-cli 没构建时跳过（可用环境变量 JISHU_CLI_BIN 指定）",
    "**会在真实的全局记忆目录（<hub_home>/memory/）里经界面新增、编辑、删除测试记忆**（文件名都以 e2e- 开头），对账磁盘后经界面删除；MGX-1 拿运行前的快照对账，对不上会在日志里大声报出来，不删不认识的文件",
    "MG-6 会保存个性化指令并回滚：指令历史（instructions.history.json）会留下测试版本——产品没有清空历史的入口，自动化不直接改它",
    "MG-8 导入 / 导出走系统原生的「另存为 / 打开」对话框，由 user32 消息代填路径并确认（驱动不了就取消并跳过）；导出的 zip 放在系统临时目录、用完删除；不清空用户的记忆来测「覆盖」",
    "MG-9 / MG-15 / MG-18 / MM-8 需要一个一次性的项目：临时目录建在 <home>/.jishu-hub-e2e-projects（可用环境变量 JISHU_E2E_PROJECTS_DIR 换位置；产品不认系统临时目录下的项目），用真实命令 jishu-cli chat send 登记进项目列表（占少量模型用量），收尾时把项目里的测试会话（登记用的那条 + 步骤会话）逐条经界面删掉，项目自己从清单里消失，再删临时目录（删不掉时才退到「移除项目」，那会给产品的 hidden_projects.json 留一条记录）。注意：产品的引擎进程在会话删掉之后并不退出，还占着这个目录时临时目录删不掉（日志里如实写出）",
    "MG-11~MG-14 在当前项目已有的会话里钉入 / 移除（只动内容带 e2e 编号的钉住条目）；MG-13 的「转为项目记忆」会在**当前项目**的 .jishu-hub/memory/ 留下 overview.md（那条记忆删掉后文件本身还在）",
    "MG-1 切英文走查后切回中文（restore 钩子兜底）",
  ],
  "memory-live": [
    "**占模型用量**：每块新建测试会话并发 1~2 条消息（MM-7 两条）；测试会话、测试记忆用完经界面删除（删不掉的会在日志里报出来）",
    "会在真实的全局记忆目录里经界面新增测试记忆（文件名以 e2e- 开头）并经界面删除；MM-4 让模型自己建一条记忆，也经界面删掉",
    "MM-7 会保存 / 回滚个性化指令并拨动总开关：指令历史（instructions.history.json）会留下测试版本——产品没有清空历史的入口，自动化不直接改它",
    "MM-6 需要水位过线 / 压缩后的长会话，本场景包造不出来，如实跳过（不算通过）",
    "MGX-1 拿运行前的快照对账记忆目录 / 机制设置 / 钉住清单 / 指令正文，对不上会在日志里大声报出来",
  ],
  command: [
    "CC-4 / CC-6 / CR-9 / CR-10 / CR-11 没有现成任务时会经界面建一个只读的占位任务——方案确认门默认开着，任务停在「待确认方案」；用例结束经界面取消并「删除任务」（档案库里不留测试任务）",
    "CC-4 / CC-6 没有现成任务时会经界面建一个任务：分派要模型，没有模型它停在「需要你处理」——用例结束经界面取消（任务行留着，状态「已取消」）",
    "默认（不带 --cleanup）：上面说的收尾删除与移除一次性项目都不做——测试建的任务（取消后留着）、回归会话、一次性项目全部留在机器上，由用户自己决定删不删；只调回设置与访问权限档位",
    "CC-7 会改指挥台设置（阈值 1 分钟、并行 2）并调回原值；CC-3 切英文走查后切回中文",
    "CC-1 会选中任务列表里的任务（打开任务详情，不改任何东西）",
  ],
  "command-live": [
    "CR-1~CR-8、CR-12、CR-13、CR-15、CR-16、CR-21 需要模型；任务建完停在「待确认方案」，用例点「开始执行」（CR-3 另建一个勾了「方案出来后直接开始执行」的任务，它自己开始），CR-5~CR-7 会切访问权限档位，CR-8 会把阈值调到 1 分钟（都在用例内调回）；CR-5 会让执行者往一次性项目的上一级目录写一个测试文件（用完删除）；CR-16 会在 <home>/.jishu-hub-e2e-projects/work 与 /demo 下各建一个同名的一次性项目；CR-21 在「分派中」取消一个任务、再取消并删除一个，然后等 100 秒读回它们没有复活；每块结束经界面取消未结束的任务、删除已结束的任务",
    "**占模型用量，耗时**：每块经界面建一个真实任务，分派者拆步、执行者真的动手（每块 10~25 分钟）；CM-6~CM-8、CM-10、CM-11、CM-12 的执行者会前台跑一条约 3 分钟的命令或写一篇长文章",
    "目标是一次性的临时项目（<home>/.jishu-hub-e2e-projects，真实命令 jishu-cli chat send 登记）：用例结束经界面取消任务（已完成的留着，状态「已完成」）、经界面「移除项目」、删掉临时目录；任务行留在指挥台的档案库（<hub_home>/command-center.db）里，hidden_projects.json 多出这些项目的记录",
    "CM-3~CM-5 **会切换「访问权限」档位**到会弹审批的那一档，用例内调回并读回（同 approval 场景包）；期间界面上一旦出现审批卡，自动化一律点「拒绝」并让用例失败",
    "CM-6 会把「疑似卡住」阈值调到 1 分钟并调回；CM-10 在两层记忆与指令都空时经界面放一条测试记忆（用完删除）",
    "任务的步骤会话就是该项目里的普通会话，留在智能体的会话目录里",
  ],
  "v0100-exp": [
    "界面层（不需要模型）：R7-CG1 / R7-CG4 会给仓库构建的那个实例自己的窗口发关闭消息（只按可执行文件路径认 target\\debug 或 target\\release，绝不碰安装版），弹窗里只点取消；R7-CG2 / R7-CG4 会改关闭行为设置，用例内经界面调回「每次问我」；R5-CG11 / R6-CG7 / R7-CG4 切英文走查后切回中文",
    "R5-CG7 / R6-CM1 / R7-CG3 不在这个包里（要模型，见 v0100-exp-live）；内置扩展真的启停那几条（R6-CG4）暂缓，如实跳过",
  ],
  "v0100-exp-live": [
    "**占模型用量**：R5-CG7 在一次性目录里建 git 仓库、用真实命令 jishu-cli 把项目登记进列表（占一点模型用量）；R6-CM1 新建两个会话各发一条很短的消息；R7-CG3 新建一个会话发一条数数的慢消息（约 120 行）。会话都留在当前项目里",
    "R5-CG7 一次性项目默认留着（要删得写 --cleanup）；R7-CG3 请求退出后点「继续等待」，程序不退",
  ],
  "v0100-pack": [
    "要真实构建的五条：装包后直启 target\\release 的那个再跑（隔离的 WebView2 用户目录）；按顺序跑、后一条接着前一条的状态，开发实例上 R7-CP2 跳过",
    "**会改关闭行为设置**（托盘 → 直接退出 → 每次问我）：R7-CP4 结束经界面调回「每次问我」，还原钩子兜底；R7-CP6 不勾「记住」点「直接退出」——设置不该变，用例里核对落盘值与退出前相同",
    "**占模型用量**：R7-CP4 新建一个会话发一条数数的慢消息（600 行），留在当前项目里；R7-CP6 跑完应用就退出了",
  ],
  feedback7: [
    "界面层（不需要模型）：SF-1（进指挥台默认会话页签、「新建任务」先进新会话页〔发起页〕）、SF-2（会话里的方案卡片：步骤多列；窗口拉宽到 2400×900 后有宽度上限）。相关的老用例 FB-1 / FB-10 / FB-13 / FB-15 / FB-25 在 command-feedback 场景包里",
    "SF-2 会把视口临时拉到 2400×900（restore 钩子调回）；SF-1 整页刷新应用页面",
  ],
  "feedback7-live": [
    "**占模型用量**（一律 flash）：SF-3、SF-4、SF-4b、SF-4c 各经一句话发起建一个任务（主智能体先定验收标准——问了的话等用户答，再出方案，每个约 2~4 分钟；SF-4 的话很含糊，主智能体常花好几分钟翻文件，等它第一句回答最多 8 分钟）；SF-6 经表单建一个任务（出方案中途切到会话页签）；SF-5 经表单建一个任务（分派者把没登记的目录登记成项目）",
    "**会临时改设置**：SF-3 / SF-4 / SF-4b / SF-4c / SF-5 / SF-6 把插件中心「任务指挥台」卡的「自动执行」默认改成不勾（方案出来停在待确认，省模型），restore 钩子调回并读回核对",
    "**「上次选的」会被写回**：发起页上测试换过的分派模型 / 智能体，建完任务会被产品记成「上次选的」（本机存储里 `jishu-hub.command-center.last-selection.v1`）；restore 钩子把这一个键写回运行前的值并读回核对",
    "测试建的任务、会话、一次性项目（e2e-sf3-* / e2e-sf4*-*）都留着（默认；要删得写 --cleanup）；任务没结束的经界面取消。SF-5 被测的行为就是「把一个没登记的目录登记成项目」：**真实的项目清单里会多一个临时目录**（系统临时目录下的 jishu-sf5-*）；写了 --cleanup 时收尾删目录，登记着的项目条目不会自动移除",
    "发起页的分派模型候选里没有 flash 时 SF-3 / SF-4 / SF-4b / SF-4c 如实跳过；SF-4 话很含糊、主智能体不问时如实跳过（不算通过）",
  ],
  "feedback8": [
    "界面层（不需要模型）：EF-1（发起页就是常规新会话页那一屏，1440 / 2400 都量；斜杠命令面板里没有扩展命令，手输一条扩展命令被拦住）、EF-2（新会话页 ⇄ 新建表单）、EF-3（输入框底行：「项目」这一组贴着自己的内容、组里的切换钮到「智能体」只隔这一行的间距，常规页与发起页）",
    "EF-1 / EF-3 会把视口临时拉到 2400×900（EF-3 另收窄到 720），restore 钩子调回；EF-1 / EF-3 会回会话工作区新开一个空对话（不发消息；会清掉常规新会话页里没发出去的草稿）",
    "开过新建表单的用例（EF-2，以及 feedback7 的 SF-1、command-feedback 的 FB-1、command 的 CF-7）半路失败留下表单草稿时，restore 钩子经界面点「取消」清掉",
  ],
  "feedback8-live": [
    "**占模型用量**（flash）：EF-4 在发起页上选分派模型 / 审批方式 / 项目范围（有别的已安装智能体时还有分派者）、「+」挂技能发起一个任务，读完成员取消——主智能体这一轮约 1 分钟",
    "**会临时改设置**：EF-4 把插件中心「任务指挥台」卡的「自动执行」默认改成不勾，restore 钩子调回并读回核对",
    "**「上次选的」会被写回**：EF-4 在发起页换的分派模型 / 智能体建完任务会被产品记成「上次选的」；restore 钩子把本机存储里那一个键写回运行前的值并读回核对",
    "测试建的任务和一次性项目（e2e-ef4-*，真实命令登记进项目清单，要已构建的 jishu-cli）留着（默认；要删得写 --cleanup）；没有 jishu-cli、发起页模型候选里没有 flash、或没有可用的模型时如实跳过",
  ],
  "model-defaults-live": [
    "**需求8 的真机验收（先写未跑）**。MD-1 / MD-3 占模型用量（各发一句很短的消息，flash 一类即可）；MD-2 不发送、不花模型",
    "**会临时改设置**：三条都会临时改全局默认；MD-1 / MD-3 另外各建一个自定义渠道副本（地址与密钥读自当前激活渠道），restore 钩子删副本、默认写回运行前的值并读回核对",
    "没有默认模型、激活渠道没配密钥、会话列表里没有带标题的会话（MD-2）、或没有可用的模型时，相应用例如实跳过",
  ],
  "claude-transport": [
    "**占模型用量**：每块新建测试会话并发 1~3 条消息（CT-2 / CT-5 / CT-6 / CT-7 各有一条要写 8000 字的慢消息，按停止的那几轮停在几百字）；Claude Code 用的是它自己配置里的模型，CT-7 用 flash。测试会话留在当前项目里",
    "**会临时改输入区的当前智能体**（切到 Claude Code / Jishu Agent），每条用例的收尾钩子调回运行前的那一个并读回核对；CT-7 在当前模型不是 flash 时把聊天模型换成 flash，收尾调回",
    "按停止的判据里有一条依赖既有表现：命令行方式的回合被停下来时，气泡末尾有一行「Process exited without a completion event」。哪天这行字没有了，CT-5 / CT-6 会报「看不出是被停下来的还是自己写完的」——那时把这条判据换掉",
    "要在命令行方式下跑，实例得用 node scripts/e2e/start.mjs --dead-bridge-shim 启动（PATH 最前面放一个「快捷方式在、要运行的脚本不在」的桥接程序快捷方式；只影响这个实例，--stop 时清掉）。用例只认产品的回答：当前是哪种方式，对不上的如实跳过",
  ],
  "artifact-scroll": [
    "产物中心：CM-1 要模型（flash）——真实会话里一个一个写 40 个 demo 文件和 3 个长文档（约 2~4 分钟；期间可能碰到模型接口限流，引擎会自己重试）；CG-1 ~ CG-4 / CG-6 / CG-7 不需要模型，在 CM-1 留下的会话上量",
    "CG-6 会把视口临时调成 1440×600（restore 钩子调回）；CG-5 没有产物不少于 40 个的任务，如实跳过；一次性项目 e2e-art-* 和会话默认留着（要删得写 --cleanup）",
  ],
};
const stampOf = (d) =>
  `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}-${String(d.getHours()).padStart(2, "0")}${String(
    d.getMinutes(),
  ).padStart(2, "0")}${String(d.getSeconds()).padStart(2, "0")}`;

function selectedCases(suite, only, keep = true) {
  let cases = suite.cases;
  if (only) {
    const ids = String(only)
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const picked = cases.filter((c) => ids.includes(c.id));
    const missing = ids.filter((id) => !picked.some((c) => c.id === id));
    if (missing.length) console.error(`未找到用例：${missing.join(", ")}`);
    cases = picked;
  }
  // 不清理（默认）：还原类用例一个都不跑（测试建的任务、会话、项目留给用户看）
  if (keep) return cases.filter((c) => !c.cleanup);
  // 还原类用例始终保留（否则 --only P1 装上的扩展没人卸）。「清道夫」式的还原（explicitOnly）除外：
  // 它收走的不只是本轮建的东西，还有档案库里以前留下的测试数据——只能点名跑。
  //（`--suite command --only CC-3` 漏带 --keep 时，CRX-1 曾把档案库里 62 个测试任务删了。）
  for (const c of suite.cases) if (c.cleanup && !c.explicitOnly && !cases.includes(c)) cases.push(c);
  return cases;
}

function printList(name, suite, cases) {
  console.log(`场景包 ${name}（${suite.desc}）`);
  for (const c of cases) console.log(`  ${c.id.padEnd(5)} ${c.name}   [依赖：${NEEDS_TEXT[c.needs] || c.needs}]${c.cleanup ? "  [还原]" : ""}`);
}

function printChecklist(name, suite, cases) {
  console.log(`# ${name} 场景包用例清单（${suite.desc}）\n`);
  console.log(`> 由 \`node scripts/e2e/run.mjs --suite ${name} --checklist\` 生成；执行后结果见同目录 test-log.md。\n`);
  console.log("| 编号 | 用例名称 | 涉及功能 | 操作步骤 | 通过条件 | 依赖 | 结果 |");
  console.log("|---|---|---|---|---|---|---|");
  for (const c of cases) {
    const cell = (s) => String(s).replace(/\|/g, "／");
    console.log(`| ${c.id} | ${cell(c.name)} | ${cell(c.feature)} | ${cell(c.steps)} | ${cell(c.expect)} | ${NEEDS_TEXT[c.needs] || c.needs} | ☐ |`);
  }
}

function renderLog(meta, results, { state, approvalLog }) {
  const cell = (s) => String(s ?? "").replace(/\|/g, "／").replace(/\n+/g, " ");
  const passed = results.filter((r) => r.ok && !r.skipped).length;
  const skipped = results.filter((r) => r.ok && r.skipped).length;
  const failed = results.filter((r) => !r.ok).length;
  const lines = [];
  lines.push(`# e2e 测试日志（${meta.suiteName} 场景包）\n`);
  lines.push(`- 运行时间：${meta.time}`);
  lines.push(`- 场景包：${meta.suiteName}——${meta.suiteDesc}`);
  lines.push(`- 项目：${meta.project || "(未知)"}`);
  lines.push(`- 应用页面：${meta.pageUrl}｜平台：${meta.platform}｜Node ${meta.node}｜Playwright ${meta.playwright}`);
  if (meta.outExisted) lines.push(`- ⚠ 输出目录在运行前就已存在（${meta.out}）：同名文件被本轮覆盖，目录里可能留着以前的结果文件`);
  lines.push(`- 结果：**通过 ${passed} · 跳过 ${skipped} · 失败 ${failed}**${meta.interrupted ? "（用户中断，后面没有跑完）" : ""}\n`);
  lines.push("| 编号 | 用例 | 依赖 | 结果 | 耗时 | 关键事实 / 原因 |");
  lines.push("|---|---|---|---|---|---|");
  for (const r of results) {
    const partial = r.ok && !r.skipped && r.warnings?.length;
    const verdict = !r.ok ? "❌ 失败" : r.skipped ? "⏭ 跳过" : partial ? "✅ 通过（有未核对的断言）" : "✅ 通过";
    const notes = [
      ...(r.warnings || []).map((w) => `⚠ 未核对：${w}`),
      r.restored?.运行前 ? `已切回原档「${r.restored.还原后.档位}」` : "",
      r.restored?.还原 ? `还原：${r.restored.还原}` : "",
    ].filter(Boolean);
    const body = !r.ok
      ? [r.error, r.restoreError ? `还原失败：${r.restoreError}` : ""].filter(Boolean).join("｜")
      : r.skipped
        ? r.skipped
        : JSON.stringify(r.facts ?? null);
    lines.push(`| ${r.id} | ${cell(r.name)} | ${NEEDS_TEXT[r.needs] || r.needs} | ${verdict} | ${r.ms}ms | ${cell([...notes, body].join("｜")).slice(0, 700)} |`);
  }
  const se = meta.sideEffects;
  lines.push(`\n## 副作用\n`);
  lines.push(`- 新建测试会话：${se.sessionsCreated} 个（留在当前项目，未删除）`);
  const clip = se.clipboard.length ? se.clipboard.map((c) => (c.clipboardRestored ? "已还原（读回一致）" : "未还原")).join("，") : "未占用";
  lines.push(`- 系统剪贴板：${clip}`);
  if (se.clipboardUntouched.length) lines.push(`- 系统剪贴板没有被占用（里面是图片 / 文件 / 别的内容，或读不出来）：${se.clipboardUntouched.join("；")}`);
  if (se.clipboardFallback) lines.push(`- ⚠ 有 ${se.clipboardFallback} 个附件用例没走成「系统剪贴板 + Ctrl+V」，回落到了合成粘贴事件（事件不是可信事件，但走应用同一条粘贴处理链）${se.clipboardFallbackReasons.length ? `；原因：${se.clipboardFallbackReasons.join("；")}` : ""}`);
  lines.push(`- 测试安装的扩展：${se.installedTotal ? `${se.installedTotal} 个，${se.installedLeft ? "有残留（按「当前已装源 − 运行前基线」实测，见还原用例）" : "已全部卸载（按「当前已装源 − 运行前基线」实测）"}` : "无"}`);
  if (se.curatedInstalledLeft) lines.push(`- ⚠ 本轮装卸的精选件与运行前不一致（实测差 ${se.curatedInstalledLeft} 件，见还原用例 FX2）`);
  for (const note of SUITE_NOTES[meta.suiteName] || []) lines.push(`- ${note}`);
  // 审批：自动化对审批卡的每一次表态都要留痕（默认不替用户放行）
  const acts = approvalLog || [];
  if (acts.length) {
    const count = (re) => acts.filter((a) => re.test(a.button)).length;
    lines.push(
      `- 审批操作：自动化对审批卡表态 ${acts.length} 次——「仅本次允许」${count(/^仅本次允许$/)} 次、「拒绝」${count(/^拒绝$/)} 次、按 Esc 拒绝 ${count(/Esc/)} 次（「始终允许」0 次）`,
    );
    for (const a of acts) {
      lines.push(`  - ${a.by}：${a.button}｜工具 ${a.tool ?? "?"}｜${String(a.summary ?? "").slice(0, 80)}${a.settled === false ? "｜卡没有收起" : ""}`);
    }
  } else lines.push("- 审批操作：无（本轮没有遇到审批卡）");
  if (se.approvalsClearedAfterCase) lines.push(`- ⚠ 有 ${se.approvalsClearedAfterCase} 张审批卡是用例结束后还留在屏幕上、被运行器按 Esc 拒绝的（见运行日志里带「[审批卡]」的行）`);
  // 访问权限档位：切过就必须切回并读回（approval 场景包、冒烟的 C4c）
  const reports = state.accessRestoreReports || [];
  if (reports.length) {
    lines.push(`- 访问权限档位：切过 ${reports.length} 次，都已切回运行前的那一档并读回核对（${reports.map((r) => `${r.还原后.档位}`).join("、")}）`);
    const diffs = reports.filter((r) => !r.存储差异.startsWith('无'));
    if (diffs.length) lines.push(`  - ⚠ 其中 ${diffs.length} 次切回后后端留下显式档位（运行前从未设置过）：${diffs.map((r) => r.存储差异).join("；")}`);
  }
  if (state.accessRestore) lines.push(`- ⚠ 访问权限档位没有还原：运行前是「${state.accessRestore.fromLabel}」，现在不是——请手动切回`);
  lines.push(`- 界面语言：${se.langRestored ? "临时切换后已还原（读回一致）" : meta.langSwitched ? "⚠ 临时切换后**没有还原**（读回与运行前不一致）" : "未改动"}`);
  lines.push(`- 其它：切会话/切项目会清对应会话或项目的未读标记（产品行为：查看即已读）`);
  return lines.join("\n") + "\n";
}

/** 用户中断（Ctrl+C）：让当前用例立刻收场。 */
class Interrupt extends Error {}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || args.h) {
    console.log(USAGE);
    return 0;
  }
  // 测试计划（--plan …）和不带计划的估时（--suite <名> --estimate）：转给 plan.mjs 处理。
  // 裸 --run 也转过去：--run 只在计划模式里有意义，不拦的话会落到默认的 smoke 场景包真跑一场。
  // --suite <名> --list / --checklist 仍由本文件自己处理（所以先排除这两个开关再委托）。
  if (args.plan || args.run || (args.estimate && !args.list && !args.checklist)) {
    const { runPlanCli } = await import("./plan.mjs");
    return runPlanCli(process.argv.slice(2));
  }
  const suiteName = String(args.suite || "smoke");
  const suite = SUITES[suiteName];
  if (!suite) {
    console.error(`未知场景包「${suiteName}」。\n${USAGE}`);
    return 2;
  }
  // 默认不清理测试数据；只有显式写 --cleanup 才清理。
  // `--keep` 是老写法，仍然认。
  const keep = !(args.cleanup === true || args.cleanup === "1" || args.cleanup === "true");
  const cases = selectedCases(suite, args.only, keep);
  if (!cases.length) return 2;
  if (!keep) {
    console.log("本轮带 --cleanup：各块收尾会取消并删除自己建的任务 / 会话 / 一次性项目（清道夫式的还原用例仍要点名才跑）。");
  } else if (args.keep) {
    console.log("本轮 --keep：现在默认就是保留测试数据，这个开关不用再写。");
  }
  if (args.list) {
    printList(suiteName, suite, cases);
    return 0;
  }
  if (args.checklist) {
    printChecklist(suiteName, suite, cases);
    return 0;
  }

  // 实例锁：同一个实例同一时间只跑一个运行器——两个运行器同时附着会在同一个窗口里互相打断。
  // 拿不到就报出是谁、几点开始的，立刻退出（不排队、不等待）；持锁的进程死了锁作废，下一个直接接手。
  const instanceLock = await acquireInstanceLock({ label: `场景包 ${suiteName}` });
  if (!instanceLock.ok) {
    console.error(lockHeldMessage(instanceLock.holder, instanceLock.path));
    return 2;
  }

  const startedAt = Date.now();
  const out = path.resolve(String(args.out || path.join(ROOT, "scripts", "e2e", "results", stampOf(new Date()))));
  const outExisted = fs.existsSync(out);
  fs.mkdirSync(path.join(out, "screenshots"), { recursive: true });
  const logLines = [];
  const log = (m = "") => {
    logLines.push(String(m));
    console.log(m);
  };
  log(`场景包：${suiteName}（${suite.desc}）｜输出：${out}`);
  log(`实例锁：${instanceLock.path}${instanceLock.inherited ? "（继承自按计划跑的父进程，不另行释放）" : ""}`);
  if (outExisted) {
    const old = fs.readdirSync(out).filter((n) => n !== "screenshots").length;
    log(`⚠ 输出目录在运行前就已存在：同名文件（result.json、test-log.md、同名截图）会被本轮覆盖${old ? `，目录里还留着 ${old} 项以前的结果` : ""}——要把这一轮单独留痕，请换一个目录`);
  }

  let app;
  try {
    app = await open({ log });
  } catch (e) {
    console.error(`无法附着应用（${e.message}）。\n先启动带调试口的应用：node scripts/e2e/start.mjs`);
    return 2;
  }
  const page = app.page;

  const state = {
    installed: [],
    installedLog: [],
    curatedTarget: {}, // F6 动过的精选件：id → 目标安装态（还原用例 FX2 按此调回）
    curatedBaseline: null, // 运行前已装的本地精选件（实测快照）——FX2 在目标态表为空时也按它核对
    accessRestore: null, // approval：切过访问权限档位时记着运行前的档位（用例内还原 + APX-1 兜底）
    accessRestoreReports: [], // 每一次切回原档的读回结果（写进报告）
    modelOk: null,
    baselineSources: [],
    sessionsCreated: 0,
    clipboard: [],
    clipboardUntouched: [], // 没有占用系统剪贴板的附件用例及原因
    clipboardFallbackReasons: [],
  };
  const ctx = {
    app,
    page,
    expect,
    state,
    cfg: { suite: suiteName, out, project: null },
    keepData: keep, // 默认保留（--cleanup 才清理）：各块的收尾钩子据此跳过「取消并删除自己建的任务」那一段，只调回设置
    // 这条用例是不是被 --only 点名了（会动真实环境、不能跟着整包跑的用例用它当闸）
    named: (id) => Boolean(args.only) && String(args.only).split(",").some((item) => item.trim() === id),
    shot: async (name) => app.shot(path.join(out, "screenshots", `${name}.png`)),
    fixture: (name) => ensureDemoPng(path.join(out, "fixtures", name)), // 演示图运行时现画（仓库忽略全部 png，不入库）
    // 会话落盘真值；needles 是要在整段文字里找的词（返回值里的 found）
    truth: async (sinceMs, needles = []) => {
      const h = await app.sessionHeader();
      return h ? readSessionUsers(h.id, sinceMs, needles) : null;
    },
    skip(reason) {
      throw new Skip(reason);
    },
    since: startedAt,
  };

  const results = [];
  const meta = { suiteName, suiteDesc: suite.desc, time: new Date(startedAt).toLocaleString("zh-CN", { hour12: false }), out, outExisted };
  const sideEffects = {
    sessionsCreated: 0,
    clipboard: [],
    clipboardUntouched: [],
    installedTotal: 0,
    installedLeft: 0,
    langRestored: false,
  };
  let exitCode = 0;
  let langSwitched = false;
  let langBefore = null;

  // Ctrl+C：不再开始新用例；当前用例立刻以「用户中断」收场（还原类照常执行完）；再按一次立即退出
  let interrupted = false;
  let abortCurrent = null;
  const onSigint = () => {
    if (interrupted) {
      console.error("\n再次收到中断：立即退出（还原用例可能没有执行完，请核对本轮动过的设置）。");
      process.exit(130);
    }
    interrupted = true;
    console.error("\n收到中断：不再开始新的用例，执行还原后退出（再按一次 Ctrl+C 立即退出）。");
    if (abortCurrent) abortCurrent(new Interrupt("用户中断"));
  };
  process.on("SIGINT", onSigint);

  const runCase = async (c) => {
    log(`\n▶ ${c.id} ${c.name}`);
    const t0 = Date.now();
    const limit = Number(c.timeoutMs || 240000);
    const row = { id: c.id, name: c.name, needs: c.needs, cleanup: !!c.cleanup };
    let timer;
    // 这条用例专用的驱动视图：超时 / 中断后 expire()——它后面的每一步驱动调用都立即抛错，
    // 正在进行的轮询等待下一轮就退出（见 lib-pw 的 forCase）
    const lease = app.forCase();
    const guarded = (fn) => (...args) => {
      if (!lease.alive()) throw new Error("用例已超时，后续操作不再执行");
      return fn(...args);
    };
    const warnings = [];
    const caseCtx = { ...ctx, app: lease.app, shot: guarded(ctx.shot), fixture: guarded(ctx.fixture), truth: guarded(ctx.truth), warn: (m) => warnings.push(String(m)) };
    // 超时后原用例的异步还在跑：它的后续报错必须有人接，否则未处理的 rejection 会让进程退出
    let abort;
    const aborted = new Promise((_, reject) => (abort = reject));
    aborted.catch(() => {});
    abortCurrent = abort;
    const task = Promise.resolve().then(() => c.run(caseCtx));
    task.catch(() => {});
    let timedOut = false;
    try {
      row.facts = await Promise.race([
        task,
        new Promise((_, rej) => {
          timer = setTimeout(() => {
            timedOut = true;
            rej(new Error(`用例超时（${limit}ms）`));
          }, limit);
        }),
        aborted,
      ]);
      row.ok = true;
    } catch (e) {
      if (e instanceof Skip) {
        row.ok = true;
        row.skipped = e.message;
      } else if (e instanceof Interrupt) {
        // 用户中断：这条用例不算失败，如实标「没有跑完」；下面的还原动作照常执行
        lease.expire();
        await Promise.race([task.then(() => true, () => true), new Promise((r) => setTimeout(() => r(false), 15000))]);
        row.ok = true;
        row.skipped = "用户中断，用例没有跑完";
      } else {
        row.ok = false;
        row.error = String(e?.message || e).slice(0, 1800);
        if (timedOut) {
          // 终止它：之后它的每一步驱动调用都会被挡下；给它 15 秒把手里的事做完（通常下一轮就退出）
          lease.expire();
          const settled = await Promise.race([task.then(() => true, () => true), new Promise((r) => setTimeout(() => r(false), 15000))]);
          row.error += settled ? "｜原用例已终止" : "｜原用例 15 秒内没有停手（它后续的每一步驱动调用都会被挡下）";
        }
        // 失败现场：一张截图 + 一行界面状态——事后复现往往复现不出来，现场只有这一次
        try {
          await app.shot(path.join(out, "screenshots", `${c.id}-失败现场.png`));
          row.scene = await page.evaluate(() => {
            const ta = [...document.querySelectorAll("textarea")].find((t) => t.getBoundingClientRect().height > 0);
            const dialogs = [...document.querySelectorAll('[role="dialog"]')].filter((d) => d.getBoundingClientRect().height > 0);
            return {
              输入框可用: ta ? !ta.disabled && !ta.readOnly : null,
              输入框内容: ta ? ta.value.slice(0, 30) : null,
              停止钮: !!document.querySelector('button[title="停止"]:not([disabled])'),
              开着的弹层数: dialogs.length,
              开着的弹层: dialogs.map((d) => (d.textContent || "").replace(/\s+/g, " ").trim().slice(0, 40)),
              在管理页: !!document.querySelector("[data-manage-back]"),
            };
          }).catch(() => null);
          log(`  失败现场：${path.join("screenshots", `${c.id}-失败现场.png`)}｜${JSON.stringify(row.scene)}`);
        } catch {
          /* 现场留存失败不影响失败结论 */
        }
      }
    } finally {
      clearTimeout(timer);
      abortCurrent = null;
      lease.expire(); // 用例跑完了也一样：它留下的任何异步都不许再碰界面
    }
    if (warnings.length) row.warnings = warnings;
    row.ms = Date.now() - t0;
    // 用例自己登记的还原动作：成败、超时、中断都执行——用真正的驱动，不受上面的租约限制
    if (c.restore) {
      try {
        row.restored = await c.restore(ctx);
      } catch (e) {
        row.ok = false;
        row.restoreError = String(e?.message || e).slice(0, 1800);
      }
    }
    return row;
  };

  // 「已进入主界面」= 会话工作区或管理页任一可见（上一轮测试可能把应用停在管理页）
  const mainUi = page.locator(".chat-sidebar").or(page.locator("[data-manage-back]")).first();
  const waitMainUi = (timeout) => mainUi.waitFor({ state: "visible", timeout }).then(() => true, () => false);

  try {
    if (!(await waitMainUi(15000))) throw new Error("应用未进入主界面（首次引导未完成，或停在错误页）");
    if (!(await app.isChineseUI())) {
      if (args["no-lang-switch"]) {
        throw new Error("当前界面不是中文——积木按中文界面定位。去掉 --no-lang-switch 可让运行器临时切到中文并在结束后还原");
      }
      langBefore = await page.evaluate(() => localStorage.getItem("jishu-hub-lang"));
      await page.evaluate(() => {
        localStorage.setItem("jishu-hub-lang", "zh");
        location.reload();
      });
      await waitMainUi(20000);
      await page.waitForTimeout(1500);
      langSwitched = true;
      log("界面语言已临时切到中文（运行结束后还原并读回核对）");
    }
    await app.ensureWorkspace();
    await app.closeGuideCards();
    const project = args.project ? await app.ensureWorkspace(String(args.project)) : await app.currentProjectName();
    ctx.cfg.project = project;
    meta.project = project;
    meta.pageUrl = page.url();
    meta.platform = `${process.platform} ${process.arch}`;
    meta.node = process.version;
    meta.playwright = JSON.parse(fs.readFileSync(path.join(ROOT, "node_modules", "playwright", "package.json"), "utf8")).version;
    state.baselineSources = await app.invoke("pi_package_installed_sources").catch(() => []);
    // 精选件里「本地件」的已装清单（装/卸只是写/删一个清单文件，可逆）——FX2 在目标态表为空时也按它核对
    try {
      const curated = await app.invoke("market_list_curated");
      const installed = await app.invoke("plugin_list");
      const localIds = new Set((Array.isArray(curated) ? curated : []).filter((e) => e?.kind === "agent").map((e) => e.id));
      state.curatedBaseline = ((installed && installed.plugins) || []).map((p) => p.id).filter((id) => localIds.has(id));
    } catch {
      state.curatedBaseline = null; // 取不到基线：FX2 如实说明没法核对
    }
    log(`项目：${project || "(未识别)"}｜已装扩展基线：${state.baselineSources.length} 个｜已装本地精选件基线：${state.curatedBaseline ? `${state.curatedBaseline.length} 个` : "没取到"}`);
    // 开工前核对（白跑了两段换来的教训，只提醒不拦——有的场景包就要在别的档位 / 别的智能体下跑）：
    // ① 还有回合在跑：切档位的用例会全部避让，上一条没跑完的用例留下的回合还会占着分派者 / 执行者的会话；
    // ② 内置智能体的访问档位不是「完全访问」：改档位的用例中途被打断会把它留在切过去的那一档，之后要内部动作
    //    （重规划、换执行者）的用例全被拒；③ 常规会话当前选的不是内置智能体：用命令行登记一次性项目的用例会落到别家名下。
    try {
      const running = await app.invoke("chat_active_sessions").catch(() => null);
      if (Array.isArray(running) && running.length) {
        log(`⚠ 开工前核对：有 ${running.length} 个会话的回合还在跑（${running.map((s) => String(s.session_id ?? s.sessionId ?? "?").slice(0, 8)).join("、")}）——切档位的用例会避让，先等它们结束或点停止`);
      }
      const access = await app.accessMode().catch(() => null);
      if (access?.switchable && !/^完全访问$/.test(access.label)) {
        log(`⚠ 开工前核对：当前智能体的访问档位是「${access.label}」，不是「完全访问」——要内部动作的用例会被拒；跑完记得切回用户原来的档位`);
      }
      const chatAgent = await app.chatAgentId().catch(() => null);
      if (chatAgent && chatAgent !== "jishu-self") {
        log(`⚠ 开工前核对：常规会话当前选的智能体是「${chatAgent}」，不是内置的那一家——用命令行登记一次性项目的用例会落到它名下`);
      }
    } catch {
      /* 读不到就不提醒：不让开工核对挡住运行 */
    }

    const ordered = [...cases.filter((c) => !c.cleanup), ...cases.filter((c) => c.cleanup)];
    for (const c of ordered) {
      if (interrupted && !c.cleanup) {
        results.push({ id: c.id, name: c.name, needs: c.needs, ok: true, skipped: "用户中断，没有执行", ms: 0 });
        continue;
      }
      const row = await runCase(c);
      results.push(row);
      if (!row.ok) exitCode = 1;
      const partial = row.ok && !row.skipped && row.warnings?.length;
      const verdict = !row.ok ? "❌ 失败" : row.skipped ? "⏭ 跳过" : partial ? "✅ 通过（有未核对的断言）" : "✅ 通过";
      const note = !row.ok ? [row.error, row.restoreError ? `还原失败：${row.restoreError}` : ""].join("｜") : row.skipped ? row.skipped : "";
      log(`  ${verdict}  ${row.ms}ms${note ? " ｜ " + String(note).slice(0, 300) : ""}`);
      for (const w of row.warnings || []) log(`  ⚠ 未核对：${w}`);
      if (row.restored?.运行前) log(`  已切回原档「${row.restored.还原后.档位}」（${row.restored.存储差异}）`);
      // 现场复位：失败的用例常把弹层、输入框里的半截内容留在屏幕上，下个用例一开头就落空
      const closed = await app.cancelResidualDialog().catch(() => null);
      if (String(closed || "").startsWith("[审批卡]")) {
        sideEffects.approvalsClearedAfterCase = (sideEffects.approvalsClearedAfterCase || 0) + 1;
        log(`  ⚠ 用例结束后屏幕上还留着审批卡，已按 Esc 拒绝：${closed}`);
      }
      const leftover = await app.clearComposerLeftover().catch(() => "");
      if (leftover) log(`  （已清掉上一用例留在输入框的内容：${leftover.slice(0, 40)}）`);
    }
    // 用例动过的设置没能还原（切走的访问权限档位还挂着）：这一轮不能算绿
    if (state.accessRestore) {
      log(`⚠ 访问权限档位没有还原：运行前是「${state.accessRestore.fromLabel}」——请手动切回`);
      exitCode = exitCode || 1;
    }
  } catch (e) {
    log(`运行中止：${e?.message || e}`);
    exitCode = 2;
  } finally {
    // Ctrl+C 的处理器留到最后（process.exit 收尾）：还原、写结果期间再按一次才会立即退出
    // 残留按实测，不按台账：超时后才装上的扩展不会进台账，但会在已装源里
    try {
      const sources = await app.invoke("pi_package_installed_sources").catch(() => null);
      if (Array.isArray(sources)) sideEffects.installedLeft = sources.filter((s) => !state.baselineSources.includes(s)).length;
    } catch {
      /* 读不到就沿用台账口径 */
    }
    try {
      if (langSwitched) {
        await page.evaluate((v) => {
          if (v === null) localStorage.removeItem("jishu-hub-lang");
          else localStorage.setItem("jishu-hub-lang", v);
        }, langBefore);
        await page.reload({ waitUntil: "domcontentloaded" }).catch(() => {});
        // 读回：localStorage 里的值 = 运行前的值才算「已还原」（原来只置一个标志位）
        const back = await page.evaluate(() => localStorage.getItem("jishu-hub-lang")).catch(() => undefined);
        sideEffects.langRestored = back === langBefore;
        if (!sideEffects.langRestored) {
          log(`⚠ 界面语言没有还原：运行前是 ${JSON.stringify(langBefore)}，读回 ${JSON.stringify(back)}——请手动改回`);
          exitCode = exitCode || 1;
        }
      }
    } catch {
      /* 还原失败如实体现在报告里 */
    }
    meta.langSwitched = langSwitched;
    await app.close().catch(() => {});
  }

  sideEffects.sessionsCreated = state.sessionsCreated;
  sideEffects.clipboard = state.clipboard;
  sideEffects.clipboardUntouched = state.clipboardUntouched;
  sideEffects.clipboardFallback = state.clipboardFallback || 0;
  sideEffects.clipboardFallbackReasons = state.clipboardFallbackReasons;
  sideEffects.installedTotal = state.installedLog.length;
  sideEffects.curatedInstalledLeft = Object.keys(state.curatedTarget || {}).length;
  meta.interrupted = interrupted;
  meta.sideEffects = sideEffects;

  fs.writeFileSync(path.join(out, "result.json"), JSON.stringify({ ...meta, results, log: logLines, approvalLog: app.approvalLog }, null, 2));
  fs.writeFileSync(path.join(out, "test-log.md"), renderLog(meta, results, { state, approvalLog: app.approvalLog }));
  await instanceLock.release();
  const passed = results.filter((r) => r.ok && !r.skipped).length;
  const skipped = results.filter((r) => r.ok && r.skipped).length;
  const failed = results.filter((r) => !r.ok).length;
  log(`\n== 汇总：通过 ${passed} · 跳过 ${skipped} · 失败 ${failed}${interrupted ? "（用户中断）" : ""}`);
  log(`结果：${path.join(out, "result.json")}`);
  log(`日志：${path.join(out, "test-log.md")}`);
  if (interrupted && exitCode === 0) return 130;
  return exitCode;
}

main().then(
  (code) => process.exit(code),
  (e) => {
    console.error(e);
    process.exit(2);
  },
);
