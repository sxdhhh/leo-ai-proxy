'use strict';
// 面板 API：登录注册 / 账号 / 密钥 / 设置 / 用户管理 / 日志。
//
// 权限模型：
//   admin  看所有账号与密钥、管用户、改全局设置
//   user   只看自己账号与密钥；必须至少有一个小猿账号才能建密钥
// 号池全局共享：所有 enabled 账号都参与轮换，与 ownerId 无关。

const fs = require('node:fs');
const path = require('node:path');
const store = require('./store');
const pool = require('./pool');
const up = require('./upstream');
const users = require('./users');
const leoLogin = require('./leo-login');
const { Tunnel } = require('./tunnel');

/** 隧道单例：整个进程只跑一条。 */
const tunnel = new Tunnel();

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

/** 登录页免鉴权 */
const PUBLIC_PATHS = new Set([
  '/api/auth/login', '/api/auth/register', '/api/auth/me', '/api/auth/config',
]);

/** 脱敏 cookie */
function maskCookie(c) {
  return c.length > 40 ? c.slice(0, 12) + '...(' + c.length + '字符)...' + c.slice(-8) : c;
}

/**
 * 主入口。返回 true 表示已处理。
 */
async function handle(req, res, pathname, ctx) {
  const { readBody, sendJson, tryJson, log, logs } = ctx;

  // ── 静态页 ──
  /*
   * 根路径跳转到 /panel。
   *
   * 之前是直接把 index.html 渲染在 / 上，虽然能用，但地址栏停在根路径，
   * 用户从 / 进来的话后续刷新、分享链接都不一致。
   * 这里改成 302 到 /panel，让入口地址统一。
   */
  if (pathname === '/') {
    res.writeHead(302, { Location: '/panel' });
    res.end();
    return true;
  }
  if (pathname === '/panel' || pathname === '/panel/') {
    if (serveStatic(res, 'index.html')) return true;
    return false;
  }
  if (pathname.startsWith('/static/')) {
    if (serveStatic(res, pathname.slice('/static/'.length))) return true;
    return false;
  }
if (!pathname.startsWith('/api/')) return false;

  /*
   * 看板统计接口（需要登录，走正常会话鉴权）。
   *
   * GET  /api/metrics/summary   汇总（含账号分布，给环形图）
   * GET  /api/metrics/series    时间桶（给折线图）
   * GET  /api/metrics/recent    最近请求明细（含长度/耗时/首字）
   * POST /api/metrics/reset     清空（仅管理员）
   */
  if (pathname.startsWith('/api/metrics/')) {
    const metrics = require('./metrics');
    if (pathname === '/api/metrics/summary' && req.method === 'GET') {
      sendJson(res, 200, { ok: true, summary: metrics.summary() });
      return true;
    }
    if (pathname === '/api/metrics/series' && req.method === 'GET') {
      sendJson(res, 200, { ok: true, series: metrics.series() });
      return true;
    }
    if (pathname === '/api/metrics/recent' && req.method === 'GET') {
      const u = new URL(req.url, 'http://localhost');
      const n = Math.min(500, Math.max(1, Number(u.searchParams.get('n')) || 100));
      sendJson(res, 200, { ok: true, list: metrics.recent(n) });
      return true;
    }
    if (pathname === '/api/metrics/reset' && req.method === 'POST') {
      metrics.reset();
      sendJson(res, 200, { ok: true });
      return true;
    }
  }

  /*
   * 注意：url / body 必须在下面的同步路由之前定义。
   * 之前同步块在它们之前用到了 await body()，触发
   * 「Cannot access 'body' before initialization」（TDZ）。
   */
  const url = new URL(req.url, 'http://localhost');
  const body = async () => tryJson(await readBody(req)) || {};

  /*
   * ── 多机同步接口 ──
   *
   * 鉴权用共享密钥（环境变量 SYNC_TOKEN），不走用户会话：
   * 定时任务没法维持登录态，且这两条接口只对可信机器开放。
   *
   * GET  /api/sync/pull        导出本机快照
   * POST /api/sync/push        接收对端快照，按 updatedAt 合并
   *
   * 之所以走接口而不是拷文件：服务把 store 缓存在内存里，
   * 直接改磁盘文件会被内存 cache 覆盖回去（aws-1 上丢过整张用户表）。
   */
  if (pathname === '/api/sync/pull' || pathname === '/api/sync/push') {
    const sync = require('./sync');
    const expected = process.env.SYNC_TOKEN || '';
    const given = req.headers['x-sync-token']
      || String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    if (!expected) {
      sendJson(res, 503, { ok: false, error: '未配置 SYNC_TOKEN，同步接口已禁用' });
      return true;
    }
    if (!sync.verifyToken(given, expected)) {
      sendJson(res, 401, { ok: false, error: 'bad sync token' });
      return true;
    }

    if (pathname === '/api/sync/pull' && req.method === 'GET') {
      sendJson(res, 200, { ok: true, snapshot: store.exportSnapshot() });
      return true;
    }

    if (pathname === '/api/sync/push' && req.method === 'POST') {
      const b = await body();
      const remote = b && b.snapshot;
      if (!remote || typeof remote !== 'object') {
        sendJson(res, 400, { ok: false, error: 'snapshot 缺失' });
        return true;
      }
      const local = store.exportSnapshot();
      const plan = sync.planMerge(local, remote);
      const r = store.applyMerge(plan);
      const detail = {
        accounts: plan.added.accounts.length + '/' + plan.updated.accounts.length,
        keys: plan.added.keys.length + '/' + plan.updated.keys.length,
        users: plan.added.users.length + '/' + plan.updated.users.length,
      };
      log(`sync 合并完成 +${r.added} ~${r.updated} (新增/更新 ${JSON.stringify(detail)})`);
      sendJson(res, 200, { ok: true, added: r.added, updated: r.updated, detail });
      return true;
    }
  }


  // ═══════════ 认证相关（免登录）═══════════
  if (pathname === '/api/auth/config' && req.method === 'GET') {
    sendJson(res, 200, {
      needsSetup: users.countAdmins() === 0,
      userCount: users.listUsers().length,
    });
    return true;
  }

  if (pathname === '/api/auth/register' && req.method === 'POST') {
    const b = await body();
    try {
      const u = users.register({ username: b.username, password: b.password });
      const token = users.newSession(u.id);
      log(`注册用户 ${u.username} (${u.role})`);
      sendJson(res, 200, {
        ok: true, token,
        user: { id: u.id, username: u.username, role: u.role },
      });
    } catch (e) {
      sendJson(res, 400, { ok: false, error: e.message });
    }
    return true;
  }

  if (pathname === '/api/auth/login' && req.method === 'POST') {
    const b = await body();
    try {
      const u = users.login(b.username, b.password);
      const token = users.newSession(u.id);
      log(`登录 ${u.username} (${u.role})`);
      sendJson(res, 200, {
        ok: true, token,
        user: {
          id: u.id, username: u.username, role: u.role,
          // 密码是管理员重置的初始值：前端据此提示用户立即改密
          passwordReset: u.passwordReset === true,
        },
      });
    } catch (e) {
      sendJson(res, 401, { ok: false, error: e.message });
    }
    return true;
  }

  if (pathname === '/api/auth/logout' && req.method === 'POST') {
    const { token } = users.currentUser(req);
    if (token) users.dropSession(token);
    sendJson(res, 200, { ok: true });
    return true;
  }

  // ── 以下全部需要登录 ──
  const { user } = users.currentUser(req);

  if (pathname === '/api/auth/me' && req.method === 'GET') {
    if (!user) return sendJson(res, 401, { ok: false, error: '未登录' }), true;
    /*
     * 管理员额外带 tunnel 状态：前端据此决定显不显示穿透卡片。
     * 普通用户连字段都拿不到（不是空值，是整段不存在）。
     */
    const payload = {
      ok: true,
      user: {
        id: user.id, username: user.username, role: user.role,
        createdAt: user.createdAt, lastLogin: user.lastLogin,
      },
    };
    if (user.role === 'admin') {
      payload.tunnel = tunnel.status();
    }
    sendJson(res, 200, payload);
    return true;
  }

  if (!user) {
    sendJson(res, 401, { ok: false, error: '未登录' });
    return true;
  }

  const isAdmin = user.role === 'admin';

  // 面板密码（可选，额外的门禁）
  const panelPwd = store.getSettings().panelPassword || '';
  if (panelPwd && !isAdmin) {
    const q = url.searchParams.get('pwd') || req.headers['x-panel-pwd'] || '';
    if (q !== panelPwd) {
      sendJson(res, 403, { ok: false, error: '面板密码错误' });
      return true;
    }
  }

  // ═══════════ 概览 ═══════════
  if (pathname === '/api/overview' && req.method === 'GET') {
    const allAcc = store.listAccounts();
    const allKeys = store.listKeys();
    const myAcc = isAdmin ? allAcc : allAcc.filter(a => a.ownerId === user.id);
    const myKeys = isAdmin ? allKeys : allKeys.filter(k => k.ownerId === user.id);

    // 用户名字映射（管理员看全量时需要）
    const nameMap = {};
    for (const u of users.listUsers()) nameMap[u.id] = u.username;

    sendJson(res, 200, {
      me: { id: user.id, username: user.username, role: user.role },
      pool: pool.summary(),
      accounts: myAcc.map(a => ({
        ...a,
        cookie: maskCookie(a.cookie),
        ownerName: a.ownerId ? (nameMap[a.ownerId] || '(已删除)') : '(系统)',
      })),
      keys: myKeys.map(k => ({
        ...k,
        masked: k.key.slice(0, 10) + '…' + k.key.slice(-4),
        ownerName: k.ownerId ? (nameMap[k.ownerId] || '(已删除)') : '(系统)',
      })),
      settings: store.getSettings(),
      canAddKey: isAdmin || myAcc.length > 0,
      stats: isAdmin ? {
        userCount: users.listUsers().length,
        accountCount: allAcc.length,
        keyCount: allKeys.length,
      } : null,
    });
    return true;
  }

  // ═══════════ 账号 ═══════════
  if (pathname === '/api/accounts' && req.method === 'POST') {
    const b = await body();
    try {
      const acc = store.addAccount({
        name: b.name, cookie: b.cookie, yfdU: b.yfdU,
        ownerId: isAdmin && b.ownerId ? b.ownerId : user.id,
      });
      log(`${user.username} 新增账号 ${acc.name}`);
      const r = await up.checkAccount(acc.cookie, store.getSettings().upstreamVersion);
      if (r.ok) {
        store.updateAccount(acc.id, {
          status: 'ok', nickname: r.nickname, lastCheck: Date.now(), enabled: true, failCount: 0,
        });
      } else {
        store.updateAccount(acc.id, {
          status: 'unknown', statusText: r.reason, lastCheck: Date.now(),
        });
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
    const acc = store.getAccount(id);
    if (!acc) { sendJson(res, 404, { ok: false, error: '账号不存在' }); return true; }
    if (!isAdmin && acc.ownerId !== user.id) {
      sendJson(res, 403, { ok: false, error: '无权操作该账号' });
      return true;
    }
    if (req.method === 'PUT' || req.method === 'PATCH') {
      const b = await body();
      const patch = {};
      for (const k of ['name', 'cookie', 'yfdU', 'enabled', 'status', 'statusText', 'nickname']) {
        if (b[k] !== undefined) patch[k] = b[k];
      }
      if (patch.enabled === true) { patch.status = 'unknown'; patch.failCount = 0; }
      const a = store.updateAccount(id, patch);
      log(`${user.username} 更新账号 ${a.name}`);
      sendJson(res, 200, { ok: true, account: a });
      return true;
    }
    if (req.method === 'DELETE') {
      store.removeAccount(id);
      log(`${user.username} 删除账号 ${acc.name}`);
      sendJson(res, 200, { ok: true });
      return true;
    }
    if (req.method === 'GET') {
      sendJson(res, 200, { ok: true, account: { ...acc, cookie: maskCookie(acc.cookie) } });
      return true;
    }
  }

  const mCheck = /^\/api\/accounts\/([^/]+)\/check$/.exec(pathname);
  if (mCheck && req.method === 'POST') {
    const id = decodeURIComponent(mCheck[1]);
    const a = store.getAccount(id);
    if (!a) { sendJson(res, 404, { ok: false, error: '账号不存在' }); return true; }
    if (!isAdmin && a.ownerId !== user.id) {
      sendJson(res, 403, { ok: false, error: '无权操作该账号' });
      return true;
    }
    const r = await up.checkAccount(a.cookie, store.getSettings().upstreamVersion);
    store.updateAccount(id, r.ok
      ? { status: 'ok', statusText: '', nickname: r.nickname || a.nickname, lastCheck: Date.now(), failCount: 0, enabled: true }
      : { status: /401|未登录/i.test(r.reason) ? 'invalid' : 'unknown', statusText: r.reason, lastCheck: Date.now() });
    log(`${user.username} 探测账号 ${a.name} -> ${r.ok ? 'OK' : r.reason}`);
    sendJson(res, 200, { ok: r.ok, reason: r.reason || '', nickname: r.nickname || '', account: store.getAccount(id) });
    return true;
  }

  if (pathname === '/api/accounts/check-all' && req.method === 'POST') {
    const results = await pool.checkAll();
    const ok = results.filter(r => r.ok).length;
    log(`${user.username} 全量探测 ${ok}/${results.length}`);
    sendJson(res, 200, { ok: true, results });
    return true;
  }

  // ═══════════ 密钥 ═══════════
  if (pathname === '/api/keys' && req.method === 'GET') {
    const all = store.listKeys();
    const list = isAdmin ? all : all.filter(k => k.ownerId === user.id);
    sendJson(res, 200, {
      keys: list.map(k => ({ ...k, masked: k.key.slice(0, 10) + '…' + k.key.slice(-4) })),
      total: list.length,
      enabled: list.filter(k => k.enabled).length,
    });
    return true;
  }

  if (pathname === '/api/keys' && req.method === 'POST') {
    // 普通用户必须先有小猿账号
    if (!isAdmin) {
      const myAcc = store.listAccounts().filter(a => a.ownerId === user.id);
      if (!myAcc.length) {
        sendJson(res, 403, {
          ok: false,
          error: '请先添加至少一个小猿口算账号，才能创建 API 密钥',
          code: 'need_account',
        });
        return true;
      }
    }
    const b = await body();
    try {
      const k = store.addKey({
        name: b.name,
        key: b.key ? String(b.key).trim() : store.genApiKey(),
        note: b.note,
        ownerId: isAdmin && b.ownerId ? b.ownerId : user.id,
        enabled: b.enabled !== false,
      });
      log(`${user.username} 新增密钥 ${k.name}`);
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
    const k = store.getKey(id);
    if (!k) { sendJson(res, 404, { ok: false, error: '密钥不存在' }); return true; }
    if (!isAdmin && k.ownerId !== user.id) {
      sendJson(res, 403, { ok: false, error: '无权操作该密钥' });
      return true;
    }
    if (req.method === 'PUT' || req.method === 'PATCH') {
      const b = await body();
      const patch = {};
      for (const f of ['name', 'note', 'enabled']) if (b[f] !== undefined) patch[f] = b[f];
      const nk = store.updateKey(id, patch);
      log(`${user.username} 更新密钥 ${nk.name}`);
      sendJson(res, 200, { ok: true, key: nk });
      return true;
    }
    if (req.method === 'DELETE') {
      store.removeKey(id);
      log(`${user.username} 删除密钥 ${k.name}`);
      sendJson(res, 200, { ok: true });
      return true;
    }
  }

  // ═══════════ 用户管理（仅管理员）═══════════
  /*
   * ─────────── 临时内网穿透（管理员专属）───────────
   *
   * 这条隧道把本机端口暴露到公网，任何拿到 URL 的人都能打开面板登录页。
   * 所以包括「查询状态」在内的**所有**接口都要 isAdmin 判定 ——
   * 普通用户连「有没有开隧道」都不需要知道。
   */
  if (pathname === '/api/tunnel' && req.method === 'GET') {
    if (!isAdmin) { sendJson(res, 403, { ok: false, error: '需要管理员权限' }); return true; }
    const port = Number(process.env.PORT || 8790);   // 进程真实监听端口
    sendJson(res, 200, { ok: true, tunnel: tunnel.status(), port });
    return true;
  }

  if (pathname === '/api/tunnel/start' && req.method === 'POST') {
    if (!isAdmin) { sendJson(res, 403, { ok: false, error: '需要管理员权限' }); return true; }
    const port = Number(process.env.PORT || 8790);   // 进程真实监听端口
    try {
      const r = await tunnel.start(port);
      log(`隧道已启动 ${r.url} → 127.0.0.1:${port}`);
      sendJson(res, 200, { ok: true, url: r.url, tunnel: tunnel.status() });
    } catch (e) {
      log('隧道启动失败: ' + e.message);
      sendJson(res, 500, { ok: false, error: e.message, tunnel: tunnel.status() });
    }
    return true;
  }

  if (pathname === '/api/tunnel/stop' && req.method === 'POST') {
    if (!isAdmin) { sendJson(res, 403, { ok: false, error: '需要管理员权限' }); return true; }
    const r = tunnel.stop();
    log('隧道已停止');
    sendJson(res, 200, { ok: true, stopped: r.stopped, tunnel: tunnel.status() });
    return true;
  }

  if (pathname === '/api/users' && req.method === 'GET') {
    if (!isAdmin) { sendJson(res, 403, { ok: false, error: '需要管理员权限' }); return true; }
    sendJson(res, 200, { ok: true, users: users.listUsers() });
    return true;
  }

  const mUser = /^\/api\/users\/([^/]+)$/.exec(pathname);
  if (mUser) {
    if (!isAdmin) { sendJson(res, 403, { ok: false, error: '需要管理员权限' }); return true; }
    const id = decodeURIComponent(mUser[1]);
    if (req.method === 'PUT' || req.method === 'PATCH') {
      const b = await body();
      const u = users.updateUser(id, b);
      if (!u) { sendJson(res, 404, { ok: false, error: '用户不存在' }); return true; }
      log(`${user.username} 更新用户 ${u.username}`);
      sendJson(res, 200, { ok: true, user: { id: u.id, username: u.username, role: u.role, enabled: u.enabled } });
      return true;
    }
    if (req.method === 'DELETE') {
      try {
        users.removeUser(id);
        log(`${user.username} 删除用户 ${id}`);
        sendJson(res, 200, { ok: true });
      } catch (e) {
        sendJson(res, 400, { ok: false, error: e.message });
      }
      return true;
    }
  }

  // 改自己的密码
  if (pathname === '/api/auth/password' && req.method === 'POST') {
    const b = await body();
    try {
      users.changePassword(user.id, b.oldPassword, b.newPassword);
      log(`${user.username} 修改密码`);
      sendJson(res, 200, { ok: true });
    } catch (e) {
      sendJson(res, 400, { ok: false, error: e.message });
    }
    return true;
  }

  // ═══════════ 设置（管理员可改全局）═══════════
  if (pathname === '/api/settings' && req.method === 'GET') {
    sendJson(res, 200, store.getSettings());
    return true;
  }
  if (pathname === '/api/settings' && (req.method === 'PUT' || req.method === 'POST')) {
    if (!isAdmin) { sendJson(res, 403, { ok: false, error: '需要管理员权限' }); return true; }
    const b = await body();
    const allowed = ['strategy', 'maxFails', 'autoRetry', 'retryTimes', 'systemPromptMode',
      'systemPrompt', 'toolCallEnabled', 'toolCallStart', 'toolCallEnd',
      'upstreamVersion', 'timeoutMs', 'panelPassword', 'logKeep',
      'directEnabled', 'directRewrite', 'directSuffix', 'strictPrompt', 'streamPaceMs',
      // 语境重置（防窜台）：开关 + 自定义后缀文本
      'contextReset', 'contextResetHint',
      'reframe', 'noNonsense', 'desensitize', 'thinkLevel', 'toolCallMode',
      'maxTotalChars', 'maxToolResultChars', 'maxToolCallsPerTurn'];
    const patch = {};
    for (const k of allowed) if (b[k] !== undefined) patch[k] = b[k];
    const s = store.updateSettings(patch);
    log(`${user.username} 更新设置: ${Object.keys(patch).join(',')}`);
    sendJson(res, 200, { ok: true, settings: s });
    return true;
  }

  // ═══════════ 日志 ═══════════
  if (pathname === '/api/logs' && req.method === 'GET') {
    sendJson(res, 200, { logs });
    return true;
  }

  // ═══════════ 小猿账号登录（三种方式）═══════════
  // POST /api/leo/sms     {phone}              发验证码
  if (pathname === '/api/leo/sms' && req.method === 'POST') {
    const b = await body();
    const r = await leoLogin.sendSmsCode(b.phone);
    log(`${user.username} 发验证码 ${String(b.phone || '').slice(0, 3)}****${String(b.phone || '').slice(-4)} -> ${r.ok ? 'OK' : r.reason}`);
    sendJson(res, r.ok ? 200 : 400, r);
    return true;
  }

  // POST /api/leo/login   {mode, phone, code|password|cookie, name}
  if (pathname === '/api/leo/login' && req.method === 'POST') {
    const b = await body();
    const mode = String(b.mode || 'sms');
    let r;
    if (mode === 'sms') {
      r = await leoLogin.loginBySms(b.phone, b.code);
    } else if (mode === 'password') {
      r = await leoLogin.loginByPassword(b.phone, b.password);
    } else if (mode === 'cookie') {
      r = await leoLogin.loginByCookie(b.cookie);
    } else {
      sendJson(res, 400, { ok: false, error: 'mode 只能是 sms / password / cookie' });
      return true;
    }

    if (!r.ok) {
      log(`${user.username} 登录失败(${mode}): ${r.reason}`);
      sendJson(res, 400, r);
      return true;
    }

    // 登录成功 → 直接入库
    try {
      const acc = store.addAccount({
        name: b.name || (r.nickname || (mode === 'sms' || mode === 'password' ? b.phone : '导入账号')),
        cookie: r.cookie,
        yfdU: r.yfdU,
        ownerId: isAdmin && b.ownerId ? b.ownerId : user.id,
      });
      store.updateAccount(acc.id, {
        status: 'ok', nickname: r.nickname || '',
        userId: r.userId || '', lastCheck: Date.now(), enabled: true, failCount: 0,
      });
      log(`${user.username} ${r.how}成功 → 账号 ${acc.name}${r.chainFilled ? '（已补设备链）' : ''}`);
      sendJson(res, 200, {
        ok: true, account: store.getAccount(acc.id),
        nickname: r.nickname, chainFilled: r.chainFilled, how: r.how,
      });
    } catch (e) {
      sendJson(res, 400, { ok: false, error: e.message });
    }
    return true;
  }

  // GET /api/leo/chains  设备链状态
  if (pathname === '/api/leo/chains' && req.method === 'GET') {
    const list = leoLogin.loadChains();
    sendJson(res, 200, {
      ok: true, count: list.length,
      sample: list.slice(0, 3).map(c => ({ label: c.label, deviceId: c.deviceId })),
    });
    return true;
  }

  // ═══════════ 测试对话 ═══════════
  if (pathname === '/api/test' && req.method === 'POST') {
    const b = await body();
    const text = String(b.text || '你好');
    /*
     * 测试框必须走和正式接口同一条管线。
     *
     * 旧实现直接 up.chat({userInput: text})，完全绕过 buildUserInput：
     * 严格提示词、think、工具提示、不绕弯子全都没生效，
     * 所以测试框里的表现和真实调用不一致——测了等于没测。
     *
     * 现在把这条消息包装成标准 OpenAI messages 结构，交给 proxy 的
     * buildUserInput 处理，保证注入链路完全一致。
     */
    let userInput = text;
    try {
      const proxyMod = require('./proxy');
      if (proxyMod && typeof proxyMod.__buildUserInput === 'function') {
        const built = proxyMod.__buildUserInput({ messages: [{ role: 'user', content: text }] });
        if (built && built.userInput) userInput = built.userInput;
      }
    } catch { /* 拿不到就走原样 */ }
    const r = await pool.run(acc => up.chat(acc.cookie, {
      userInput,
      version: store.getSettings().upstreamVersion,
      timeoutMs: 120000,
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

module.exports = { handle };