// v0.9.8 需求5（合并版）/ v0.10.1 需求5：装备推荐纯函数测试（命中与打分 / 目录合并）。
//
// 命中与打分跑的是 hub 侧与前端共用的那一组样例（match-samples.json）：Rust
//（agent::equip_match 的单测）与这里各跑一遍，结果必须逐条相同（B01-CU-4）。
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import samples from "./match-samples.json";
import {
  MATCH_RULES,
  buildCatalog,
  fold,
  installCommandFor,
  isGeneralCurated,
  isGenericTag,
  rankCandidates,
  termHits,
  type RankTarget,
} from "./match";

interface SampleEntry {
  ref: string;
  kind?: string;
  title: string;
  tags: string[];
  stars: number;
  description: string;
  score?: number;
}

interface RankCase {
  name: string;
  catalog: SampleEntry[];
  project_tags: string[];
  input: string;
  installed?: string[];
  official_only?: boolean;
  exclude?: string[];
  limit?: number;
  expected: string[];
}

const rankCases = samples.rank_cases as RankCase[];

function targets(catalog: SampleEntry[]): RankTarget[] {
  return catalog.map((e) => ({
    ref: e.ref,
    title: e.title,
    tags: e.tags,
    description: e.description,
    stars: e.stars,
    score: e.score,
    kind: e.kind,
  }));
}

describe("命中规则：与 hub 侧跑同一组样例（B01-CU-4）", () => {
  it("term_cases 逐条相同", () => {
    for (const c of samples.term_cases) {
      expect(termHits(fold(c.haystack), c.term), `词「${c.term}」对「${c.haystack}」`).toBe(c.hit);
    }
  });

  it("泛标签清单与规则表一致", () => {
    for (const c of samples.generic_cases) {
      expect(isGenericTag(c.tag), `标签「${c.tag}」`).toBe(c.generic);
    }
  });

  it("规则表与样例是同一份文件：Rust 那边内嵌的就是这两个（单一真源）", () => {
    const rust = readFileSync(
      join(__dirname, "..", "..", "..", "src-tauri", "src", "agent", "equip_match.rs"),
      "utf-8",
    );
    expect(rust).toContain('include_str!("../../../src/features/equipment/match-rules.json")');
    expect(rust).toContain('include_str!("../../../src/features/equipment/match-samples.json")');
  });
});

describe("打分与上限：与 hub 侧跑同一组样例（B01-CU-5 / CU-6 / CU-7）", () => {
  it("样例够多，守卫才有意义", () => {
    expect(rankCases.length).toBeGreaterThanOrEqual(10);
    expect(samples.term_cases.length).toBeGreaterThanOrEqual(20);
  });

  it("rank_cases 的有序结果逐条相同", () => {
    for (const c of rankCases) {
      const hits = rankCandidates(targets(c.catalog), {
        projectTags: c.project_tags,
        input: c.input,
        installedRefs: new Set(c.installed ?? []),
        officialOnly: c.official_only ?? false,
        excludeRefs: new Set(c.exclude ?? []),
        limit: c.limit ?? MATCH_RULES.limits.catalog,
      });
      expect(hits.map((h) => h.ref), `样例「${c.name}」`).toEqual(c.expected);
    }
  });

  it("输入命中 2 分排最前；具体项目标签 1 分；泛标签 0.5 分；依据写明来自哪边", () => {
    const hits = rankCandidates(
      targets([
        { ref: "curated:notify", title: "桌面通知", tags: ["提醒我"], stars: 5, description: "通知", kind: "composed" },
        { ref: "curated:lens", title: "写后诊断", tags: ["开发"], stars: 4, description: "体检", kind: "pi-package" },
        { ref: "skillhub:rust", title: "Rust 助手", tags: ["rust"], stars: 3, description: "rust 助手", score: 4.5 },
      ]),
      { projectTags: ["rust", "开发"], input: "做完提醒我" },
    );
    expect(hits.map((h) => [h.ref, h.score, h.basis])).toEqual([
      ["curated:notify", 2, "input"],
      ["skillhub:rust", 1, "project"],
      ["curated:lens", 0.5, "project"],
    ]);
  });

  it("宁缺毋滥：没有项目标签、输入也对不上 → 一件不出；没有入门兜底", () => {
    const catalog = targets([
      { ref: "curated:a", title: "A", tags: ["甲"], stars: 5, description: "d" },
      { ref: "curated:b", title: "B", tags: ["乙"], stars: 5, description: "d" },
    ]);
    expect(rankCandidates(catalog, { projectTags: [], input: "" })).toEqual([]);
    expect(rankCandidates(catalog, { projectTags: ["丙"], input: "随便说点什么" })).toEqual([]);
  });

  it("建议条取前 3、候选目录取前 8（各自的上限）", () => {
    const catalog = targets(
      Array.from({ length: 10 }, (_, i) => ({
        ref: `skillhub:s${i}`,
        title: `S${i}`,
        tags: ["开发"],
        stars: 5,
        description: "d",
        score: 4,
      })),
    );
    expect(rankCandidates(catalog, { projectTags: ["开发"], input: "", limit: MATCH_RULES.limits.suggest_install })).toHaveLength(3);
    expect(rankCandidates(catalog, { projectTags: ["开发"], input: "" })).toHaveLength(8);
  });
});

