/**
 * 守卫：设置页说明文字里的「保存」要和按钮同名（v0.10.3 需求14）。
 *
 * 模型设置页的提交钮叫「应用」（v0.10.2 需求8：做的不再只是保存——保存 → 探测 → 探测到的
 * 直接进清单 → 无默认时记一个），可说明文字还写着「保存后」——门口贴的话和按钮不是同一句。
 * 这里钉三件事：
 *  1. 按钮键（config.apply）的中英文就是「应用 / Apply」——文案要对的名字在这里；
 *  2. 提到页头动作的说明键（probeNoKey / customProvidersHint / channelSaveHint）中英文都写
 *     「应用」，不再写「保存」当页头动作；
 *  3. probeNoKey 的 5 个渲染点（模型设置页 2、渠道表单 1、第三方渠道面板 2）都还在
 *     components/config 里——再往别处加渲染点时，先核那一句跟的按钮叫什么。
 */
import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import zh from "./i18n/zh.json";
import en from "./i18n/en.json";

const config = zh.config as unknown as Record<string, string>;
const configEn = en.config as unknown as Record<string, string>;

/** 扫 src 下非测试文件里 t("key") 的调用点（文件 → 命中数）。 */
function findUsages(key: string): Map<string, number> {
  const ROOT = join(__dirname);
  const hits = new Map<string, number>();
  const pat = new RegExp(`t\\(\\s*["']${key.replace(/\./g, "\\.")}["']`, "g");
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      if (name === "i18n" || name === "node_modules" || name === "__stubs__") continue;
      const full = join(dir, name);
      if (statSync(full).isDirectory()) {
        walk(full);
      } else if (/\.tsx?$/.test(name) && !name.includes(".test.")) {
        const text = readFileSync(full, "utf-8");
        const count = [...text.matchAll(pat)].length;
        if (count > 0) hits.set(relative(ROOT, full).split(sep).join("/"), count);
      }
    }
  };
  walk(ROOT);
  return hits;
}

describe("设置页说明文字与按钮同名（需求14）", () => {
  it("按钮的名字：config.apply 中英文 = 应用 / Apply", () => {
    expect(config.apply).toBe("应用");
    expect(configEn.apply).toBe("Apply");
  });

  it("probeNoKey 中英文都写「应用」，不再写「保存」当动作", () => {
    expect(config.probeNoKey).toContain("点「应用」后");
    expect(config.probeNoKey).not.toContain("保存");
    expect(configEn.probeNoKey).toContain("Apply");
    expect(configEn.probeNoKey).not.toMatch(/\bsave\b/i);
  });

  it("customProvidersHint 写「应用（页头）」，不再写「保存」当动作", () => {
    expect(config.customProvidersHint).toContain("「应用」");
    expect(config.customProvidersHint).not.toContain("保存");
    expect(configEn.customProvidersHint).toContain("Apply");
    expect(configEn.customProvidersHint).not.toMatch(/\bsave\b/i);
  });

  it("channelSaveHint 的页头动作写「应用」（「保存密钥」钮的名字不动）", () => {
    // 渠道里的快捷钮真的叫「保存密钥」（config.quickSetupApplyKey），那句指它，不是页头动作；
    // 页头动作从「保存」改成「应用」——指名要跟页头按钮对上。
    expect(config.quickSetupApplyKey).toBe("保存密钥");
    expect(config.channelSaveHint).toContain("页头「应用」");
    expect(config.channelSaveHint).not.toContain("页头「保存」");
    expect(configEn.channelSaveHint).toContain("Apply");
    expect(configEn.channelSaveHint).not.toContain('\\"Save\\"');
  });

  it("probeNoKey 的渲染点还是那 5 处、都在模型与渠道那一片（components/config）", () => {
    const hits = findUsages("config.probeNoKey");
    const total = [...hits.values()].reduce((sum, n) => sum + n, 0);
    expect([...hits.keys()].every((f) => f.startsWith("components/config/"))).toBe(true);
    expect(total).toBe(5);
    expect(hits.get("components/config/model-manager.tsx")).toBe(2);
    expect(hits.get("components/config/provider-form.tsx")).toBe(1);
    expect(hits.get("components/config/third-party-channel-panel.tsx")).toBe(2);
  });
});
