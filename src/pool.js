'use strict';
// 号池调度：从启用账号中按策略挑一个，失败自动换号。
const store = require('./store');
const up = require('./upstream');

let rrIndex = 0;

/**
 * 调用方 → 账号 id 的绑定表（进程内存）。
 *
 * 上游的对话上下文按 cookie（账号）记，和 sessionId 无关：同一账号
 * 换全新 sessionId 再问，依然记得该账号之前说过的话（实测）。
 * 所以要让不同调用方互不串台，只能保证「每个调用方始终用同一个账号」。
 *
 * 不落盘：重启后重新分配即可——换到另一个账号就是换了一个隔离空间。
 */
const callerBinding = new Map();

/** 调用方标识 → 已绑定且仍可用的账号；没有就返回 null。 */
function boundAccount(caller) {
  if (!caller) return null;
  const id = callerBinding.get(caller);
  if (!id) return null;
  return available().find(a => a.id === id) || null;
}

/** 取出当前可用的账号列表（enabled && status !== 'invalid'）。 */
function available() {
  const all = store.listAccounts();
  const ok = all.filter(a => a.enabled && a.status !== 'invalid');
  // 全挂了就把所有 enabled 的都算上（避免彻底无号可用）
  return ok.length ? ok : all.filter(a => a.enabled);
}

/** 按策略选号。exclude 是本次请求已经试过的 id。 */
function pick(exclude = []) {
  const list = available().filter(a => !exclude.includes(a.id));
  if (!list.length) return null;
  const s = store.getSettings();
  return pickFrom(list, s, exclude);
}

/**
 * 带调用方绑定的选号。
 *
 * 不同调用方绝不能共用同一个账号 —— 上游上下文按 cookie 记，
 * 共用就会把别人说过的话当成本轮上下文（窜台）。
 * 因此按调用方绑定账号：首次分配后固定，直到该账号不可用。
 *
 * @param {string|null} caller 调用方标识；null 时退回占位策略
 * @param {string[]} exclude   本次请求已试过的账号 id
 */
function pickFor(caller, exclude = []) {
  const list = available().filter(a => !exclude.includes(a.id));
  if (!list.length) return null;
  const s = store.getSettings();

  if (caller) {
    const bound = boundAccount(caller);
    if (bound && !exclude.includes(bound.id)) return bound;
    // 已绑定的账号不可用了 → 重新分配（不在 exclude 里）

    /*
     * 重新分配时必须避开「已被其他调用方绑定」的账号。
     *
     * 不做这一步的话，sticky 策略下 pickFrom 总返回同一个账号
     * （lastUsed 最大那个），于是两个调用方首次分配都会绑到它，
     * 隔离等于没做 —— 实测踩过：c1、c2 都拿到 xuyuqing。
     */
    const taken = new Set();
    for (const [c, id] of callerBinding) if (c !== caller) taken.add(id);
    const free = list.filter(a => !taken.has(a.id));

    const next = pickFrom(free.length ? free : list, s, exclude);
    if (next) callerBinding.set(caller, next.id);
    return next;
  }
  return pickFrom(list, s, exclude);
}

/** 策略本体。 */
function pickFrom(list, s, exclude = []) {
  switch (s.strategy) {
    case 'least_used':
      return list.slice().sort((a, b) => a.useCount - b.useCount || a.lastUsed - b.lastUsed)[0];
    case 'random':
      return list[Math.floor(Math.random() * list.length)];
    case 'sticky':
      // 粘性：优先最近用过的，保持同一会话落在同一账号
      return list.slice().sort((a, b) => b.lastUsed - a.lastUsed)[0];
    case 'round_robin':
    default: {
      const acc = list[rrIndex % list.length];
      rrIndex = (rrIndex + 1) % Math.max(list.length, 1);
      return acc;
    }
  }
}

/**
 * 带自动换号重试的执行。
 * @param {(account) => Promise<{ok:boolean, reason?:string}>} fn
 * @returns {Promise<{ok:boolean, account?:object, result?:object, tried:number, lastReason?:string}>}
 */
async function run(fn, opt = {}) {
  const s = store.getSettings();
  const maxTry = s.autoRetry ? Math.max(1, s.retryTimes || 3) : 1;
  const tried = [];
  let lastReason = '';
  for (let i = 0; i < maxTry; i++) {
    /*
     * 重试前先问调用方：还能不能重试。
     *
     * 流式场景必须问。因为第一次尝试可能已经把部分 delta 推给了客户端，
     * 这时换账号重试会让客户端收到「前半段 + 另一账号的完整版」，
     * 表现为回答重复。这是「有时候回答重复」的真正原因：
     * 只在「已有输出 + 上游中途失败」时触发，所以是偶发。
     */
    if (i > 0 && typeof opt.shouldRetry === 'function' && !opt.shouldRetry()) {
      return {
        ok: false, tried: tried.length,
        lastReason: (lastReason || '失败') + '（已开始输出，不再重试以免内容重复）',
      };
    }
    const acc = pickFor(opt.caller || null, tried);
    if (!acc) {
      return { ok: false, tried: tried.length, lastReason: lastReason || '没有可用账号' };
    }
    tried.push(acc.id);
    store.touchUsage(acc.id);

    let res;
    try {
      res = await fn(acc);
    } catch (e) {
      res = { ok: false, reason: '异常: ' + e.message };
    }

    if (res && res.ok) {
      store.recordResult(acc.id, true);
      return { ok: true, account: acc, result: res, tried: tried.length };
    }

    lastReason = (res && res.reason) || '未知错误';
    // 只有明确的认证失败才停用账号。
    // 「无正文」这类上游偶发空响应不能算账号失效——否则会被误禁，
    // 之前就踩过：连续 3 次空响应把好账号标成 invalid 并禁用。
    const isAuth = /HTTP 401|unauthorized|cookie 失效|未登录/i.test(lastReason);
    store.recordResult(acc.id, false, lastReason);
    if (isAuth) {
      store.updateAccount(acc.id, { status: 'invalid', enabled: false, statusText: lastReason });
    }
  }

  return { ok: false, tried: tried.length, lastReason };
}

/** 探测所有账号健康状态。 */
async function checkAll() {
  const s = store.getSettings();
  const list = store.listAccounts();
  const out = [];
  for (const a of list) {
    const r = await up.checkAccount(a.cookie, s.upstreamVersion);
    if (r.ok) {
      store.updateAccount(a.id, {
        status: 'ok', statusText: '', nickname: r.nickname || a.nickname,
        lastCheck: Date.now(), failCount: 0, enabled: true,
      });
    } else {
      store.updateAccount(a.id, {
        status: /401|未登录/i.test(r.reason) ? 'invalid' : 'unknown',
        statusText: r.reason, lastCheck: Date.now(),
      });
    }
    out.push({ id: a.id, name: a.name, ok: r.ok, reason: r.reason || '', nickname: r.nickname || '' });
  }
  return out;
}

/** 号池概览（给面板用）。 */
function summary() {
  const list = store.listAccounts();
  return {
    total: list.length,
    enabled: list.filter(a => a.enabled).length,
    ok: list.filter(a => a.status === 'ok').length,
    invalid: list.filter(a => a.status === 'invalid').length,
    totalUse: list.reduce((n, a) => n + a.useCount, 0),
    strategy: store.getSettings().strategy,
  };
}

module.exports = { pick, pickFor, run, checkAll, summary, available, callerBinding };