/**
 * git 失败翻成人话（v0.10.1 需求1 A3-1，对应测试清单 B01-CU-31；走查 UI-P1-3「git 新建分支失败直出英文」）。
 *
 * 后端的失败是一句话：「<做了什么>失败：<git 的原话>」；没有原话时是「…失败（git 退出码 Some(1)）」；
 * 另有一些本来就是人话的（超时、回合进行中）。这里只做一件事：认得出常见的那几种 git 原话，
 * 给出「为什么」「怎么办」两句；认不出的不编，原话照旧给人看。
 */
import { afterEach, describe, expect, it } from "vitest";
import i18n from "@/i18n";
import { explainGitFailure } from "./git-failure";

const t = (key: string) => i18n.t(key);
const CJK = /[\u3400-\u9fff]/;

describe("explainGitFailure：git 的原话翻成两句人话", () => {
  afterEach(async () => {
    await i18n.changeLanguage("zh");
  });

  it("CU-31 认得出的 11 种：第一句是做了什么，为什么 / 怎么办是对应的那两句，git 原话在技术信息里", () => {
    const cases: Array<[string, string]> = [
      ["新建分支失败：fatal: a branch 'x' already exists", "exists"],
      ["新建分支失败：fatal: 'a b' is not a valid branch name", "invalidName"],
      [
        "切换分支失败：error: Your local changes to the following files would be overwritten by checkout:\n\tsrc/a.ts\nPlease commit your changes or stash them before you switch branches.",
        "dirtyTree",
      ],
      ["拉取更新失败：fatal: There is no tracking information for the current branch.", "noUpstream"],
      ["拉取更新失败：fatal: Need to specify how to reconcile divergent branches.", "diverged"],
      ["拉取更新失败：error: Pulling is not possible because you have unmerged files.", "unmerged"],
      ["拉取更新失败：git@github.com: Permission denied (publickey).", "auth"],
      ["拉取更新失败：fatal: unable to access 'https://x/': Failed to connect to x port 443: Timed out", "network"],
      ["新建分支失败：fatal: Unable to create '.../index.lock': File exists.", "locked"],
      ["切换分支失败：fatal: not a git repository (or any of the parent directories): .git", "notRepo"],
      ["新建分支失败：fatal: invalid reference: nope", "notFound"],
    ];
    for (const [message, key] of cases) {
      const got = explainGitFailure(message, t);
      expect(got.what, message).toBe(message.slice(0, message.indexOf("失败") + 2));
      expect(got.why, message).toBe(t(`gitBranch.fail.${key}.why`));
      expect(got.how, message).toBe(t(`gitBranch.fail.${key}.how`));
      expect(got.details, message).toBe(message.slice(message.indexOf("：") + 1));
    }
    // 11 种各说各的，没有写串
    expect(new Set(cases.map(([message]) => explainGitFailure(message, t).why)).size).toBe(11);
    expect(new Set(cases.map(([message]) => explainGitFailure(message, t).how)).size).toBe(11);
  });

  it("CU-31 认不出的：只有第一句和 git 原话，不编原因", () => {
    expect(explainGitFailure("拉取更新失败：fatal: some brand new git message", t)).toEqual({
      what: "拉取更新失败",
      why: null,
      how: null,
      details: "fatal: some brand new git message",
    });
  });

  it("CU-31 没有原话、只有退出码：整句原样给，不画技术信息；冒号后面空着也一样", () => {
    expect(explainGitFailure("新建分支失败（git 退出码 Some(1)）", t)).toEqual({
      what: "新建分支失败（git 退出码 Some(1)）",
      why: null,
      how: null,
      details: null,
    });
    expect(explainGitFailure("新建分支失败：", t)).toEqual({ what: "新建分支失败", why: null, how: null, details: null });
  });

  it("CU-31 本来就是说人话的（超时、回合进行中）：原样给", () => {
    for (const message of [
      "git 超过 5 秒仍未结束，已强制结束——多半是网络不通，或它在等人输入凭据。",
      "回合进行中（本项目里的任何会话，含后台任务），暂时不能切换分支、新建或拉取",
      "分支名不能为空",
    ]) {
      expect(explainGitFailure(message, t), message).toEqual({ what: message, why: null, how: null, details: null });
    }
  });

  it("CU-5 英文界面下，为什么 / 怎么办是英文；第一句按「刚才在做什么」取的三种说法中英都有", async () => {
    await i18n.changeLanguage("en");
    const got = explainGitFailure("新建分支失败：fatal: a branch 'x' already exists", t);
    expect(got.why).not.toMatch(CJK);
    expect(got.how).not.toMatch(CJK);
    expect(got.why).toMatch(/[A-Za-z]{3,}/);
    for (const kind of ["switch", "create", "pull"]) {
      expect(t(`gitBranch.failWhat.${kind}`), kind).not.toMatch(CJK);
      expect(t(`gitBranch.failWhat.${kind}`), kind).toMatch(/[A-Za-z]{3,}/);
    }
    await i18n.changeLanguage("zh");
    expect(t("gitBranch.failWhat.switch")).toBe("切换分支失败");
    expect(t("gitBranch.failWhat.create")).toBe("新建分支失败");
    expect(t("gitBranch.failWhat.pull")).toBe("拉取更新失败");
  });

  it("v0.10.1 需求2：空仓库建工作树的 git 原话认得出（要排在「认不出名字」前面）；认不出的只有第一句和原话；两个动作的说法中英都有", async () => {
    const empty = explainGitFailure("启用工作树失败：fatal: invalid reference: HEAD", t);
    expect(empty.what).toBe("启用工作树失败");
    expect(empty.why).toBe(t("gitBranch.fail.emptyRepo.why"));
    expect(empty.how).toBe(t("gitBranch.fail.emptyRepo.how"));
    expect(empty.details).toBe("fatal: invalid reference: HEAD");
    // 同一句话式、但不是「没有任何提交」：还是归「认不出名字」
    expect(explainGitFailure("启用工作树失败：fatal: invalid reference: refs/heads/nope", t).why).toBe(
      t("gitBranch.fail.notFound.why"),
    );
    // 删不掉工作树的原话认不出：不编原因
    expect(explainGitFailure("停用并清理失败：fatal: 'D:/p/.jishu-hub/worktrees/wt-x' is not a working tree", t)).toEqual({
      what: "停用并清理失败",
      why: null,
      how: null,
      details: "fatal: 'D:/p/.jishu-hub/worktrees/wt-x' is not a working tree",
    });
    await i18n.changeLanguage("en");
    for (const kind of ["worktreeAdd", "worktreeRemove"]) {
      expect(t(`gitBranch.failWhat.${kind}`)).not.toMatch(CJK);
      expect(t(`gitBranch.failWhat.${kind}`)).toMatch(/[A-Za-z]{3,}/);
    }
    expect(t("gitBranch.fail.emptyRepo.why")).not.toMatch(CJK);
  });
});
