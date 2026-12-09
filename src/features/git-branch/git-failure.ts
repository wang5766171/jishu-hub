/**
 * git 失败翻成人话（v0.10.1 需求1 A3-1；走查 UI-P1-3「git 新建分支失败直出 git 英文原话」）。
 *
 * 后端的失败是一句话：「<做了什么>失败：<git 的原话>」（`commands/git_branch.rs` 的 `failed`）；
 * git 没留话时是「…失败（git 退出码 Some(1)）」。另有几句本来就是人话的（超时、回合进行中、目录不存在）。
 *
 * 这里只做一件事：认得出常见的那几种 git 原话，给出「为什么」「怎么办」两句；认不出的不编，
 * 原话照旧给人看。翻的是 git 自己的话（各语言环境下 git 的输出都是英文，不随界面语言变），
 * 所以按英文片段认；两句人话走 i18n。
 */

export interface GitFailure {
  /** 出了什么事：「新建分支失败」；本来就说人话的整句原样给。 */
  what: string;
  /** 为什么；认不出时是 null。 */
  why: string | null;
  /** 怎么办；认不出时是 null。 */
  how: string | null;
  /** git 的原话（技术信息）；没有时是 null。 */
  details: string | null;
}

/** 认 git 原话的片段 → 词表里 `gitBranch.fail.<键>` 的键。先写的先认。 */
const PATTERNS: ReadonlyArray<[RegExp, string]> = [
  [/would be overwritten by (?:checkout|switch|merge)|commit your changes or stash them/i, "dirtyTree"],
  [/already exists/i, "exists"],
  [/is not a valid branch name/i, "invalidName"],
  [/no tracking information|has no upstream branch|set up tracking information/i, "noUpstream"],
  [/divergent branches|how to reconcile/i, "diverged"],
  [/unmerged files|pulling is not possible/i, "unmerged"],
  [/permission denied \(publickey|authentication failed|could not read username|invalid username or password|access denied/i, "auth"],
  [/could not resolve host|failed to connect|connection timed out|network is unreachable|unable to access|early eof|rpc failed/i, "network"],
  [/index\.lock|another git process seems to be running/i, "locked"],
  [/not a git repository/i, "notRepo"],
  // 空仓库建工作树（v0.10.1 需求2）：要在「invalid reference → 认不出名字」前面认，不然会被归成那一种
  [/invalid reference: HEAD\b|does not have any commits yet/i, "emptyRepo"],
  [/invalid reference|is not a commit|couldn't find remote ref|remote branch .* not found/i, "notFound"],
];

/**
 * 把一句失败翻成三段。`t` 是取文案的函数（i18n 的 t）。
 * 结构是 `{ what, why, how, details }`：认得出的为什么 / 怎么办是对应的两句，git 原话在 details；
 * 认不出的只有 what 和 details；没有原话的（只有退出码，或者本来就是一句人话）整句给 what。
 */
export function explainGitFailure(message: string, t: (key: string) => string): GitFailure {
  // 只有「X失败：<原话>」这一种才拆：只有退出码的那句、本来就是人话的那几句，都不带冒号，整句原样给。
  const match = /^(.+?)失败：([\s\S]*)$/.exec(message.trim());
  if (!match) return { what: message.trim(), why: null, how: null, details: null };
  const what = match[1] + "失败";
  const raw = match[2].trim();
  const hit = PATTERNS.find(([pattern]) => pattern.test(raw));
  return {
    what,
    why: hit ? t(`gitBranch.fail.${hit[1]}.why`) : null,
    how: hit ? t(`gitBranch.fail.${hit[1]}.how`) : null,
    // 冒号后面没有原话时不画技术信息
    details: raw || null,
  };
}
