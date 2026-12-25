// 需求27 批次03 R27C-5：加载场景全面换骨架的源码契约（扫描盘点表逐处守）。
// 守两件事：①转换点不再渲染可见的「加载中 / 读取中 / 装载中」文案与 Loader2 转圈（形状占位替代）；
// ②保留项不被误伤——按钮级操作转圈、慢网兜底（extSlow）、操作进度浮层仍在。
// 真组件挂不起来的（依赖整棵应用上下文）按源码守，同 chat-page-skeleton.test.ts 先例。
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const src = __dirname; // 本文件在 src 根：相对路径就是仓库 src 下的路径
const read = (rel: string) => readFileSync(join(src, rel), "utf8");

describe("加载场景全面换骨架（需求27 批次03）· 逐处契约", () => {
  it("启动：app.tsx 不再有 LoadingOverlay（覆盖在 app-boot-skeleton 契约里，这里守住防回潜）", () => {
    expect(read("app.tsx")).not.toContain("LoadingOverlay");
  });

  it("指挥台详情区：通用 4 条灰条退役，对位骨架在位（main.tsx 两处使用共用一份）", () => {
    const main = read("features/command-center/components/main.tsx");
    expect(main).toContain("<TaskDetailSkeleton />");
    expect(main).not.toContain('aria-label={t("commandCenter.loading")}');
    // 旧形状（h-6/h-20/h-28 灰条堆）不再出现在 main.tsx
    expect(main).not.toMatch(/Skeleton className="h-20 w-full"/);
  });

  it("发起页：骨架保留、可见「加载中」output 文字删除（读屏语义由 aria-busy 承担）", () => {
    const s = read("features/command-center/components/start-from-conversation.tsx");
    expect(s).not.toContain("<output");
    expect(s).toContain("data-start-loading={loading ? \"true\" : undefined}");
    expect(s).toContain("aria-busy={loading ? true : undefined}");
  });

  it("外观页：插件主题卡装载期画骨架条，不再写「装载中…」", () => {
    const s = read("pages/appearance-page.tsx");
    expect(s).not.toContain('t("theme.loadingTheme")');
    expect(s).toMatch(/data-theme-card-loading=""[\s\S]{0,120}<Skeleton/);
  });

  it("插件市场：目录读取画卡片骨架；慢网兜底（extSlow 提示 + 重试钮）保留；技能详情弹窗画行骨架", () => {
    const s = read("pages/plugin-market.tsx");
    expect(s).not.toContain('t("market.extLoading"');
    // 目录读取分支：骨架在、转圈不在
    expect(s).toMatch(/data-ext-loading=""[\s\S]{0,900}SkeletonCards/);
    // 慢网兜底保留：提示文字与重试钮仍在
    expect(s).toContain('t("market.extSlow"');
    expect(s).toContain('t("market.retry"');
    // 技能详情弹窗：读取期行骨架
    expect(s).toMatch(/skillDetailLoading \|\| !skillDetail \?[\s\S]{0,200}SkeletonLines/);
    // 精选 installedPending：卡片骨架
    expect(s).toMatch(/installedPending && <SkeletonCards/);
  });

  it("会话侧栏：loaded=false 画行骨架（session-list-sections），data-sessions-loaded 观测契约不动", () => {
    const s = read("components/sidebar/session-list-sections.tsx");
    expect(s).toContain("!loaded ? (");
    expect(s).toContain('data-sessions-skeleton=""');
    expect(s).toContain('data-sessions-loaded={loaded ? "true" : "false"}');
  });

  it("任务列表：既有对位骨架保留（不在本批误删）", () => {
    const s = read("features/command-center/components/task-list.tsx");
    expect(s).toContain("data-task-list-loading");
    expect(s).toContain("<Skeleton");
  });

  it("配置页族：加载文案与转圈全部换成形状占位（structured / jishu 设置 / 项目设置 / 频道栏 / provider / 第三方渠道 / 备份 / 模版 / 原生 MCP / 推荐页）", () => {
    expect(read("agents/config-pages/structured.tsx")).not.toContain('{t("common.loading")}');
    expect(read("agents/config-pages/structured.tsx")).toContain('data-config-page-loading=""');

    const jishu = read("components/config/jishu-agent-settings.tsx");
    expect(jishu).toContain('data-config-read="loading"');
    expect(jishu).not.toContain('{t("common.loading")}');
    expect(jishu).toContain("<Skeleton");

    expect(read("components/projects/project-settings-form.tsx")).not.toContain("Loading...");
    expect(read("components/projects/project-settings-form.tsx")).toContain('data-project-settings-loading=""');

    const channel = read("components/config/channel-sidebar.tsx");
    expect(channel).not.toContain('t("common.loading")');
    expect(channel).not.toContain("Loader2");
    expect(channel).toContain('data-channel-loading=""');

    expect(read("components/config/provider-form.tsx")).not.toContain('t("common.loading")');
    expect(read("components/config/provider-form.tsx")).toContain("<SkeletonChips");

    const thirdParty = read("components/config/third-party-channel-panel.tsx");
    expect(thirdParty).not.toContain('t("common.loading")');
    expect(thirdParty).toContain('data-models-probing=""');

    expect(read("components/config/backup-manager.tsx")).not.toContain("loadingBackups");
    expect(read("components/config/backup-manager.tsx")).toContain('data-backups-loading=""');

    expect(read("components/config/template-manager.tsx")).not.toContain("loadingTemplates");
    expect(read("components/config/template-manager.tsx")).toContain('data-templates-loading=""');

    const mcp = read("pages/native-mcp-section.tsx");
    expect(mcp).not.toContain("nativeMcp.loading");
    expect(mcp).toContain('data-native-mcp-loading=""');

    const recommend = read("pages/recommend-page.tsx");
    expect(recommend).not.toContain("Loader2");
    expect(recommend).not.toContain('t("common.loading"');
    expect(recommend).toContain('data-recommend-loading=""');
  });

  it("面板族：文件查看 / 代码编辑器 / 混合预览 / 任务产物 / 记忆三处 / 产物预览 / 产物清单 / 用量面板全部形状占位", () => {
    const fv = read("components/file-viewer/FileViewerPanel.tsx");
    expect(fv).not.toContain("fileViewer.loading");
    expect(fv).toContain('data-file-loading=""');
    expect(fv).not.toContain("Loader2");

    const ce = read("components/code-editor.tsx");
    expect(ce).not.toContain("codeEditor.loading");
    expect(ce).toContain('data-editor-loading=""');

    const hp = read("components/hybrid-preview-panel.tsx");
    expect(hp).not.toContain("hybridPreview.loading");
    expect(hp).toContain('data-preview-loading=""');

    const ta = read("features/command-center/components/task-artifacts-section.tsx");
    expect(ta).not.toContain("commandCenter.artifacts.loading");
    expect(ta).toMatch(/data-artifact-loading[\s\S]{0,200}SkeletonLines/);

    const dmp = read("features/memory/dialog-memory-panel.tsx");
    expect(dmp).not.toContain('{t("common.loading")}');
    expect(dmp.match(/data-memory-loading=""/g)?.length).toBe(3);

    const pms = read("features/memory/project-memory-section.tsx");
    expect(pms).not.toContain('{t("common.loading")}');
    expect(pms).toContain('data-memory-counts-loading=""');

    const ap = read("features/session-kernel/plugins/builtin/artifact-preview.tsx");
    expect(ap).not.toContain("sessionPlugins.artifacts.loading");
    expect(ap).toContain('data-artifact-preview-loading=""');

    const arts = read("features/session-kernel/plugins/builtin/artifacts.tsx");
    expect(arts).not.toContain("messagesLoading");
    expect(arts).toContain('data-artifact-list-loading=""');

    const up = read("features/session-kernel/plugins/builtin/usage-panel.tsx");
    expect(up).not.toContain("sessionPlugins.usage.loading");
    expect(up).toContain('data-usage-loading=""');
  });

  it("插件中心：清单 / 扩展清单 / 详情弹窗 / 技能源全部骨架；「操作进行中」的按钮转圈保留（E(需求27)-6）", () => {
    const notices = read("pages/plugins-page/tab-notices.tsx");
    expect(notices).not.toContain("plugins.extListLoading");
    expect(notices).toContain("data-ext-list-loading");
    expect(notices).toContain("<SkeletonCards");

    const page = read("pages/plugins-page.tsx");
    expect(page).not.toContain("plugins.listLoading");
    expect(page).toContain('data-plugin-list-loading=""');

    const modal = read("pages/plugin-detail-modal.tsx");
    expect(modal).not.toContain("plugins.configLoading");
    expect(modal).toContain('data-plugin-detail-loading=""');

    const create = read("pages/plugin-create-dialog.tsx");
    expect(create).not.toMatch(/Loader2[\s\S]{0,120}common\.loading/);
    expect(create).toContain('data-skill-sources-loading=""');

    const market = read("pages/plugin-market.tsx");
    // 按钮级操作转圈保留：安装 / 卸载 / 刷新按钮的 Loader2 分支仍在
    expect(market).toContain("busyIds.has(entry.id) ? <Loader2");
    expect(market).toContain("reloading ? <Loader2");
  });

  it("新建任务表单：候选读取期提示位画小骨架条，不再写「加载中」", () => {
    const s = read("features/command-center/components/create-task-form.tsx");
    expect(s).not.toMatch(/\? t\("commandCenter.loading"\)/);
    expect(s).toMatch(/!candidatesReady \? \(\s*<Skeleton/);
  });

  it("i18n：删除的加载文案键 zh/en 同步移除；common.loading 保留（骨架 aria-label 在用）", () => {
    const zh = JSON.parse(read("i18n/zh.json"));
    const en = JSON.parse(read("i18n/en.json"));
    const removed = ["theme.loadingTheme", "market.extLoading", "config.loadingBackups", "config.loadingTemplates",
      "nativeMcp.loading", "fileViewer.loading", "codeEditor.loading", "hybridPreview.loading",
      "commandCenter.artifacts.loading", "plugins.configLoading", "plugins.extListLoading", "plugins.listLoading",
      "sessionPlugins.artifacts.loading", "sessionPlugins.artifacts.messagesLoading", "sessionPlugins.usage.loading"];
    const dig = (o: unknown, k: string) => k.split(".").reduce<unknown>((acc, part) => (acc && typeof acc === "object" ? (acc as Record<string, unknown>)[part] : undefined), o);
    for (const k of removed) {
      expect(dig(zh, k)).toBeUndefined();
      expect(dig(en, k)).toBeUndefined();
    }
    expect(dig(zh, "common.loading")).toBe("加载中...");
    expect(dig(en, "common.loading")).toBeTypeOf("string");
  });
});
