/**
 * dsh-work-memory — 给干活用的记忆。
 *
 * 两条线：
 *   working  —— 说过就写的流水，会淡忘；
 *   longterm —— 从流水里挑出来的，不会自己消失。
 *
 * 这一层插件只做「记、查、挑、提」，**不判断什么算一件事的结束**。
 * 什么时候该理一遍，由使用者和自己的 agent 商量。
 *
 * 存储是两份 JSONL，人可读、零依赖、坏了能手改。
 */

import { appendFile, readFile, writeFile, rename, mkdir, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

export const inject = ['tools'];

/* ── 常量 ─────────────────────────────────────────────── */

/**
 * 渐进式披露：详细说明放这儿，由 wmem_help 按需取。
 *
 * 为什么不写进工具定义：工具定义每一轮都进系统提示，是**每轮**的成本；
 * 这段字只在有人真的要看的时候才出现。同一个字放在两个地方，
 * 一个要付 N 轮的钱，一个只付一次。
 */
const HELP = {
  scale: [
    '判断一条流水该不该留，只有一条标准：',
    '',
    '    **下次接同类活，这条会不会让我快一点？**',
    '',
    '会 → wmem_promote。不会 → 让它凉着。',
    '',
    '这一条同时管两种活：',
    '- 零活：「下次接同类的活」——客户换了、需求一样，手艺还在',
    '- 长期项目：「下次改这里」——判据不变，只是活活得更久',
    '',
    '一个判据该不该信，看它换个场景还成不成立。这条成立。',
  ].join('\n'),

  tags: [
    '六类，写在 tag 上：',
    '- handcraft 手艺：怎么做的、用什么方案、踩过什么坑',
    '- commitment 约定：谁答应谁什么、什么时候交',
    '- pitfall 踩坑：会炸的地方、试过不行的路',
    '- api 接口：函数名、签名、版本、依赖',
    '- no-go 禁区：哪里不能动、动了会怎样   ← 最值钱的一类',
    '- business 商务：报价、谁介绍的、付款习惯',
    '',
    '不给也行，只是以后按类捞不到。',
  ].join('\n'),

  note: [
    '记之前问自己两件事：',
    '1. 这句话下周还看得懂吗？看不懂就补上名字、路径、数字。',
    '2. 这条是「他说了什么」还是「我知道了什么」？流水两种都收，但后者才容易被提拔。',
    '',
    '同一天同义的话别重复记——流水廉价，但重复的流水会把检索冲淡。',
  ].join('\n'),

  recall: [
    '捞的时候：',
    '- 关键词空格分隔，多个词命中越多排越前',
    '- 中文不分词，靠子串匹配——所以记的时候带具体名字很重要',
    '- 被捞到的流水会刷新「最后活动」，也就是用得着的不会淡忘',
    '- 长期永远排在流水前面',
    '',
    '捞不到就是没有。别把「搜不到」当成「没记过」。',
  ].join('\n'),

  triage: [
    '挑的时候：',
    '- 默认把凉了的（21 天没动静）排前面——那些是最快忘掉的',
    '- idle_days 可以调紧，0 表示全部算凉',
    '- only_stale: true 只给凉了的',
    '',
    '**什么时候挑，插件不管。** 什么算一件事干完了是个人的判断，',
    '系统猜不准，猜错比不做更烦。',
    '常见用法：一个活交出去的时候挑一次。没有固定周期。',
  ].join('\n'),

  promote: [
    '提拔的时候必须重写。',
    '',
    '流水记的是「他说了什么」，长期要的是「我知道了什么」。',
    '照抄一遍等于没挑——会提醒你（返回带 warn），但不拦。',
    '',
    '重写的判据：**不带上下文也读得懂，将来还能拿来用。**',
    '',
    '原句：客户说那个导出太慢了，等了快一分钟还没出来',
    '重写：客户A的导出超过 5000 行必超时，改成分批拉',
    '',
    '提拔不删原件。流水还在，想看当时到底怎么说的，翻得到。',
  ].join('\n'),

  storage: [
    '默认 ~/.dsh/work-memory/：',
    '',
    '    working.jsonl    流水',
    '    longterm.jsonl   长期',
    '',
    '纯 JSONL，一行一条。人可读，坏了能手改，单行坏了只丢那一行。',
    '备份就是复制这两个文件。',
    '',
    '换地方：环境变量 DSH_WORK_MEMORY_DIR，或插件配置里的 dir。',
  ].join('\n'),
};

// working 多久没动静就算「凉了」。按最后活动算，不按创建时间。
const DEFAULT_IDLE_DAYS = 21;
// triage 一次最多给多少条候选
const DEFAULT_TRIAGE_LIMIT = 40;

/* ── 存储 ─────────────────────────────────────────────── */

function dataDir(config) {
  const fromEnv = (process.env.DSH_WORK_MEMORY_DIR || '').trim();
  if (fromEnv) return fromEnv;
  const fromConfig = (config && typeof config.dir === 'string' ? config.dir : '').trim();
  if (fromConfig) return fromConfig.replace(/^~/, homedir());
  return path.join(homedir(), '.dsh', 'work-memory');
}

const nowIso = () => new Date().toISOString();

function newId() {
  return crypto.randomBytes(6).toString('hex');
}

async function readJsonl(file) {
  if (!existsSync(file)) return [];
  const raw = await readFile(file, 'utf8');
  const out = [];
  for (const line of raw.split('\n')) {
    const t = line.trim();
    if (!t) continue;
    try {
      const v = JSON.parse(t);
      if (v && typeof v === 'object' && v.id) out.push(v);
    } catch {
      // 单行坏了不拖累整份；这是人可读格式的代价，也是它的好处：手改坏一行只丢一行
    }
  }
  return out;
}

async function appendJsonl(file, obj) {
  await mkdir(path.dirname(file), { recursive: true });
  await appendFile(file, JSON.stringify(obj) + '\n', 'utf8');
}

async function rewriteJsonl(file, rows) {
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp-' + process.pid;
  await writeFile(tmp, rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : ''), 'utf8');
  await rename(tmp, file);
}

