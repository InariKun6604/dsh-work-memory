/**
 * 闭环烟测。不装插件也能跑：mock 一个 ctx，把六个工具全走一遍。
 * 跑法：ELECTRON_RUN_AS_NODE=1 "<DeepSeek Harness.exe>" tests/smoke.mjs
 */

import { mkdtemp, rm, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { apply } from '../index.js';

const ok = [];
const bad = [];
function check(name, cond, detail) {
  if (cond) ok.push(name);
  else bad.push(name + (detail ? '  →  ' + JSON.stringify(detail) : ''));
}

const dir = await mkdtemp(path.join(tmpdir(), 'wm-smoke-'));

// ── mock ctx ──────────────────────────────────────────
const registered = new Map();
const ctx = {
  tools: {
    register(t) {
      registered.set(t.name, t);
      return () => registered.delete(t.name);
    },
  },
};

const dispose = apply(ctx, { dir });

// ── 1. 注册 ───────────────────────────────────────────
const want = ['wmem_note', 'wmem_recall', 'wmem_triage', 'wmem_promote', 'wmem_forget', 'wmem_stat', 'wmem_help'];
check('七个工具都注册上了', want.every((n) => registered.has(n)), [...registered.keys()]);

const T = (n) => registered.get(n);

// ── 2. 记 ─────────────────────────────────────────────
const a = await T('wmem_note').execute({ content: '客户 A 的后台用的是若依 v4.7，菜单权限走 sys_menu', project: '客户A-后台', tag: 'api' });
const b = await T('wmem_note').execute({ content: '这个客户的导出功能超过 5000 行就超时，要改成分批', project: '客户A-后台', tag: 'pitfall' });
const c = await T('wmem_note').execute({ content: '客户 B 的报价压到 8000，接了', project: '客户B-小程序', tag: 'business' });
check('note 返回 id', !!(a.ok && a.id), a);
check('三条都写了', (await T('wmem_stat').execute()).working === 3);

// ── 3. 查 ─────────────────────────────────────────────
const r1 = await T('wmem_recall').execute({ query: '导出 超时' });
check('recall 按关键词命中', r1.count >= 1 && r1.items.some((x) => x.content.includes('5000 行')), r1);

const r2 = await T('wmem_recall').execute({ project: '客户B-小程序' });
check('recall 按 project 过滤', r2.count === 1 && r2.items[0].content.includes('8000'), r2);

const r3 = await T('wmem_recall').execute({ query: '完全不存在的词xyz' });
check('查不到时 count=0 不崩', r3.ok === true && r3.count === 0, r3);

// ── 4. 捞到就刷新最后活动（验产出）────────────────────
//    r1 命中的是 b（含"导出""超时"），不是 a —— 第一版这里拿 a 去查，是测试写错了对象
const touched = JSON.parse((await readFile(path.join(dir, 'working.jsonl'), 'utf8')).split('\n').filter(Boolean).find((l) => l.includes(b.id)));
check('recall 之后 hits 被加了一次', touched.hits === 1, { hits: touched.hits });
check('recall 之后 last_touch 变了', touched.last_touch !== touched.at, { at: touched.at, touch: touched.last_touch });
const untouched = JSON.parse((await readFile(path.join(dir, 'working.jsonl'), 'utf8')).split('\n').filter(Boolean).find((l) => l.includes(a.id)));
check('没被捞到的那条不动', untouched.hits === undefined && untouched.last_touch === untouched.at, untouched);

// ── 5. 挑 ─────────────────────────────────────────────
const t1 = await T('wmem_triage').execute({});
check('triage 给出全部流水', t1.count === 3 && t1.total_working === 3, t1);
check('刚写的都不 stale', t1.stale === 0, { stale: t1.stale });

const t2 = await T('wmem_triage').execute({ idle_days: 0 });
check('idle_days=0 时全算 stale', t2.items.every((x) => x.stale), t2.items.map((x) => x.stale));

// ── 6. 提 ─────────────────────────────────────────────
const p1 = await T('wmem_promote').execute({ id: b.id, content: '客户A的导出超过 5000 行必超时，得改成分批拉' });
check('promote 成功', p1.ok === true && !!p1.id, p1);
check('重写过就 rewritten=true', p1.rewritten === true, p1);
check('重写过不带 warn', !p1.warn, p1);

const p2 = await T('wmem_promote').execute({ id: a.id, content: '客户 A 的后台用的是若依 v4.7，菜单权限走 sys_menu' });
check('照抄原文带 warn', typeof p2.warn === 'string', p2);

const p3 = await T('wmem_promote').execute({ id: 'nope', content: 'x' });
check('提拔不存在的 id 返回 ok:false', p3.ok === false, p3);

// 提拔之后 longterm 有、working 留痕不删
const stat1 = await T('wmem_stat').execute();
check('longterm 现在 2 条', stat1.longterm === 2, stat1);
check('working 还是 3 条（提拔不删原件）', stat1.working === 3, stat1);
check('promoted 计数 2', stat1.promoted === 2, stat1);

// 长期那侧的内容确实是重写过的
const lt = (await readFile(path.join(dir, 'longterm.jsonl'), 'utf8')).split('\n').filter(Boolean).map((l) => JSON.parse(l));
check('长期里存的是重写后那句话', lt.some((x) => x.content === '客户A的导出超过 5000 行必超时，得改成分批拉'), lt.map((x) => x.content));
check('长期带 promoted_from', lt.every((x) => x.promoted_from), lt);

// recall 两种都捞，长期排前面
const r4 = await T('wmem_recall').execute({ query: '导出' });
check('recall 长期排前面', r4.items[0].kind === 'longterm', r4.items.map((x) => x.kind));

// ── 7. 作废 ───────────────────────────────────────────
const f1 = await T('wmem_forget').execute({ id: c.id });
check('forget 成功', f1.ok === true && f1.kind === 'working', f1);
const stat2 = await T('wmem_stat').execute();
check('作废不删，dead 计 1', stat2.dead === 1 && stat2.working === 3, stat2);

// ── 8. stat 的其他字段 ────────────────────────────────
check('stat 有 projects 分桶', stat2.projects['客户A-后台'] >= 2, stat2.projects);
check('stat 有 bytes > 0', stat2.bytes > 0, stat2.bytes);
check('stat 有 last_activity', typeof stat2.last_activity === 'string' && stat2.last_activity !== '还没有记录', stat2.last_activity);

// ── 9. 坏数据不拖累整份 ───────────────────────────────
const { appendFile } = await import('node:fs/promises');
await appendFile(path.join(dir, 'working.jsonl'), '{ 这不是 json\n', 'utf8');
const stat3 = await T('wmem_stat').execute();
check('坏掉一行只丢那一行', stat3.working === 3, stat3.working);

// ── 9.5 渐进式披露的那一层 ────────────────────────────
const H = T('wmem_help');
const h1 = await H.execute({});
check('help 无参列出全部主题', h1.ok === true && h1.topics.length === 7, h1);
check('help 主题含 scale/tags/storage', ['scale', 'tags', 'storage'].every((t) => h1.topics.includes(t)), h1.topics);

const h2 = await H.execute({ topic: 'scale' });
check('help scale 给的就是那条判据', h2.ok === true && h2.text.includes('下次接同类活'), h2);

const h3 = await H.execute({ topic: 'tags' });
check('help tags 列出六类（含 no-go）', h3.ok === true && h3.text.includes('no-go'), h3);

const h4 = await H.execute({ topic: '不存在的主题' });
check('help 未知主题 ok:false 但仍给主题表', h4.ok === false && Array.isArray(h4.topics) && h4.topics.length === 7, h4);

// ── 10. 卸载 ──────────────────────────────────────────
dispose();
check('dispose 之后工具都撤了', registered.size === 0, [...registered.keys()]);

// ── 结果 ──────────────────────────────────────────────
await rm(dir, { recursive: true, force: true });

console.log('通过 ' + ok.length + ' / ' + (ok.length + bad.length));
for (const b of bad) console.log('  ✗ ' + b);
if (bad.length) process.exitCode = 1;
