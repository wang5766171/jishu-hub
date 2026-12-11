#!/usr/bin/env node
/**
 * 创建 Gitee release。
 * 为什么不用 curl：中文正文用 curl -d 会乱码，必须 URLSearchParams 编码后发送。
 * 令牌只显示长度、绝不回显。
 *
 * 用法（在仓库根目录执行）：
 *   node scripts/create-gitee-release.mjs <token> <tag> <notes文件路径> [--title <名称>] [--dry-run]
 *     --dry-run 只做本地自检（参数齐全、notes 首个一级标题存在），不发送请求。
 * 输出：token_len / HTTP= / RELEASE_ID= / BODY_OK= / TITLE_OK=；成功期望 HTTP=201 且 BODY_OK=true、TITLE_OK=true。
 * 退出码：0=创建成功（或 dry-run 自检通过）；1=notes 读不到、创建失败或回读校验未过；2=用法错误或标题非法。
 * 需要 node >= 18（使用内置 fetch）。
 */
import { readFileSync } from 'node:fs';

const REPO = 'wangzwa/jishu-hub';
const args = process.argv.slice(2);
const dry = args.includes('--dry-run');
// --title 必须显式解析：写成 args[indexOf('--title') + 1] 的话，没传 --title 时 indexOf 是 -1，
// 会取到 args[0]——令牌本身被当成标题发到公开页面。
const titleIdx = args.indexOf('--title');
// 显式给了 --title 却没跟值（后面是另一个选项或什么都没有）= 用法错误，直接报错（不静默回退成 tag）
const titleValue = titleIdx >= 0 ? args[titleIdx + 1] : undefined;
if (titleIdx >= 0 && (!titleValue || titleValue.startsWith('--'))) {
  console.error('ERROR: --title 后面缺少标题值');
  process.exit(2);
}
const explicitTitle = titleValue;
const pos = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--dry-run') continue;
  if (args[i] === '--title') { i++; continue; }
  pos.push(args[i]);
}
const [token, tag, notesPath, ...extra] = pos;
if (!token || !tag || !notesPath || extra.length) {
  console.error('用法: node scripts/create-gitee-release.mjs <token> <tag> <notes文件路径> [--title <名称>] [--dry-run]');
  process.exit(2);
}

let notes;
try { notes = readFileSync(notesPath, 'utf8'); }
catch { console.error('ERROR: 读不到 notes 文件 ' + notesPath); process.exit(1); }

const firstHeading = notes.split(/\r?\n/).map(l => l.trim()).find(l => l.startsWith('# ')) ?? '';
console.log(`token_len=${token.length}${dry ? '（dry-run）' : ''}`);
if (!firstHeading) console.log('WARN  notes 缺少一级标题（应为「# vX.Y.Z 更新内容」），BODY_OK 校验将失效');

// 标题缺省 = tag；任何情况下都不得等于令牌
const title = explicitTitle || tag;
if (!title || title === token || token.includes(title)) {
  console.error('ERROR: 标题非法（为空或与令牌相同/是令牌的子串）——已中止，未发送请求');
  process.exit(2);
}

const body = new URLSearchParams({
  access_token: token,
  tag_name: tag,
  name: title,
  target_commitish: 'master',
  body: notes,
}).toString();

if (dry) {
  console.log('HTTP=DRY-RUN');
  console.log('RELEASE_ID=（未发送）');
  console.log(`BODY_OK=${firstHeading ? '（本地自检通过：首标题存在；发送后按响应正文校验）' : 'MISSING'}`);
  console.log(`payload_len=${body.length}`);
  process.exit(firstHeading ? 0 : 1);
}

const res = await fetch(`https://gitee.com/api/v5/repos/${REPO}/releases`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
  body,
});
console.log(`HTTP=${res.status}`);
const json = await res.json().catch(() => null);
if (res.status !== 201 || !json?.id) {
  console.error('创建失败：' + JSON.stringify(json).slice(0, 500));
  process.exit(1);
}
console.log(`RELEASE_ID=${json.id}`);
const bodyOk = typeof json.body === 'string' && !!firstHeading && json.body.includes(firstHeading);
// 标题回读校验：平台返回的标题必须等于发出的标题（防乱码 / 防发错字段）
const titleOk = json.name === title;
console.log(`BODY_OK=${bodyOk}`);
console.log(`TITLE_OK=${titleOk}`);
if (!bodyOk) console.error('注意：release 已创建但正文校验未过——人工打开 Gitee 页面核对中文是否乱码');
const ok = bodyOk && titleOk;
if (!titleOk) console.error('注意：release 已创建但标题与预期不符——立即核对 Gitee 页面标题，必要时 PATCH 修正');
// 缓冲 300ms 再退出：node24/Windows 下 fetch 连接句柄与进程退出竞态会触发 libuv 断言噪音（输出已全部打印，不影响结果）
await new Promise(r => setTimeout(r, 300));
process.exit(ok ? 0 : 1);
