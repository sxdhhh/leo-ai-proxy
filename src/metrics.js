'use strict';
/**
 * 请求统计（metrics）。
 *
 * 记录每条请求的关键指标，供面板看板使用：
 *   - 首字延迟（TTFT）：从发请求到第一个字节吐出
 *   - 总耗时
 *   - 输入 / 输出长度
 *   - 是否流式、是否截断、是否有工具调用、是否走 think
 *   - 命中哪个账号、成败与失败原因
 *
 * 为什么首字延迟单独记：
 *   上游是「整段生成完再一次性 flush」（实测 157 帧全在 2ms 内到达）。
 *   客户端感受到的「等很久」其实是 TTFT，不是逐帧速度。
 *   把 TTFT 和总耗时分开记，才能看出问题出在等待还是生成。
 *
 * 环形图的用途：
 *   状态分布（成功/失败/截断）、流式占比、账号使用占比，
 *   都是天然的分类占比，适合环形图。时间趋势用折线更合适。
 */

const MAX_RECORDS = 500;
const MAX_BUCKETS = 60;

const records = [];
const buckets = [];
let seq = 0;

function nowBucket() {
  return Math.floor(Date.now() / 60000) * 60000;
}

function touchBucket() {
  const ts = nowBucket();
  let b = buckets[buckets.length - 1];
  if (!b || b.ts !== ts) {
    b = { ts, count: 0, ok: 0, fail: 0, ttftSum: 0, ttftN: 0, durSum: 0, outChars: 0, trunc: 0 };
    buckets.push(b);
    if (buckets.length > MAX_BUCKETS) buckets.shift();
  }
  return b;
}

function record(r) {
  seq += 1;
  const rec = {
    id: seq,
    at: Date.now(),
    ttftMs: Math.max(0, Math.round(r.ttftMs || 0)),
    durMs: Math.max(0, Math.round(r.durMs || 0)),
    inChars: Math.max(0, r.inChars || 0),
    outChars: Math.max(0, r.outChars || 0),
    stream: !!r.stream,
    ok: r.ok !== false,
    account: String(r.account || ''),
    finish: String(r.finish || ''),
    think: !!r.think,
    tools: Number(r.tools || 0),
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

  return rec;
}

function recent(n = 100) {
  return records.slice(-Math.max(1, n)).reverse();
}

function summary() {
  const total = records.length;
  const ok = records.filter(r => r.ok).length;
  const fail = total - ok;
  const trunc = records.filter(r => r.finish === 'length').length;
  const stream = records.filter(r => r.stream).length;
  const think = records.filter(r => r.think).length;
  const withTools = records.filter(r => r.tools > 0).length;

  const ttfts = records.filter(r => r.ttftMs > 0).map(r => r.ttftMs).sort((a, b) => a - b);
  const durs = records.map(r => r.durMs).sort((a, b) => a - b);
  const pct = (arr, p) => (arr.length ? arr[Math.min(arr.length - 1, Math.floor(arr.length * p))] : 0);
  const avg = arr => (arr.length ? Math.round(arr.reduce((a, b) => a + b, 0) / arr.length) : 0);

  const byAcc = {};
  for (const r of records) {
    if (!r.account) continue;
    byAcc[r.account] = (byAcc[r.account] || 0) + 1;
  }

  return {
    total, ok, fail, trunc, stream, think, withTools,
    successRate: total ? Math.round((ok / total) * 1000) / 10 : 0,
    ttftAvg: avg(ttfts), ttftP50: pct(ttfts, 0.5), ttftP95: pct(ttfts, 0.95),
    durAvg: avg(durs), durP50: pct(durs, 0.5), durP95: pct(durs, 0.95),
    inCharsAvg: total ? Math.round(records.reduce((a, r) => a + r.inChars, 0) / total) : 0,
    outCharsAvg: total ? Math.round(records.reduce((a, r) => a + r.outChars, 0) / total) : 0,
    byAccount: byAcc,
  };
}

function series() {
  return buckets.map(b => ({
    ts: b.ts,
    count: b.count,
    ok: b.ok,
    fail: b.fail,
    trunc: b.trunc,
    ttftAvg: b.ttftN ? Math.round(b.ttftSum / b.ttftN) : 0,
    durAvg: b.count ? Math.round(b.durSum / b.count) : 0,
    outChars: b.outChars,
  }));
}

function reset() {
  records.length = 0;
  buckets.length = 0;
  seq = 0;
}

module.exports = { record, recent, summary, series, reset };
