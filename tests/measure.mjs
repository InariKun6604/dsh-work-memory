/**
 * 量工具定义的体积。工具定义每轮都进系统提示，所以这个数就是每轮的成本。
 * 跑法：ELECTRON_RUN_AS_NODE=1 "<DeepSeek Harness.exe>" tests/measure.mjs
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const { apply } = await import('../index.js');

const registered = new Map();
const ctx = { tools: { register(t) { registered.set(t.name, t); return () => registered.delete(t.name); } } };
const dir = await mkdtemp(path.join(tmpdir(), 'wm-measure-'));
const dispose = apply(ctx, { dir });

let descChars = 0;
let paramChars = 0;
const rows = [];

for (const [name, t] of registered) {
  const d = String(t.description || '').length;
  let p = 0;
  for (const [k, v] of Object.entries(t.parameters || {})) {
    p += k.length + String(v.description || '').length + String(v.type || '').length;
  }
  descChars += d;
  paramChars += p;
  rows.push({ name, desc: d, param: p, total: d + p });
}

rows.sort((a, b) => b.total - a.total);

// 中文字符按 1 个算，但模型那边 token 通常按 1.5~2 字/token 估；这里只报字符数，不猜 token
console.log('工具数: ' + registered.size);
console.log('');
console.log('名称'.padEnd(16) + 'description'.padEnd(14) + 'parameters'.padEnd(12) + '合计');
for (const r of rows) {
  console.log(r.name.padEnd(16) + String(r.desc).padEnd(14) + String(r.param).padEnd(12) + r.total);
}
console.log('');
console.log('description 合计: ' + descChars + ' 字符');
console.log('parameters  合计: ' + paramChars + ' 字符');
console.log('总计: ' + (descChars + paramChars) + ' 字符');

dispose();
await rm(dir, { recursive: true, force: true });