describe("buildCatalog（目录合并：官方 curated + 第三方标签库）", () => {
  it("required 件不入目录；curated ref 防御性跳过标签库行（防双真源）", () => {
    const catalog = buildCatalog(
      [
        { id: "a", kind: "agent", title: "A", description: "d", required: false, tags: ["x"], stars: 5 },
        { id: "core", kind: "agent", title: "Core", description: "d", required: true },
      ],
      [
        { ref: "skillhub:s", title: "S", tags: ["y"], stars: 3, description: "d" },
        { ref: "curated:a", title: "伪造官方行", tags: ["z"], stars: 5 },
      ],
    );
    expect(catalog.map((c) => c.ref)).toEqual(["curated:a", "skillhub:s"]);
    expect(catalog[0].title).toBe("A");
  });

  it("没有说明的第三方件不进目录、进不了推荐（C18：与 hub 侧同一口径，前端不拿标签拼说明）", () => {
    const catalog = buildCatalog([], [
      { ref: "skillhub:s", title: "S", tags: ["rust"], stars: 4, description: "rust 助手", stars_basis: "skillhub-score", stars_note: "1234.5" },
      // 没有说明（undefined）与空说明（空白）的：都不进。
      { ref: "skillhub:t", title: "T", tags: ["vue"], stars: 3 },
      { ref: "skillhub:b", title: "B", tags: ["go"], stars: 5, description: "   " },
    ]);
    expect(catalog.map((c) => c.ref)).toEqual(["skillhub:s"]);
    expect(catalog[0]).toMatchObject({ description: "rust 助手", score: 1234.5, stars_basis: "skillhub-score", stars_note: "1234.5" });
    // 就算项目标签 / 输入对得上「vue」「go」，也进不了推荐。
    const hits = rankCandidates(catalog, { projectTags: ["vue", "go"], input: "vue go" });
    expect(hits.map((h) => h.ref)).toEqual([]);
  });

  it("货架上的下载量原样进目录条目（口径小字用）；标题空的第三方件拿 ref 里的名字顶上（和 hub 侧同一个做法）", () => {
    const catalog = buildCatalog([], [
      {
        ref: "skillhub:cic", title: "cic", tags: ["代码生成"], stars: 3, description: "电子印章",
        stars_basis: "skillhub-score", stars_note: "85000", downloads: 2570628, downloads_at: 1765560000000,
      },
      // 标题空：进目录，标题用 ref 里的名字。
      { ref: "skillhub:bare", title: "", tags: ["rust"], stars: 5, description: "rust 工具" },
      // 旧行没有下载量：字段照旧是 null。
      { ref: "pi:npm:pkg", title: "扩展甲", tags: ["工具"], stars: 3, description: "扩展", stars_basis: "weekly-downloads", stars_note: "88" },
    ]);
    expect(catalog.map((c) => c.ref)).toEqual(["skillhub:cic", "skillhub:bare", "pi:npm:pkg"]);
    expect(catalog[0]).toMatchObject({ downloads: 2570628, downloads_at: 1765560000000 });
    expect(catalog[1].title).toBe("bare");
    expect(catalog[2]).toMatchObject({ downloads: null, downloads_at: null });
  });
});

describe("通用件规则（H2 / B01-CU-13 的前端一侧）", () => {
  it("没指定场景的非必需件是通用件；主题、必需件、有场景的都不是", () => {
    expect(isGeneralCurated({ kind: "composed", scenes: [], required: false })).toBe(true);
    expect(isGeneralCurated({ kind: "composed-theme", scenes: [], required: false })).toBe(false);
    expect(isGeneralCurated({ kind: "builtin-ts", scenes: [], required: true })).toBe(false);
    expect(isGeneralCurated({ kind: "pi-package", scenes: ["programming"], required: false })).toBe(false);
  });
});

describe("installCommandFor（ref → 安装命令分派）", () => {
  it("三前缀分派正确；未知前缀返回 null", () => {
    expect(installCommandFor("curated:pi-lens")?.command).toBe("market_install");
    expect(installCommandFor("skillhub:pmaster")?.command).toBe("skillhub_install");
    expect(installCommandFor("pi:npm:pkg-x")?.command).toBe("pi_package_install_online");
    expect(installCommandFor("unknown:x")).toBeNull();
  });
});