function store(dir) {
  return {
    working: path.join(dir, 'working.jsonl'),
    longterm: path.join(dir, 'longterm.jsonl'),
  };
}

/* ── 检索 ─────────────────────────────────────────────── */

/**
 * 中文不分词，用子串匹配 + 多词 OR。
 * 命中越多排越前；同分按最近活动排。
 */
function score(content, terms) {
  const s = content.toLowerCase();
  let hit = 0;
  for (const t of terms) if (t && s.includes(t)) hit += 1;
  return hit;
}

function tokenize(query) {
  return String(query || '')
    .toLowerCase()
    .split(/[\s,，、;；]+/)
    .map((t) => t.trim())
    .filter(Boolean);
}

function ago(iso, nowMs) {
  const t = Date.parse(iso || '') || 0;
  if (!t) return { days: Infinity, text: '时间不明' };
  const days = (nowMs - t) / 86400000;
  return { days, text: days < 1 ? '今天' : days < 2 ? '昨天' : Math.round(days) + ' 天前' };
}

function brief(row, nowMs) {
  const a = ago(row.last_touch || row.at, nowMs);
  return {
    id: row.id,
    kind: row.kind,
    tag: row.tag || null,
    project: row.project || null,
    content: row.content,
    at: row.at,
    last_touch: row.last_touch || row.at,
    idle_days: Number.isFinite(a.days) ? Math.round(a.days) : null,
    ago: a.text,
  };
}

/* ── 工具定义 ─────────────────────────────────────────── */

function textOut() {
  return {
    schema: { type: 'json' },
    render: (_a, v) => [{ type: 'text', text: typeof v === 'string' ? v : JSON.stringify(v, null, 2) }],
  };
}

