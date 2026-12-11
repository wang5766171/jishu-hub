#!/usr/bin/env node
/**
 * 版本号 6 处核验：package.json、package-lock.json 的两处 "version" 行、
 * src-tauri/Cargo.toml、src-tauri/Cargo.lock、src-tauri/tauri.conf.json。
 * 为什么逐处硬核验：package-lock.json 的两处几乎每版漏改，Cargo.toml / Cargo.lock 也漏过。
 *
 * 用法（在仓库根目录执行）：
 *   node scripts/check-version.mjs               # 以 package.json 的 version 为期望值，核验全部 6 处
 *   node scripts/check-version.mjs --fix 0.10.1  # 核验，并把 package-lock.json 的两处补齐为 0.10.1
 *                                                # （只自动补 package-lock——历史上只有它漏得最勤；其余文件缺漏人工改）
 * 退出码：0=全部一致；1=存在不一致或读取失败。
 *
 * 附：DEVELOP_READ.MD 里若还能搜到上一正式版的版本号，会打一行 WARN（有版本追踪句就回归更新，没有则忽略，不影响退出码）。
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

const argv = process.argv.slice(2);
const fixIdx = argv.indexOf('--fix');
const fixVersion = fixIdx !== -1 ? argv[fixIdx + 1] : undefined;

function fail(msg) { console.error('ERROR: ' + msg); process.exit(1); }

let pkg = null;
try { pkg = JSON.parse(readFileSync('package.json', 'utf8')); } catch { /* 记入结果行 */ }
let expected = fixVersion || pkg?.version;
if (!expected || !/^\d+\.\d+\.\d+$/.test(expected)) {
  fail('无法确定期望版本号（package.json 的 version 字段，或 --fix <版本> 参数）');
}

const rows = [];
const add = (loc, value) => rows.push({ loc, value, ok: value === expected });

add('package.json version', pkg?.version ?? null);

// package-lock.json：结构上第 1、2 处 "version": 行即行3/行9（根字段 + packages[""] 块），
// 按结构定位而非写死行号，行号漂移也能对上报告里的实际行号。
let lockLines = null;
let lockVersionLineNos = [];
try {
  lockLines = readFileSync('package-lock.json', 'utf8').split('\n');
  lockLines.forEach((l, i) => {
    if (/^\s*"version":\s*"/.test(l) && lockVersionLineNos.length < 2) lockVersionLineNos.push(i);
  });
  for (const i of lockVersionLineNos) {
    const m = lockLines[i].match(/"version":\s*"([^"]+)"/);
    add(`package-lock.json 行${i + 1}`, m ? m[1] : null);
  }
} catch {
  add('package-lock.json', null);
}

const tryRead = (path, fn) => {
  try { return fn(readFileSync(path, 'utf8')); } catch { return null; }
};

add('src-tauri/Cargo.toml [package] version',
  tryRead('src-tauri/Cargo.toml', c => c.match(/^version\s*=\s*"([^"]+)"/m)?.[1] ?? null));

add('src-tauri/Cargo.lock jishu-hub version',
  tryRead('src-tauri/Cargo.lock', c => c.match(/name\s*=\s*"jishu-hub"\s*\r?\nversion\s*=\s*"([^"]+)"/)?.[1] ?? null));

add('src-tauri/tauri.conf.json version',
  tryRead('src-tauri/tauri.conf.json', c => {
    const j = JSON.parse(c);
    return j.version ?? j.package?.version ?? null;
  }));

console.log(`期望版本：${expected}\n`);
let bad = 0;
for (const r of rows) {
  const mark = r.value === null ? 'MISS' : (r.ok ? ' OK ' : 'FAIL');
  console.log(`${mark}  ${r.loc}: ${r.value ?? '（读取失败）'}`);
  if (!r.ok) bad++;
}

// DEVELOP_READ.MD 版本追踪句检查：仍含上一正式版版本号时提示回归（无追踪句则忽略）
try {
  const tags = execFileSync('git', ['tag', '--sort=-v:refname'], { encoding: 'utf8' })
    .trim().split(/\r?\n/).filter(Boolean);
  const prevTag = tags.find(t => t !== 'v' + expected);
  if (prevTag && tryRead('DEVELOP_READ.MD', c => c.includes(prevTag.replace(/^v/, '')))) {
    console.log(`\nWARN  DEVELOP_READ.MD 仍含上一版本号 ${prevTag.replace(/^v/, '')}——若有版本追踪句需回归更新（无则忽略）`);
  }
} catch { /* 无 git 或无该文件时跳过 */ }

if (fixVersion) {
  const badLock = rows.filter(r => !r.ok && r.loc.startsWith('package-lock.json'));
  if (lockLines && badLock.length) {
    for (const i of lockVersionLineNos) {
      lockLines[i] = lockLines[i].replace(/"version":\s*"[^"]*"/, `"version": "${fixVersion}"`);
    }
    writeFileSync('package-lock.json', lockLines.join('\n'), 'utf8');
    console.log(`\n已补齐 ${badLock.map(r => r.loc).join('、')} → ${fixVersion}`);
    console.log(`提交（按当前 agent 前缀规范）：`);
    console.log(`  git add package-lock.json && git commit -m "<agent>: chore(release): 发布版本 ${fixVersion} —— package-lock.json 版本号补齐"`);
  }
}

const badAfter = rows.filter(r => !r.ok && !(fixVersion && r.loc.startsWith('package-lock.json'))).length;
console.log(badAfter === 0
  ? '\n版本号 6 处一致。'
  : `\n仍有 ${badAfter} 处不一致（package-lock 之外需人工修改${fixVersion ? '' : '；package-lock 可用 --fix <版本> 自动补齐' }）`);
process.exit(bad === 0 ? 0 : 1);
