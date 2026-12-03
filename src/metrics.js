'use strict';
/**
 * 请求统计（metrics）。
 *
 * ══════════════════════════════════════════════════════════════
 * 一、为什么要落盘
 * ══════════════════════════════════════════════════════════════
 *
 * 旧实现是纯内存（records / buckets 两个数组），进程一重启就清零。
 * 实测：systemctl restart 之后 total 从 47 直接变 0。
 *
 * 而网关的日常运维就是「改代码 → restart → 看效果」，
 * 每次 restart 都把上一轮的数据抹掉，等于永远看不到历史。
 * 这就是「看板时不时重置」的真正原因。
 *
 * 现在的做法：
 *   - 每次 record() 后延迟 2 秒异步写盘（防抖，避免高频 IO）
 *   - 进程启动时同步读回
 *   - 写盘用 tmp + rename，避免写一半断电导致文件损坏
 *   - 写盘失败只记日志，不影响请求主流程
 *
 * ══════════════════════════════════════════════════════════════
 * 二、为什么 think 要分两个字段
 * ══════════════════════════════════════════════════════════════
 *
 * 旧实现只有一个 think 字段，记的是 wantThink——「客户端有没有
 * 请求思考」。这导致两个误判：
 *
 *   1. 客户端带了 reasoning_effort，但模型这次没输出思考内容
 *      → 看板显示「有思考」，实际输出里没有 reasoning_content
 *
 *   2. 客户端没带 reasoning_effort，但 thinkLevel 默认 medium
 *      → 看板显示「无思考」，用户以为功能坏了
 *
 * 现在拆成两个：
 *   thinkWanted  客户端是否要求思考（入参判断）
 *   thinkChars   实际产出的思考内容字数（出参统计）
 *
 * 看板的「带思考」环形图用 thinkChars > 0 判定，
 * 这才是用户真正关心的——我到底有没有看到思考过程。
 *
 * ══════════════════════════════════════════════════════════════
 * 三、为什么 stream 也要分两个
 * ══════════════════════════════════════════════════════════════
 *
 * 旧实现只有一个 stream 字段，记的是请求体里的 stream 参数。
 * 用户看到「非流式」会以为网关把流式降级了，其实是他自己的
 * 客户端发了 stream:false。
 *
 * 现在拆成：
 *   stream        客户端请求是否流式
 *   streamActual  实际是否走了 SSE 输出路径
 *
 * 两者不一致才说明网关有问题（比如流式请求被降级）。
 * 看板主图用 stream 展示客户端构成，异常提示用两者比对。
 */
const fs = require('fs');
const path = require('path');

const MAX_RECORDS = 2000;
const MAX_BUCKETS = 180;   // 3 小时
const DATA_DIR = process.env.LEO_DATA_DIR || path.join(__dirname, '..', 'data');
const FILE = path.join(DATA_DIR, 'metrics.json');

const records = [];
const buckets = [];
let seq = 0;
let dirty = false;
let saveTimer = null;
let loaded = false;

/* ── 持久化 ───────────────────────────────────────────── */

function load() {
  if (loaded) return;
  loaded = true;
  try {
    if (!fs.existsSync(FILE)) return;
    const raw = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    if (Array.isArray(raw.records)) {
      // 只保留最近 MAX_RECORDS 条
      const tail = raw.records.slice(-MAX_RECORDS);
      for (const r of tail) records.push(r);
    }
    if (Array.isArray(raw.buckets)) {
      for (const b of raw.buckets.slice(-MAX_BUCKETS)) buckets.push(b);
    }
    if (typeof raw.seq === 'number') seq = raw.seq;
    // 补一次 id 最大值，防止重启后 id 冲突
    for (const r of records) if (r.id > seq) seq = r.id;
  } catch (e) {
    // 文件损坏不影响启动，从空开始
    console.error('[metrics] 读取失败，从空开始:', e.message);
  }
}

function saveNow() {
  if (!dirty) return;
  dirty = false;
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    const payload = JSON.stringify({ seq, records, buckets });
    const tmp = FILE + '.tmp';
    fs.writeFileSync(tmp, payload, 'utf8');
    fs.renameSync(tmp, FILE);
  } catch (e) {
    console.error('[metrics] 写盘失败:', e.message);
  }
}

function scheduleSave() {
  dirty = true;
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    saveNow();
  }, 2000);
  // 不阻止进程退出
  if (saveTimer.unref) saveTimer.unref();
}

// 退出前最后落一次
for (const sig of ['exit', 'SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    try { saveNow(); } catch { /* 退出路径，忽略 */ }
  });
}

/* ── 记录 ─────────────────────────────────────────────── */

function nowBucket() {
  return Math.floor(Date.now() / 60000) * 60000;
}

function touchBucket() {
  const ts = nowBucket();
  let b = buckets[buckets.length - 1];
  if (!b || b.ts !== ts) {
    b = {
      ts, count: 0, ok: 0, fail: 0,
      ttftSum: 0, ttftN: 0, durSum: 0,
      outChars: 0, trunc: 0,
      stream: 0, think: 0,
    };
    buckets.push(b);
    if (buckets.length > MAX_BUCKETS) buckets.shift();
  }
  return b;
}