function buildTools(ctx, config) {
  const cfg = () => config || {};
  const dir = () => dataDir(cfg());
  const files = () => store(dir());

  /* 1. 记 */

  const note = {
    name: 'wmem_note',
    description: '往流水里记一条。细节：wmem_help note',
    parameters: {
      content: { type: 'string', required: true, description: '一句话说清，带具体名字/路径/数字' },
      project: { type: 'string', description: '哪个活/客户，同一个活用同一个写法' },
      tag: { type: 'string', description: '分类，取值见 wmem_help tags' },
    },
    output: textOut(),
    async execute(args) {
      const content = String(args?.content || '').trim();
      if (!content) return { ok: false, reason: 'content 是空的' };
      const at = nowIso();
      const row = {
        id: newId(),
        kind: 'working',
        content,
        project: (args?.project || '').trim() || null,
        tag: (args?.tag || '').trim() || null,
        at,
        last_touch: at,
      };
      await appendJsonl(files().working, row);
      return { ok: true, id: row.id, at };
    },
  };

  /* 2. 查 */

  const recall = {
    name: 'wmem_recall',
    description: '按关键词/活的名字捞记忆，长期排前面。细节：wmem_help recall',
    parameters: {
      query: { type: 'string', description: '关键词，空格分隔多个' },
      project: { type: 'string' },
      tag: { type: 'string' },
      kind: { type: 'string', description: 'working | longterm' },
      limit: { type: 'integer', description: '默认 8' },
    },
    output: textOut(),
    async execute(args) {
      const nowMs = Date.now();
      const limit = Math.max(1, Math.min(50, Number(args?.limit) || 8));
      const wanted = String(args?.kind || '').trim();
      const terms = tokenize(args?.query);
      const project = (args?.project || '').trim();
      const tag = (args?.tag || '').trim();

      const f = files();
      let rows = [];
      if (wanted !== 'working') rows = rows.concat((await readJsonl(f.longterm)).map((r) => ({ ...r, kind: 'longterm' })));
      if (wanted !== 'longterm') rows = rows.concat(await readJsonl(f.working));

      if (project) rows = rows.filter((r) => (r.project || '') === project);
      if (tag) rows = rows.filter((r) => (r.tag || '') === tag);
      if (!rows.length) return { ok: true, count: 0, items: [] };

      const scored = rows.map((r) => ({
        r,
        s: terms.length ? score(r.content, terms) : 1,
        longtermFirst: r.kind === 'longterm' ? 1 : 0,
        touch: Date.parse(r.last_touch || r.at || '') || 0,
      }));
      let picked;
      if (terms.length) {
        picked = scored.filter((x) => x.s > 0);
      } else {
        picked = scored;
      }
      picked.sort((a, b) => b.s - a.s || b.longtermFirst - a.longtermFirst || b.touch - a.touch);
      picked = picked.slice(0, limit);
      if (!picked.length) return { ok: true, count: 0, items: [], note: '没有命中的' };

      // 刷新被捞到的流水的最后活动
      const touchIds = new Set(picked.filter((x) => x.r.kind === 'working').map((x) => x.r.id));
      if (touchIds.size) {
        try {
          const all = await readJsonl(f.working);
          const at = nowIso();
          let changed = false;
          for (const r of all) {
            if (touchIds.has(r.id)) {
              r.last_touch = at;
              r.hits = (Number(r.hits) || 0) + 1;
              changed = true;
            }
          }
          if (changed) await rewriteJsonl(f.working, all);
        } catch {
          // 记不上就说不上，别把一次成功的检索变成失败
        }
      }

      return {
        ok: true,
        count: picked.length,
        items: picked.map((x) => ({ ...brief(x.r, nowMs), score: x.s })),
      };
    },
  };

  /* 3. 挑 */

  const triage = {
    name: 'wmem_triage',
    description: '把还没提拔的流水摊开供判断，凉了的排前面。什么时候挑：wmem_help triage；怎么判：wmem_help scale',
    parameters: {
      project: { type: 'string' },
      idle_days: { type: 'integer', description: '多少天没动静算凉，默认 21；0 = 全算凉' },
      only_stale: { type: 'boolean', description: '只给凉了的' },
      limit: { type: 'integer', description: '默认 40' },
    },
    output: textOut(),
    async execute(args) {
      const nowMs = Date.now();
      // ⚠️ 不能用 `Number(x) || 默认值`：0 是合法入参（"全部算凉的"），会被 || 吃掉。
      const rawIdle = args?.idle_days;
      const idleDays =
        rawIdle === undefined || rawIdle === null || rawIdle === '' || Number.isNaN(Number(rawIdle))
          ? DEFAULT_IDLE_DAYS
          : Math.max(0, Math.trunc(Number(rawIdle)));
      const limit = Math.max(1, Math.min(500, Number(args?.limit) || DEFAULT_TRIAGE_LIMIT));
      const project = (args?.project || '').trim();

      const f = files();
      let rows = await readJsonl(f.working);
      if (project) rows = rows.filter((r) => (r.project || '') === project);
      if (!rows.length) return { ok: true, count: 0, items: [], note: '流水是空的' };

      const nowList = rows.map((r) => {
        const a = ago(r.last_touch || r.at, nowMs);
        return { r, stale: a.days >= idleDays, days: a.days, hits: Number(r.hits) || 0 };
      });

      let list = nowList;
      if (args?.only_stale === true) list = list.filter((x) => x.stale);
      list.sort((a, b) => Number(b.stale) - Number(a.stale) || b.days - a.days);
      list = list.slice(0, limit);

      const staleCount = nowList.filter((x) => x.stale).length;
      return {
        ok: true,
        total_working: rows.length,
        stale: staleCount,
        idle_days: idleDays,
        count: list.length,
        items: list.map((x) => ({ ...brief(x.r, nowMs), stale: x.stale, hits: x.hits })),
      };
    },
  };

  /* 4. 提 */

  const promote = {
    name: 'wmem_promote',
    description: '把流水提拔成长期。content 必须重写完，照抄会提醒。细节：wmem_help promote',
    parameters: {
      id: { type: 'string', required: true },
      content: { type: 'string', required: true, description: '重写成的一句话，不许照抄原文' },
      tag: { type: 'string', description: '不给就沿用流水上的' },
    },
    output: textOut(),
    async execute(args) {
      const id = String(args?.id || '').trim();
      const content = String(args?.content || '').trim();
      if (!id) return { ok: false, reason: '缺 id' };
      if (!content) return { ok: false, reason: 'content 是空的' };

      const f = files();
      const rows = await readJsonl(f.working);
      const src = rows.find((r) => r.id === id);
      if (!src) return { ok: false, reason: '没这条流水：' + id };

      const same = content === String(src.content || '').trim();
      const row = {
        id: newId(),
        kind: 'longterm',
        content,
        project: src.project || null,
        tag: (args?.tag || '').trim() || src.tag || null,
        at: nowIso(),
        last_touch: nowIso(),
        promoted_from: id,
      };
      await appendJsonl(f.longterm, row);

      // 流水侧留痕，但不删——原文还有用（比如要看当时到底怎么说的）
      src.promoted_to = row.id;
      src.promoted_at = row.at;
      src.last_touch = row.at;
      await rewriteJsonl(f.working, rows);

      return {
        ok: true,
        id: row.id,
        from: id,
        rewritten: !same,
        ...(same ? { warn: 'content 跟原文一字不差——这是「他说了什么」，不是「我知道了什么」。趁还看得见，重写一次。' } : {}),
      };
    },
  };

  /* 5. 作废 */

  const forget = {
    name: 'wmem_forget',
    description: '把一条标成作废，不物理删除。',
    parameters: {
      id: { type: 'string', required: true },
      kind: { type: 'string', description: 'working | longterm；不给就两边找' },
    },
    output: textOut(),
    async execute(args) {
      const id = String(args?.id || '').trim();
      if (!id) return { ok: false, reason: '缺 id' };
      const f = files();
      const at = nowIso();
      const which = String(args?.kind || '').trim();
      for (const k of which ? [which] : ['working', 'longterm']) {
        const file = k === 'longterm' ? f.longterm : f.working;
        const rows = await readJsonl(file);
        const hit = rows.find((r) => r.id === id);
        if (hit) {
          hit.dead = true;
          hit.dead_at = at;
          await rewriteJsonl(file, rows);
          return { ok: true, id, kind: k };
        }
      }
      return { ok: false, reason: '没这条：' + id };
    },
  };

  /* 6. 看一眼总量 */

  const statTool = {
    name: 'wmem_stat',
    description: '看有多少条、存在哪。细节：wmem_help storage',
    parameters: {},
    output: textOut(),
    async execute() {
      const nowMs = Date.now();
      const f = files();
      const w = await readJsonl(f.working);
      const l = await readJsonl(f.longterm);
      let size = 0;
      try {
        size = (await stat(f.working)).size + (await stat(f.longterm)).size;
      } catch {
        size = 0;
      }
      const projects = {};
      for (const r of w.concat(l)) {
        const p = r.project || '(未分类)';
        projects[p] = (projects[p] || 0) + 1;
      }
      const lastTouch = w.concat(l).map((r) => Date.parse(r.last_touch || r.at || '') || 0).sort((a, b) => b - a)[0] || 0;
      return {
        ok: true,
        dir: dir(),
        working: w.length,
        longterm: l.length,
        dead: w.filter((r) => r.dead).length + l.filter((r) => r.dead).length,
        promoted: w.filter((r) => r.promoted_to).length,
        bytes: size,
        last_activity: lastTouch ? ago(new Date(lastTouch).toISOString(), nowMs).text : '还没有记录',
        projects,
      };
    },
  };

  /* 7. 取详细说明 —— 渐进式披露的那一层 */

  const help = {
    name: 'wmem_help',
    description: '取某个主题的完整说明。工具定义只给一句话，细节都在这儿。',
    parameters: {
      topic: { type: 'string', description: Object.keys(HELP).join(' | ') + '；不给就列出全部主题' },
    },
    output: textOut(),
    async execute(args) {
      const t = String(args?.topic || '').trim();
      const topics = Object.keys(HELP);
      if (!t) return { ok: true, topics };
      const body = HELP[t];
      if (!body) return { ok: false, reason: '没有这个主题：' + t, topics };
      return { ok: true, topic: t, text: body };
    },
  };

  return [note, recall, triage, promote, forget, statTool, help];
}

/* ── 入口 ─────────────────────────────────────────────── */

export function apply(ctx, config) {
  const disposers = buildTools(ctx, config).map((t) => ctx.tools.register(t));
  return () => {
    for (const d of disposers) {
      try {
        if (typeof d === 'function') d();
      } catch {
        // 卸载时单个失败不拖累其他
      }
    }
  };
}
