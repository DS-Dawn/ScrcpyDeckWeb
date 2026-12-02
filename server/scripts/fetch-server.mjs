#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const version = process.env.SCRCPY_SERVER_VERSION || '3.3.4';
const force = process.argv.includes('--force');
const binDir = path.resolve(__dirname, '..', 'bin');
const destination = path.join(binDir, `scrcpy-server-v${version}.jar`);
const expectedSha256 = version === '3.3.4'
  ? '8588238c9a5a00aa542906b6ec7e6d5541d9ffb9b5d0f6e1bc0e365e2303079e'
  : null;

if (fs.existsSync(destination) && !force) {
  console.log(`已存在 ${destination}`);
  console.log('如需重新下载，请运行：npm run fetch-server -- --force');
  process.exit(0);
}

fs.mkdirSync(binDir, { recursive: true });
const upstream = `https://github.com/Genymobile/scrcpy/releases/download/v${version}/scrcpy-server-v${version}`;
const candidates = [upstream, `https://ghproxy.net/${upstream}`];

async function download(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 45_000);
  try {
    const response = await fetch(url, {
      signal: controller.signal,
      headers: { 'User-Agent': 'web-scrcpy-console' },
      redirect: 'follow',
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const arrayBuffer = await response.arrayBuffer();
    if (arrayBuffer.byteLength < 10_000) throw new Error('下载内容不是 scrcpy-server jar');
    return Buffer.from(arrayBuffer);
  } finally {
    clearTimeout(timer);
  }
}

let lastError = null;
for (const url of candidates) {
  try {
    console.log(`下载 ${url}`);
    const buffer = await download(url);
    const hash = crypto.createHash('sha256').update(buffer).digest('hex');
    if (expectedSha256 && hash !== expectedSha256) {
      throw new Error(`SHA-256 不匹配：${hash}`);
    }
    const temporary = `${destination}.download`;
    fs.writeFileSync(temporary, buffer);
    fs.renameSync(temporary, destination);
    console.log(`已保存 ${destination}`);
    console.log(`大小 ${buffer.length} bytes  SHA-256 ${hash}`);
    process.exit(0);
  } catch (error) {
    lastError = error;
    console.warn(`下载失败：${error.message}`);
  }
}

console.error(`\n无法下载 scrcpy-server。最后一个错误：${lastError?.message}`);
console.error(`请手动从 ${upstream} 下载，并保存为 ${destination}`);
process.exit(1);
