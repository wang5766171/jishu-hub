#!/usr/bin/env node
/**
 * 发版预检：git 工作区、分支形态、tag 冲突、提交数、tsc -b、产物新鲜度三方比对。
 * 为什么 tsc 必须跑 -b：根 tsconfig 是 solution 引用式，--noEmit 不检查任何项目会假绿。
 *
 * 用法（在仓库根目录执行）：
 *   node scripts/release-preflight.mjs [--skip-tsc] [--allow-dirty]
 *     --skip-tsc    跳过 tsc（推送/发布前必须补跑）
 *     --allow-dirty 工作区不干净降级为 WARN（确认改动确属废弃实验时用）
 * 退出码：0=预检通过（允许有 WARN）；1=存在 FAIL 硬阻断项。
 */
import { statSync, readFileSync, lstatSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';

const flags = new Set(process.argv.slice(2));
const hard = [];   // FAIL：硬阻断
const soft = [];   // WARN：需人工确认

const run = (cmd, args) => {
  try { return { ok: true, out: execFileSync(cmd, args, { encoding: 'utf8' }) }; }
  catch (e) { return { ok: false, out: (e.stdout ?? '') + (e.stderr ?? '') }; }
};

let pkgV = null;
try { pkgV = JSON.parse(readFileSync('package.json', 'utf8')).version; } catch { /* 下行报错退出 */ }
if (!pkgV) { console.error('ERROR: 读不到 package.json 的 version'); process.exit(1); }

console.log(`== 发版预检 v${pkgV} ==\n`);

// 1. 工作区干净
const dirty = run('git', ['status', '--porcelain']).out.split('\n').map(s => s.trim()).filter(Boolean);
if (dirty.length) {
  const msg = `工作区不干净（${dirty.length} 条，如 ${dirty.slice(0, 5).join(' | ')}${dirty.length > 5 ? ' …' : ''}）——先处理：是待提交的成品还是废弃实验`;
  (flags.has('--allow-dirty') ? soft : hard).push(msg);
} else {
  console.log(' OK   工作区干净');
}

// 2. 分支形态
const branch = run('git', ['branch', '--show-current']).out.trim();
if (/^feature\/v/.test(branch)) console.log(` OK   分支 ${branch}`);
else soft.push(`当前分支 ${branch || '（detached）'} 不是 feature/vX.Y.Z 形态，确认是否为发版分支`);

// 3. tag 冲突
const wantTag = 'v' + pkgV;
if (run('git', ['tag', '--points-at', 'HEAD']).out.includes(wantTag)) {
  soft.push(`tag ${wantTag} 已指向 HEAD——若是合版后复跑预检属正常，否则需人工裁决`);
} else if (run('git', ['rev-parse', '-q', '--verify', 'refs/tags/' + wantTag]).ok) {
  hard.push(`tag ${wantTag} 已存在于其他提交——重复发版？需人工裁决`);
}

// 4. 提交数（相对上一个不同版本号的 tag）
const tags = run('git', ['tag', '--sort=-v:refname']).out.trim().split('\n').filter(Boolean);
const prevTag = tags.find(t => t !== wantTag);
if (prevTag) {
  const n = run('git', ['rev-list', '--count', `${prevTag}..HEAD`]).out.trim();
  console.log(` OK   ${prevTag}..HEAD 提交数：${n}`);
} else {
  soft.push('找不到上一版本 tag，无法统计提交数');
}

// 5. tsc -b
if (flags.has('--skip-tsc')) {
  soft.push('已跳过 tsc -b（--skip-tsc）——推送/发布前必须补跑');
} else {
  console.log('\n-- tsc -b --');
  const r = spawnSync(process.execPath, ['./node_modules/typescript/bin/tsc', '-b'], { stdio: 'inherit', timeout: 300000 });
  if (r.status === 0) console.log(' OK   tsc -b 通过');
  else hard.push(`tsc -b 退出码 ${r.status ?? '异常终止'}——阻断，修复后再继续`);
}

// 6. 产物新鲜度：产物构建时间 vs 最后提交时间 vs 工作区 mtime
const artifact = `src-tauri/target/release/bundle/nsis/Jishu Hub_${pkgV}_x64-setup.exe`;
console.log('\n-- 产物新鲜度三方比对 --');
let artStat = null;
try { artStat = statSync(artifact); } catch { /* 缺产物 */ }
if (!artStat) {
  soft.push(`产物不存在：${artifact} → 需构建（npm run build）`);
} else {
  const lastCommitIso = run('git', ['log', '-1', '--format=%cI']).out.trim();
  const commitMs = Date.parse(lastCommitIso);
  const artMs = artStat.mtimeMs;
  console.log(`      产物 mtime：${new Date(artMs).toLocaleString()}  大小 ${(artStat.size / 1048576).toFixed(1)} MB`);
  console.log(`      最后提交：  ${new Date(commitMs).toLocaleString()}`);
  if (artMs >= commitMs) {
    // lstat 不跟随符号链接（git 索引里 docs 是历史符号链接条目，stat 会拿到目录 mtime 造成误报）；
    // 内容与 HEAD 一致的文件跳过（mtime 新但内容没变，重建产物不会有任何不同）。
    const newer = [];
    for (const f of run('git', ['ls-files']).out.split('\n').filter(Boolean)) {
      let s; try { s = lstatSync(f); } catch { continue; }
      if (s.mtimeMs <= artMs) continue;
      if (run('git', ['diff', '--quiet', 'HEAD', '--', f]).ok) continue;
      newer.push(f);
    }
    for (const f of run('git', ['ls-files', '--others', '--exclude-standard']).out.split('\n').filter(Boolean)) {
      let s; try { s = lstatSync(f); } catch { continue; }
      if (s.mtimeMs > artMs) newer.push(f + '（未跟踪）');
    }
    if (newer.length === 0) console.log(' OK   构建晚于最后提交且无更新源码 → 产物有效，免重建（「构建后批量提交」模式）');
    else soft.push(`构建后有 ${newer.length} 个源码文件更新过（最新：${newer.slice(0, 3).join('、')}${newer.length > 3 ? ' …' : ''}）→ 需重建`);
  } else {
    const gapH = (commitMs - artMs) / 3600000;
    if (gapH > 1) soft.push(`构建早于最后提交 ${gapH.toFixed(1)} 小时（>1h）→ 无法确认构建含该提交，需重建`);
    else soft.push(`构建早于最后提交 ${Math.round(gapH * 60)} 分钟 → 保守起见建议重建`);
  }
}

console.log('\n== 汇总 ==');
for (const m of soft) console.log('WARN  ' + m);
for (const m of hard) console.log('FAIL  ' + m);
if (hard.length) { console.log('\n预检未通过（FAIL 为硬阻断，WARN 需人工确认）。'); process.exit(1); }
console.log(`\n预检通过${soft.length ? `（${soft.length} 项 WARN 需人工确认）` : '。'}`);