function record(r) {
  load();
  seq += 1;
  const rec = {
    id: seq,
    at: Date.now(),
    ttftMs: Math.max(0, Math.round(r.ttftMs || 0)),
    durMs: Math.max(0, Math.round(r.durMs || 0)),
    inChars: Math.max(0, r.inChars || 0),
    outChars: Math.max(0, r.outChars || 0),
    // stream: 客户端请求是否流式
    stream: !!r.stream,
    // streamActual: 实际是否走 SSE 路径
    streamActual: r.streamActual === undefined ? !!r.stream : !!r.streamActual,
    ok: r.ok !== false,
    account: String(r.account || ''),
    finish: String(r.finish || ''),
    // thinkWanted: 客户端是否要求思考；thinkChars: 实际产出的思考字数
    thinkWanted: r.thinkWanted !== undefined ? !!r.thinkWanted : !!r.think,
    thinkChars: Math.max(0, Math.round(r.thinkChars || 0)),
    // 兼容旧字段名，前端未升级时也能读
    think: Math.max(0, Math.round(r.thinkChars || 0)) > 0,
    tools: Number(r.tools || 0),
    model: String(r.model || '').slice(0, 60),
    reason: String(r.reason || '').slice(0, 200),
  };
  records.push(rec);
  if (records.length > MAX_RECORDS) records.shift();

  const b = touchBucket();
  b.count += 1;
  if (rec.ok) b.ok += 1; else b.fail += 1;
  if (rec.ttftMs > 0) { b.ttftSum += rec.ttftMs; b.ttftN += 1; }
  b.durSum += rec.durMs;
  b.outChars += rec.outChars;
  if (rec.finish === 'length') b.trunc += 1;
  if (rec.stream) b.stream += 1;
  if (rec.thinkChars > 0) b.think += 1;

  scheduleSave();
  return rec;
}

/* ── 查询 ─────────────────────────────────────────────── */

function recent(n = 100) {
  load();
  return records.slice(-Math.max(1, n)).reverse();
}

function summary() {
  load();
  const total = records.length;
  const ok = records.filter(r => r.ok).length;
  const fail = total - ok;
  const trunc = records.filter(r => r.finish === 'length').length;
  const stream = records.filter(r => r.stream).length;
  const streamActual = records.filter(r => r.streamActual).length;
  // 真实产出思考的条数（不是「请求了思考」）
  const think = records.filter(r => (r.thinkChars || 0) > 0).length;
  const thinkWanted = records.filter(r => r.thinkWanted).length;
  const withTools = records.filter(r => r.tools > 0).length;
  // 流式请求被降级的条数（客户端要流式，实际非流式）
  const degraded = records.filter(r => r.stream && !r.streamActual).length;

  const ttfts = records.filter(r => r.ttftMs > 0).map(r => r.ttftMs).sort((a, b) => a - b);
  const durs = records.map(r => r.durMs).sort((a, b) => a - b);
  const pct = (arr, p) => (arr.length ? arr[Math.min(arr.length - 1, Math.floor(arr.length * p))] : 0);
  const avg = arr => (arr.length ? Math.round(arr.reduce((a, b) => a + b, 0) / arr.length) : 0);

  const byAcc = {};
  for (const r of records) {
    if (!r.account) continue;
    byAcc[r.account] = (byAcc[r.account] || 0) + 1;
  }
  const byFinish = {};
  for (const r of records) {
    const k = r.finish || 'unknown';
    byFinish[k] = (byFinish[k] || 0) + 1;
  }

  return {
    total, ok, fail, trunc,
    stream, streamActual, degraded,
    think, thinkWanted, withTools,
    successRate: total ? Math.round((ok / total) * 1000) / 10 : 0,
    ttftAvg: avg(ttfts), ttftP50: pct(ttfts, 0.5), ttftP95: pct(ttfts, 0.95),
    durAvg: avg(durs), durP50: pct(durs, 0.5), durP95: pct(durs, 0.95),
    inCharsAvg: total ? Math.round(records.reduce((a, r) => a + r.inChars, 0) / total) : 0,
    outCharsAvg: total ? Math.round(records.reduce((a, r) => a + r.outChars, 0) / total) : 0,
    byAccount: byAcc,
    byFinish,
  };
}

function series() {
  load();
  return buckets.map(b => ({
    ts: b.ts,
    count: b.count,
    ok: b.ok,
    fail: b.fail,
    trunc: b.trunc,
    stream: b.stream || 0,
    think: b.think || 0,
    ttftAvg: b.ttftN ? Math.round(b.ttftSum / b.ttftN) : 0,
    durAvg: b.count ? Math.round(b.durSum / b.count) : 0,
    outChars: b.outChars,
  }));
}

function reset() {
  records.length = 0;
  buckets.length = 0;
  seq = 0;
  dirty = true;
  saveNow();
}

// 启动即加载，让首屏就有历史数据
load();

module.exports = { record, recent, summary, series, reset, load, saveNow };