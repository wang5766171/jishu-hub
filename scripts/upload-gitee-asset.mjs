#!/usr/bin/env node
/**
 * 上传 Gitee release 附件。
 * 为什么不用 curl：产物路径含空格（Jishu Hub_X.Y.Z_x64-setup.exe），curl -F 的引号转义易错；
 * node FormData/Blob 上传二进制同样安全，且自带 size 字节级比对。令牌只显示长度、绝不回显。
 *
 * 用法（在仓库根目录执行）：
 *   node scripts/upload-gitee-asset.mjs <token> <releaseId> <文件路径> [--dry-run]
 *     --dry-run 只做本地自检（读文件、校验参数），不发送请求。
 * 输出：token_len / HTTP= / LOCAL_SIZE / REMOTE_SIZE / SIZE_OK；成功期望 HTTP=201 且 SIZE_OK=true。
 * 退出码：0=上传成功（或 dry-run 自检通过）；1=读不到文件或上传/比对失败；2=用法错误。
 * 需要 node >= 18（使用内置 fetch/FormData/Blob）。
 */
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';

const REPO = 'wangzwa/jishu-hub';
const args = process.argv.slice(2);
const dry = args.includes('--dry-run');
const [token, releaseId, file, ...extra] = args.filter(a => a !== '--dry-run');
if (!token || !releaseId || !file || extra.length) {
  console.error('用法: node scripts/upload-gitee-asset.mjs <token> <releaseId> <文件路径> [--dry-run]');
  process.exit(2);
}

let buf;
try { buf = readFileSync(file); }
catch { console.error('ERROR: 读不到文件 ' + file); process.exit(1); }
const localSize = buf.length;
console.log(`token_len=${token.length}${dry ? '（dry-run）' : ''}`);

const url = `https://gitee.com/api/v5/repos/${REPO}/releases/${releaseId}/attach_files`;
if (dry) {
  console.log('HTTP=DRY-RUN');
  console.log(`file=${basename(file)}  LOCAL_SIZE=${localSize}  REMOTE_SIZE=（未发送）`);
  process.exit(0);
}

const form = new FormData();
form.append('access_token', token);
form.append('file', new Blob([buf]), basename(file));
const res = await fetch(url, { method: 'POST', body: form });
console.log(`HTTP=${res.status}`);
const json = await res.json().catch(() => null);
const remote = Array.isArray(json) ? json[0]?.size : json?.size;
console.log(`LOCAL_SIZE=${localSize}  REMOTE_SIZE=${remote ?? '（响应无 size 字段）'}  SIZE_OK=${remote === localSize}`);
// 缓冲 300ms 再退出：node24/Windows 下 fetch 连接句柄与进程退出竞态会触发 libuv 断言噪音（输出已全部打印，不影响结果）
await new Promise(r => setTimeout(r, 300));
process.exit(res.status === 201 && remote === localSize ? 0 : 1);
