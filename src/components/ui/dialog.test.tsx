/**
 * 基础弹窗的模态声明（v0.10.1 需求1，D9 丙第 1 条）：全应用共用的 ui/dialog（Radix）打开后，对话框那一层要带
 * aria-modal="true"。以前只有 role="dialog"，读屏软件不知道外面已经不可操作——鼠标和键盘的行为一直是对的
 *（外面的内容确实被标成隐藏了），缺的是这一句声明。统一弹窗基座 UniModal、图片预览、图表 / HTML 放大本来就有。
 *
 * 没用真实读屏软件验证过：这里守的是 DOM 上有没有那一句，以及以后新写的弹窗别再漏。
 */
import fs from "node:fs";
import path from "node:path";
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "./dialog";

const SRC = path.resolve(__dirname, "../..");

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}

const isProductSource = (file: string) =>
  file.endsWith(".tsx") && !/\.test\.tsx$/.test(file) && !/[\\/](__fixtures__|__mocks__)[\\/]/.test(file);

describe("基础弹窗带模态声明", () => {
  it("D9-1 打开后对话框那一层带 aria-modal=\"true\"", () => {
    render(
      <Dialog open>
        <DialogContent>
          <DialogTitle>重命名会话</DialogTitle>
          <DialogDescription>写一个新名字</DialogDescription>
        </DialogContent>
      </Dialog>,
    );
    expect(screen.getByRole("dialog")).toHaveAttribute("aria-modal", "true");
  });

  it("D9-2 源码守卫：自己写 role=\"dialog\" 的元素都带 aria-modal", () => {
    const offenders: string[] = [];
    for (const file of walk(SRC).filter(isProductSource)) {
      const lines = fs.readFileSync(file, "utf8").split(/\r?\n/);
      lines.forEach((line, i) => {
        if (!line.includes('role="dialog"')) return;
        // 从这一行起到这个元素的属性写完（以 > 收尾的那一行）为止，找 aria-modal
        let chunk = "";
        for (let j = i; j < Math.min(lines.length, i + 12); j++) {
          chunk += `\n${lines[j]}`;
          if (/>$/.test(lines[j]) || />\s*\{/.test(lines[j])) break;
        }
        if (!chunk.includes("aria-modal")) offenders.push(`${path.relative(SRC, file)}:${i + 1}`);
      });
    }
    // 把结果原样报出来：多了哪一处、在哪一行，一眼能看到
    expect(offenders, "这些 role=\"dialog\" 的元素没有 aria-modal").toEqual([]);
  });

  it("D9-3 源码守卫：Radix 的内容面只出现在 ui/dialog.tsx 里，并且带着 aria-modal", () => {
    const users = walk(SRC)
      .filter(isProductSource)
      .filter((file) => /DialogPrimitive\.Content|<Dialog\.Content\b|\bDialogContent\b/.test(fs.readFileSync(file, "utf8")))
      .map((file) => path.relative(SRC, file).replace(/\\/g, "/"));
    // 别处只能是 <DialogContent>（ui/dialog 导出的那个壳）；直接用 Radix 内容面的只许有 ui/dialog.tsx
    for (const file of users) {
      const text = fs.readFileSync(path.join(SRC, file), "utf8");
      if (/DialogPrimitive\.Content|<Dialog\.Content\b/.test(text)) expect(file).toBe("components/ui/dialog.tsx");
    }
    const dialog = fs.readFileSync(path.join(SRC, "components/ui/dialog.tsx"), "utf8");
    const at = dialog.indexOf("<DialogPrimitive.Content");
    expect(at).toBeGreaterThan(-1);
    const element = dialog.slice(at, dialog.indexOf(">", dialog.indexOf("{...props}", at)));
    expect(element, "ui/dialog 的内容面要带 aria-modal=\"true\"").toContain('aria-modal="true"');
  });
});
