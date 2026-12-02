'use strict';
// 面板 API：账号池 CRUD / 设置 / 健康探测 / 日志 / 静态页。
const fs = require('node:fs');
const path = require('node:path');
const store = require('./store');
const pool = require('./pool');
const up = require('./upstream');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function serveStatic(res, file) {
  const full = path.join(PUBLIC_DIR, file);
  if (!full.startsWith(PUBLIC_DIR)) return false;
  if (!fs.existsSync(full) || !fs.statSync(full).isFile()) return false;
  const ext = path.extname(full).toLowerCase();
  const body = fs.readFileSync(full);
  res.writeHead(200, {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'Content-Length': body.length,
    'Cache-Control': 'no-cache',
  });
  res.end(body);
  return true;
}

/** 面板鉴权：设置里配了 panelPassword 才校验（query ?pwd= 或 header x-panel-pwd）。 */
function checkPanel(req, url) {
  const pwd = store.getSettings().panelPassword || '';
  if (!pwd) return true;
  const q = url.searchParams.get('pwd') || '';
  const h = req.headers['x-panel-pwd'] || '';
  return q === pwd || h === pwd;
}

/**
 * 处理面板请求。返回 true 表示已处理。
 */
async function handle(req, res, pathname, ctx) {
  const { readBody, sendJson, tryJson, log, logs } = ctx;

  // 静态页
  if (pathname === '/panel' || pathname === '/panel/' || pathname === '/') {
    if (serveStatic(res, 'index.html')) return true;
    return false;
  }
  if (pathname.startsWith('/static/')) {
    if (serveStatic(res, pathname.slice('/static/'.length))) return true;
    return false;
  }

  if (!pathname.startsWith('/api/')) return false;

  const url = new URL(req.url, 'http://localhost');
  if (!checkPanel(req, url)) {
    sendJson(res, 401, { error: '面板密码错误' });
    return true;
  }

  // ── 概览 ──
  if (pathname === '/api/overview' && req.method === 'GET') {
    sendJson(res, 200, {
      pool: pool.summary(),
      accounts: store.listAccounts().map(a => ({
        ...a,
        // cookie 脱敏：只给前后各 12 字符
        cookie: a.cookie.length > 40
          ? a.cookie.slice(0, 12) + '...(' + a.cookie.length + '字符)...' + a.cookie.slice(-8)
          : a.cookie,
      })),
      settings: store.getSettings(),
    });
    return true;
  }

  // ── 账号 CRUD ──
  if (pathname === '/api/accounts' && req.method === 'POST') {
    const b = tryJson(await readBody(req)) || {};
    try {
      const acc = store.addAccount({ name: b.name, cookie: b.cookie, yfdU: b.yfdU });
      log('新增账号 ' + acc.name);
      // 添加后立即探测一次
      const r = await up.checkAccount(acc.cookie, store.getSettings().upstreamVersion);
      if (r.ok) {
        store.updateAccount(acc.id, { status: 'ok', nickname: r.nickname, lastCheck: Date.now(), enabled: true });
      } else {
        store.updateAccount(acc.id, { status: 'unknown', statusText: r.reason, lastCheck: Date.now() });
      }
      sendJson(res, 200, { ok: true, account: store.getAccount(acc.id), check: r });
    } catch (e) {
      sendJson(res, 400, { ok: false, error: e.message });
    }
    return true;
  }

  const mAcc = /^\/api\/accounts\/([^/]+)$/.exec(pathname);
  if (mAcc) {
    const id = decodeURIComponent(mAcc[1]);
    if (req.method === 'PUT' || req.method === 'PATCH') {
      const b = tryJson(await readBody(req)) || {};
      // 只允许改这些字段
      const patch = {};
      for (const k of ['name', 'cookie', 'yfdU', 'enabled', 'status', 'statusText', 'nickname']) {
        if (b[k] !== undefined) patch[k] = b[k];
      }
      // 手动启用时清掉 invalid 状态与失败计数
      if (patch.enabled === true) {
        patch.status = 'unknown';
        patch.failCount = 0;
      }
      const a = store.updateAccount(id, patch);
      if (!a) { sendJson(res, 404, { ok: false, error: '账号不存在' }); return true; }
      log('更新账号 ' + a.name);
      sendJson(res, 200, { ok: true, account: a });
      return true;
    }
    if (req.method === 'DELETE') {
      const ok = store.removeAccount(id);
      log('删除账号 ' + id + ' ' + (ok ? '成功' : '失败'));
      sendJson(res, ok ? 200 : 404, { ok });
      return true;
    }
    if (req.method === 'GET') {
      const a = store.getAccount(id);
      if (!a) { sendJson(res, 404, { ok: false }); return true; }
      sendJson(res, 200, { ok: true, account: a });
      return true;
    }
  }

  // ── 单账号探测 ──
  const mCheck = /^\/api\/accounts\/([^/]+)\/check$/.exec(pathname);
  if (mCheck && req.method === 'POST') {
    const id = decodeURIComponent(mCheck[1]);
    const a = store.getAccount(id);
    if (!a) { sendJson(res, 404, { ok: false, error: '账号不存在' }); return true; }
    const r = await up.checkAccount(a.cookie, store.getSettings().upstreamVersion);
    store.updateAccount(id, r.ok
      ? { status: 'ok', statusText: '', nickname: r.nickname || a.nickname, lastCheck: Date.now(), failCount: 0, enabled: true }
      : { status: /401|未登录/i.test(r.reason) ? 'invalid' : 'unknown', statusText: r.reason, lastCheck: Date.now() });
    log('探测账号 ' + a.name + ' -> ' + (r.ok ? 'OK' : r.reason));
    sendJson(res, 200, { ok: r.ok, reason: r.reason || '', nickname: r.nickname || '', account: store.getAccount(id) });
    return true;
  }

  // ── 全量探测 ──
  if (pathname === '/api/accounts/check-all' && req.method === 'POST') {
    const results = await pool.checkAll();
    const ok = results.filter(r => r.ok).length;
    log(`全量探测完成 ${ok}/${results.length}`);
    sendJson(res, 200, { ok: true, results });
    return true;
  }

  // ── 设置 ──
  if (pathname === '/api/settings' && req.method === 'GET') {
    sendJson(res, 200, store.getSettings());
    return true;
  }
  if (pathname === '/api/settings' && (req.method === 'PUT' || req.method === 'POST')) {
    const b = tryJson(await readBody(req)) || {};
    const allowed = ['strategy', 'maxFails', 'autoRetry', 'retryTimes', 'systemPromptMode',
      'systemPrompt', 'toolCallEnabled', 'toolCallStart', 'toolCallEnd',
      'upstreamVersion', 'timeoutMs', 'panelPassword', 'logKeep'];
    const patch = {};
    for (const k of allowed) if (b[k] !== undefined) patch[k] = b[k];
    const s = store.updateSettings(patch);
    log('更新设置: ' + Object.keys(patch).join(','));
    sendJson(res, 200, { ok: true, settings: s });
    return true;
  }

  // ── 密钥池 ──
  if (pathname === '/api/keys' && req.method === 'GET') {
    const list = store.listKeys();
    sendJson(res, 200, {
      keys: list.map(k => ({ ...k, masked: k.key.slice(0, 10) + '…' + k.key.slice(-4) })),
      total: list.length,
      enabled: list.filter(k => k.enabled).length,
    });
    return true;
  }
  if (pathname === '/api/keys' && req.method === 'POST') {
    const b = tryJson(await readBody(req)) || {};
    try {
      const k = store.addKey({
        name: b.name,
        key: b.key ? String(b.key).trim() : store.genApiKey(),
        note: b.note,
        enabled: b.enabled !== false,
      });
      log('新增密钥 ' + k.name);
      sendJson(res, 200, { ok: true, key: k });
    } catch (e) {
      sendJson(res, 400, { ok: false, error: e.message });
    }
    return true;
  }
  if (pathname === '/api/keys/generate' && req.method === 'POST') {
    sendJson(res, 200, { ok: true, key: store.genApiKey() });
    return true;
  }
  const mKey = /^\/api\/keys\/([^/]+)$/.exec(pathname);
  if (mKey) {
    const id = decodeURIComponent(mKey[1]);
    if (req.method === 'PUT' || req.method === 'PATCH') {
      const b = tryJson(await readBody(req)) || {};
      const patch = {};
      for (const f of ['name', 'note', 'enabled']) if (b[f] !== undefined) patch[f] = b[f];
      const k = store.updateKey(id, patch);
      if (!k) { sendJson(res, 404, { ok: false, error: '密钥不存在' }); return true; }
      log('更新密钥 ' + k.name);
      sendJson(res, 200, { ok: true, key: k });
      return true;
    }
    if (req.method === 'DELETE') {
      const ok = store.removeKey(id);
      log('删除密钥 ' + id + ' ' + (ok ? '成功' : '失败'));
      sendJson(res, ok ? 200 : 404, { ok });
      return true;
    }
  }

  // ── 日志 ──
  if (pathname === '/api/logs' && req.method === 'GET') {
    sendJson(res, 200, { logs });
    return true;
  }

  // ── 测试对话（面板里点一下就能验证）──
  if (pathname === '/api/test' && req.method === 'POST') {
    const b = tryJson(await readBody(req)) || {};
    const text = String(b.text || '你好').slice(0, 2000);
    const r = await pool.run(acc => up.chat(acc.cookie, {
      userInput: text,
      version: store.getSettings().upstreamVersion,
      timeoutMs: 60000,
    }));
    if (!r.ok) {
      sendJson(res, 200, { ok: false, error: r.lastReason, tried: r.tried });
    } else {
      sendJson(res, 200, {
        ok: true, account: r.account.name, text: r.result.text,
        sessionId: r.result.sessionId, messageId: r.result.messageId,
      });
    }
    return true;
  }

  return false;
}

module.exports = { handle, checkPanel };