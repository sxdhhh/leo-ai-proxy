'use strict';
/* 小猿 AI 号池面板 前端 */

const TOKEN_KEY = 'leo_panel_token';
let TOKEN = localStorage.getItem(TOKEN_KEY) || '';
let ME = null;
let OVERVIEW = null;
let AUTH_TAB = 'login';
let ADD_TAB = 'sms';

// ─────────── 基础 ───────────
function $(id) { return document.getElementById(id); }
function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, c =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '"', "'": '&#39;' }[c]));
}
function toast(msg, type, ms) {
  const el = $('toast');
  el.textContent = msg;
  el.className = 'toast show ' + (type || '');
  clearTimeout(el._t);
  // 第三参数可自定义停留时长，默认 2800ms；重要提示（如改密）用更长
  el._t = setTimeout(() => { el.className = 'toast ' + (type || ''); }, ms || 2800);
}
function fmtTime(ts) {
  if (!ts) return '-';
  const d = new Date(ts), p = n => String(n).padStart(2, '0');
  return `${d.getMonth() + 1}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** 统一请求：自动带 token（这是 401 的根因修复点） */
async function api(path, opts) {
  const o = Object.assign({ headers: {} }, opts || {});
  o.headers = Object.assign({ 'Content-Type': 'application/json' }, o.headers || {});
  if (TOKEN) o.headers['Authorization'] = 'Bearer ' + TOKEN;

  const r = await fetch(path, o);
  let data = null;
  try { data = await r.json(); } catch { data = null; }

  if (r.status === 401) {
    // token 失效 → 回登录页
    TOKEN = '';
    localStorage.removeItem(TOKEN_KEY);
    showLogin();
    throw new Error((data && (data.error || data.message)) || '未登录');
  }
  if (!r.ok) {
    const msg = (data && (data.error || data.message)) || ('HTTP ' + r.status);
    throw new Error(msg);
  }
  return data;
}

// ─────────── 登录页 ───────────
function showLogin() {
  $('loginPage').style.display = 'flex';
  $('mainPage').style.display = 'none';
}
function showMain() {
  $('loginPage').style.display = 'none';
  $('mainPage').style.display = 'block';
}

function setAuthTab(tab) {
  AUTH_TAB = tab;
  document.querySelectorAll('#authTabs .tab').forEach(b => {
    b.classList.toggle('active', b.dataset.tab === tab);
  });
  $('regPass2Wrap').style.display = tab === 'register' ? 'block' : 'none';
  $('authBtn').textContent = tab === 'register' ? '注册' : '登录';
  $('authMsg').textContent = '';
}

async function doAuth() {
  const name = $('auName').value.trim();
  const pass = $('auPass').value;
  const msg = $('authMsg');
  msg.textContent = '';

  if (!name || !pass) { msg.textContent = '请填写用户名和密码'; return; }
  if (AUTH_TAB === 'register') {
    if (pass !== $('auPass2').value) { msg.textContent = '两次密码不一致'; return; }
    if (pass.length < 6) { msg.textContent = '密码至少 6 位'; return; }
  }

  $('authBtn').disabled = true;
  try {
    const path = AUTH_TAB === 'register' ? '/api/auth/register' : '/api/auth/login';
    const r = await api(path, { method: 'POST', body: JSON.stringify({ username: name, password: pass }) });
    TOKEN = r.token;
    localStorage.setItem(TOKEN_KEY, TOKEN);
    ME = r.user;
    toast(AUTH_TAB === 'register' ? '注册成功' : '登录成功', 'ok');
    await enterMain();
  } catch (e) {
    /*
     * 登录失败的提示。
     *
     * 后端对「密码被重置过」的账号返回专门文案（PASSWORD_RESET），
     * 渲染成醒目样式，避免用户以为是自己记错密码。
     */
    const txt = e.message || '登录失败';
    if (/重置|初始密码/.test(txt)) {
      msg.innerHTML = '<span class="warn-inline">' + esc(txt) + '</span>';
    } else {
      msg.textContent = txt;
    }
  } finally {
    $('authBtn').disabled = false;
  }
}

// ─────────── 修改密码 ───────────
function openPwdBox() {
  $('pwdBox').style.display = 'block';
  $('pwdMsg').textContent = '';
  $('pwdOld').value = '';
  $('pwdNew').value = '';
  $('pwdNew2').value = '';
  $('pwdOld').focus();
}
function closePwdBox() {
  $('pwdBox').style.display = 'none';
}
async function submitPwd() {
  const msg = $('pwdMsg');
  msg.textContent = '';
  const oldPwd = $('pwdOld').value;
  const newPwd = $('pwdNew').value;
  const newPwd2 = $('pwdNew2').value;
  if (!oldPwd) { msg.textContent = '请输入当前密码'; return; }
  if (newPwd.length < 6) { msg.textContent = '新密码至少 6 位'; return; }
  if (newPwd !== newPwd2) { msg.textContent = '两次输入的新密码不一致'; return; }
  if (newPwd === oldPwd) { msg.textContent = '新密码不能和当前密码相同'; return; }
  $('pwdBtn').disabled = true;
  try {
    await api('/api/auth/password', {
      method: 'POST',
      body: JSON.stringify({ oldPassword: oldPwd, newPassword: newPwd }),
    });
    closePwdBox();
    toast('密码已修改', 'ok');
  } catch (e) {
    msg.textContent = e.message;
  } finally {
    $('pwdBtn').disabled = false;
  }
}

async function doLogout() {
  try { await api('/api/auth/logout', { method: 'POST' }); } catch { /* 忽略 */ }
  TOKEN = '';
  localStorage.removeItem(TOKEN_KEY);
  ME = null;
  stopDash();   // 停掉看板轮询，避免登出后还在空转
  showLogin();
  toast('已退出');
}

// ─────────── 主面板 ───────────
async function enterMain() {
  showMain();
  $('whoami').textContent = ME.username + (ME.role === 'admin' ? ' · 管理员' : '');
  $('usersCard').style.display = ME.role === 'admin' ? 'block' : 'none';
  $('settingsCard').style.display = ME.role === 'admin' ? 'block' : 'none';
  $('tunnelCard').style.display = ME.role === 'admin' ? 'block' : 'none';
  /*
   * 密码是管理员重置的初始值 → 登录后立刻提醒改密。
   *
   * 这些账号是在服务器维护中重建的，用的是统一初始密码。
   * 提醒放在登录成功之后，不打断登录流程；改完密码后后端会清掉这个标记，
   * 下次登录就不再提示。
   */
  if (ME.passwordReset === true) {
    setTimeout(() => {
      toast('你的密码是管理员设置的初始密码，请立即点右上角「修改密码」改成自己的', 'err', 8000);
      openPwdBox();
    }, 400);
  }
  await loadOverview();
  if (ME.role === 'admin') await loadUsers();
await loadLogs();
  await loadChainInfo();
  // 看板：登录后开始 5 秒轮询，登出时停掉（避免后台空转）
  startDash();
}

async function loadOverview() {
  try {
    OVERVIEW = await api('/api/overview');
    renderStats();
    renderAccounts();
    renderKeys();
    if (ME.role === 'admin') fillSettings(OVERVIEW.settings);
  } catch (e) {
    if (e.message !== '未登录') toast('加载失败: ' + e.message, 'err');
  }
}

function renderStats() {
  const p = OVERVIEW.pool;
  const items = [
    { n: p.total, l: '账号总数' },
    { n: p.enabled, l: '已启用' },
    { n: p.ok, l: '状态正常' },
    { n: p.invalid, l: '已失效' },
    { n: p.totalUse, l: '累计调用' },
  ];
  if (OVERVIEW.stats) {
    items.push({ n: OVERVIEW.stats.userCount, l: '用户数' });
  }
  $('stats').innerHTML = items.map(x =>
    `<div class="stat"><div class="n">${x.n}</div><div class="l">${x.l}</div></div>`).join('');
  $('poolTag').textContent = p.strategy;
}

function statusBadge(a) {
  if (!a.enabled) return '<span class="badge b-dim">已停用</span>';
  if (a.status === 'ok') return '<span class="badge b-ok">正常</span>';
  if (a.status === 'invalid') return '<span class="badge b-err">失效</span>';
  return '<span class="badge b-warn">未验证</span>';
}

function renderAccounts() {
  const tb = $('accBody');
  const list = OVERVIEW.accounts;
  if (!list.length) {
    tb.innerHTML = '<tr><td colspan="5" class="empty">还没有账号。点「+ 添加账号」，支持短信/密码/Cookie 三种方式</td></tr>';
    return;
  }
  tb.innerHTML = list.map(a => `
    <tr>
      <td>
        <div>${esc(a.name)}</div>
        <div class="mono">${esc(a.nickname || '')} ${esc(a.userId || a.yfdU || '')}</div>
      </td>
      <td>${statusBadge(a)}</td>
      <td>${a.useCount}</td>
      <td>
        <div class="mono">${esc(a.ownerName || '-')}</div>
        <div class="mono">${fmtTime(a.lastUsed)}</div>
        ${a.statusText ? `<div class="mono" style="color:var(--err)">${esc(String(a.statusText).slice(0, 40))}</div>` : ''}
      </td>
      <td>
        <button class="btn-sm ghost" onclick="checkOne('${a.id}')">探测</button>
        <button class="btn-sm ghost" onclick="toggleAcc('${a.id}',${!a.enabled})">${a.enabled ? '停用' : '启用'}</button>
        <button class="btn-sm danger" onclick="delAcc('${a.id}','${esc(a.name)}')">删除</button>
      </td>
    </tr>`).join('');
}

function renderKeys() {
  const tb = $('keyBody');
  const list = OVERVIEW.keys || [];
  $('keyTag').textContent = list.filter(k => k.enabled).length + '/' + list.length + ' 启用';

  // 普通用户没有账号时的提示
  const warn = $('keyWarn');
  if (!OVERVIEW.canAddKey) {
    warn.style.display = 'block';
    warn.textContent = '需要先添加至少一个小猿口算账号，才能创建 API 密钥。';
  } else {
    warn.style.display = 'none';
  }

  if (!list.length) {
    tb.innerHTML = '<tr><td colspan="4" class="empty">还没有密钥。空池时 API 不校验，任何人可访问</td></tr>';
    return;
  }
  tb.innerHTML = list.map(k => `
    <tr>
      <td>
        <div>${esc(k.name)}</div>
        ${k.note ? `<div class="mono">${esc(k.note)}</div>` : ''}
      </td>
      <td><span class="mono">${esc(k.masked)}</span></td>
      <td>${k.useCount}</td>
      <td>
        <button class="btn-sm ghost" onclick="copyKey('${k.id}')">复制</button>
        <button class="btn-sm ghost" onclick="toggleKey('${k.id}',${!k.enabled})">${k.enabled ? '停用' : '启用'}</button>
        <button class="btn-sm danger" onclick="delKey('${k.id}','${esc(k.name)}')">删除</button>
      </td>
    </tr>`).join('');
}

// ─────────── 添加账号（三种方式）───────────
function showAdd() { $('addBox').style.display = 'block'; }
function hideAdd() {
  $('addBox').style.display = 'none';
  ['addName', 'smsPhone', 'smsCode', 'pwdPhone', 'pwdPass', 'addCookie'].forEach(id => {
    const el = $(id); if (el) el.value = '';
  });
}
function setAddTab(tab) {
  ADD_TAB = tab;
  document.querySelectorAll('#addTabs .tab').forEach(b => {
    b.classList.toggle('active', b.dataset.tab === tab);
  });
  $('paneSms').style.display = tab === 'sms' ? 'block' : 'none';
  $('panePwd').style.display = tab === 'password' ? 'block' : 'none';
  $('paneCookie').style.display = tab === 'cookie' ? 'block' : 'none';
  $('addSubmit').textContent = tab === 'cookie' ? '导入并添加' : '登录并添加';
}

let smsCountdown = 0;
async function sendSms() {
  const phone = $('smsPhone').value.trim();
  if (!/^1[3-9]\d{9}$/.test(phone)) return toast('手机号格式不对', 'err');
  const btn = $('smsBtn');
  btn.disabled = true;
  try {
    await api('/api/leo/sms', { method: 'POST', body: JSON.stringify({ phone }) });
    toast('验证码已发送', 'ok');
    smsCountdown = 60;
    const tick = () => {
      if (smsCountdown <= 0) { btn.disabled = false; btn.textContent = '发送验证码'; return; }
      btn.textContent = smsCountdown + 's';
      smsCountdown--;
      setTimeout(tick, 1000);
    };
    tick();
  } catch (e) {
    toast('发送失败: ' + e.message, 'err');
    btn.disabled = false;
  }
}

async function submitAdd() {
  const name = $('addName').value.trim();
  let body;
  if (ADD_TAB === 'sms') {
    const phone = $('smsPhone').value.trim();
    const code = $('smsCode').value.trim();
    if (!phone || !code) return toast('请填手机号和验证码', 'err');
    body = { mode: 'sms', phone, code, name };
  } else if (ADD_TAB === 'password') {
    const phone = $('pwdPhone').value.trim();
    const password = $('pwdPass').value;
    if (!phone || !password) return toast('请填手机号和密码', 'err');
    body = { mode: 'password', phone, password, name };
  } else {
    const cookie = $('addCookie').value.trim();
    if (!cookie) return toast('请粘贴 Cookie', 'err');
    body = { mode: 'cookie', cookie, name };
  }

  const btn = $('addSubmit');
  btn.disabled = true;
  btn.textContent = '登录中…';
  try {
    const r = await api('/api/leo/login', { method: 'POST', body: JSON.stringify(body) });
    toast(`添加成功：${r.nickname || r.account.name}${r.chainFilled ? '（已补设备链）' : ''}`, 'ok');
    hideAdd();
    await loadOverview();
  } catch (e) {
    toast('添加失败: ' + e.message, 'err');
  } finally {
    btn.disabled = false;
    btn.textContent = ADD_TAB === 'cookie' ? '导入并添加' : '登录并添加';
  }
}

async function checkOne(id) {
  toast('探测中…');
  try {
    const r = await api('/api/accounts/' + id + '/check', { method: 'POST' });
    toast(r.ok ? '正常 ' + (r.nickname || '') : '失败：' + r.reason, r.ok ? 'ok' : 'err');
    await loadOverview();
  } catch (e) { toast('探测失败: ' + e.message, 'err'); }
}

async function checkAll() {
  toast('全量探测中…');
  try {
    const r = await api('/api/accounts/check-all', { method: 'POST' });
    const ok = r.results.filter(x => x.ok).length;
    toast(`完成：${ok}/${r.results.length} 正常`, ok ? 'ok' : 'err');
    await loadOverview();
  } catch (e) { toast('探测失败: ' + e.message, 'err'); }
}

async function toggleAcc(id, enabled) {
  try {
    await api('/api/accounts/' + id, { method: 'PUT', body: JSON.stringify({ enabled }) });
    toast(enabled ? '已启用' : '已停用', 'ok');
    await loadOverview();
  } catch (e) { toast('操作失败: ' + e.message, 'err'); }
}

async function delAcc(id, name) {
  if (!confirm('确定删除账号「' + name + '」？')) return;
  try {
    await api('/api/accounts/' + id, { method: 'DELETE' });
    toast('已删除', 'ok');
    await loadOverview();
  } catch (e) { toast('删除失败: ' + e.message, 'err'); }
}

// ─────────── 密钥 ───────────
function showAddKey() { $('addKeyBox').style.display = 'block'; }
function hideAddKey() {
  $('addKeyBox').style.display = 'none';
  ['keyName', 'keyNote', 'keyValue'].forEach(id => { const el = $(id); if (el) el.value = ''; });
}
async function addKey() {
  const name = $('keyName').value.trim();
  const note = $('keyNote').value.trim();
  const key = $('keyValue').value.trim();
  try {
    const r = await api('/api/keys', { method: 'POST', body: JSON.stringify({ name, note, key }) });
    toast('已添加密钥', 'ok');
    hideAddKey();
    await loadOverview();
    if (r.key) copyText(r.key.key, true);
  } catch (e) { toast('添加失败: ' + e.message, 'err'); }
}
async function quickGenKey() {
  try {
    await api('/api/keys', { method: 'POST', body: JSON.stringify({ name: '密钥' + Date.now().toString(36) }) });
    toast('已生成', 'ok');
    await loadOverview();
  } catch (e) { toast('生成失败: ' + e.message, 'err'); }
}
async function toggleKey(id, enabled) {
  try {
    await api('/api/keys/' + id, { method: 'PUT', body: JSON.stringify({ enabled }) });
    toast(enabled ? '已启用' : '已停用', 'ok');
    await loadOverview();
  } catch (e) { toast('操作失败: ' + e.message, 'err'); }
}
async function delKey(id, name) {
  if (!confirm('确定删除密钥「' + name + '」？删除后立即失效。')) return;
  try {
    await api('/api/keys/' + id, { method: 'DELETE' });
    toast('已删除', 'ok');
    await loadOverview();
  } catch (e) { toast('删除失败: ' + e.message, 'err'); }
}
async function copyKey(id) {
  const k = (OVERVIEW.keys || []).find(x => x.id === id);
  if (!k) return;
  // 列表里是脱敏的，需要单取一次完整值
  try {
    const r = await api('/api/keys');
    const full = (r.keys || []).find(x => x.id === id);
    if (full) copyText(full.key);
  } catch (e) { toast('复制失败: ' + e.message, 'err'); }
}
function copyText(text, silent) {
  const done = () => toast(silent ? '密钥已复制' : '已复制', 'ok');
  if (navigator.clipboard && window.isSecureContext) {
    navigator.clipboard.writeText(text).then(done).catch(() => fallbackCopy(text, done));
  } else fallbackCopy(text, done);
}
function fallbackCopy(text, done) {
  const ta = document.createElement('textarea');
  ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
  document.body.appendChild(ta); ta.select();
  try { document.execCommand('copy'); done(); }
  catch { toast('复制失败，请手动选择', 'err'); }
  document.body.removeChild(ta);
}

// ─────────── 用户管理 ───────────
async function loadUsers() {
  try {
    const r = await api('/api/users');
    const tb = $('userBody');
    $('userTag').textContent = r.users.length + ' 人';
    tb.innerHTML = r.users.map(u => `
      <tr>
        <td>${esc(u.username)}</td>
        <td>${u.role === 'admin' ? '<span class="badge b-admin">管理员</span>' : '<span class="badge b-dim">普通</span>'}</td>
        <td class="mono">${u.accountCount} / ${u.keyCount}</td>
        <td class="mono">${fmtTime(u.lastLogin)}</td>
        <td>
          <button class="btn-sm ghost" onclick="toggleUser('${u.id}',${!u.enabled})">${u.enabled ? '禁用' : '启用'}</button>
          <button class="btn-sm ghost" onclick="setRole('${u.id}','${u.role === 'admin' ? 'user' : 'admin'}')">${u.role === 'admin' ? '降为普通' : '设为管理员'}</button>
          <button class="btn-sm danger" onclick="delUser('${u.id}','${esc(u.username)}')">删除</button>
        </td>
      </tr>`).join('');
  } catch (e) { /* 非管理员不显示 */ }
}
async function toggleUser(id, enabled) {
  try {
    await api('/api/users/' + id, { method: 'PUT', body: JSON.stringify({ enabled }) });
    toast(enabled ? '已启用' : '已禁用', 'ok');
    await loadUsers();
  } catch (e) { toast('失败: ' + e.message, 'err'); }
}
async function setRole(id, role) {
  try {
    await api('/api/users/' + id, { method: 'PUT', body: JSON.stringify({ role }) });
    toast('已修改角色', 'ok');
    await loadUsers();
  } catch (e) { toast('失败: ' + e.message, 'err'); }
}
async function delUser(id, name) {
  if (!confirm('确定删除用户「' + name + '」？其账号与密钥一并删除。')) return;
  try {
    await api('/api/users/' + id, { method: 'DELETE' });
    toast('已删除', 'ok');
    await loadUsers();
    await loadOverview();
  } catch (e) { toast('失败: ' + e.message, 'err'); }
}

// ─────────── 设置 ───────────
function fillSettings(s) {
  if (!s) return;
  $('sStrategy').value = s.strategy;
  $('sMaxFails').value = s.maxFails;
  $('sSysMode').value = s.systemPromptMode;
  $('sVersion').value = s.upstreamVersion;
  $('sSysPrompt').value = s.systemPrompt || '';
  $('sDirectOn').value = s.directEnabled !== false ? '1' : '0';
  $('sDirectRw').value = s.directRewrite !== false ? '1' : '0';
  $('sDirectSf').value = s.directSuffix !== false ? '1' : '0';
  $('sPanelPwd').value = s.panelPassword || '';
  $('sLogKeep').value = s.logKeep || 500;
}
async function saveSettings() {
  const body = {
    strategy: $('sStrategy').value,
    maxFails: Number($('sMaxFails').value),
    systemPromptMode: $('sSysMode').value,
    upstreamVersion: $('sVersion').value,
    systemPrompt: $('sSysPrompt').value,
    directEnabled: $('sDirectOn').value === '1',
    directRewrite: $('sDirectRw').value === '1',
    directSuffix: $('sDirectSf').value === '1',
    panelPassword: $('sPanelPwd').value,
    logKeep: Number($('sLogKeep').value) || 500,
  };
  try {
    await api('/api/settings', { method: 'PUT', body: JSON.stringify(body) });
    toast('设置已保存', 'ok');
  } catch (e) { toast('保存失败: ' + e.message, 'err'); }
}

// ─────────── 测试对话 ───────────
async function runTest(stream) {
  const text = $('testInput').value.trim();
  const out = $('testOut');
  out.className = 'testout show';
  out.textContent = '请求中…';

  if (!stream) {
    try {
      const r = await api('/api/test', { method: 'POST', body: JSON.stringify({ text }) });
      out.innerHTML = r.ok
        ? `<span class="ok">✓ 账号 ${esc(r.account)}</span>\n\n${esc(r.text)}`
        : `<span class="err">✗ ${esc(r.error || '失败')}</span>`;
    } catch (e) { out.innerHTML = `<span class="err">${esc(e.message)}</span>`; }
    return;
  }

  // 流式：直接打 /v1/chat/completions
  out.textContent = '';
  try {
    const resp = await fetch('/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + TOKEN },
      body: JSON.stringify({ model: 'deepseek-r1', stream: true, messages: [{ role: 'user', content: text }] }),
    });
    if (!resp.ok) { out.innerHTML = `<span class="err">HTTP ${resp.status}</span>`; return; }

    const reader = resp.body.getReader();
    const dec = new TextDecoder();
    let buf = '', content = '';
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 2);
        if (!line.startsWith('data: ')) continue;
        const p = line.slice(6);
        if (p === '[DONE]') continue;
        try {
          const o = JSON.parse(p);
          const d = o.choices && o.choices[0] && o.choices[0].delta;
          if (d && d.content) { content += d.content; out.textContent = content; }
        } catch { /* ignore */ }
      }
    }
    if (!content) out.textContent = '(无内容)';
  } catch (e) { out.innerHTML = `<span class="err">${esc(e.message)}</span>`; }
}

// ─────────── 日志：丝滑滚动（对齐 pk-node LogsScreen）───────────
const LOG_SCROLL_ANIMATION_THRESHOLD = 500;   // 距底 >500 直接跳，否则平滑动画
let logAutoScroll = true;                     // 用户上滑后关闭，滑回底部再开启
let logAnimating = false;

function initLogScroll() {
  const box = $('logs');
  if (!box || box._inited) return;
  box._inited = true;

  box.addEventListener('scroll', () => {
    if (logAnimating) return;                 // 动画中不判定，避免自我干扰
    const dist = box.scrollHeight - box.scrollTop - box.clientHeight;
    logAutoScroll = dist < 40;                // 回到底部附近就恢复自动滚动
  }, { passive: true });

  // 用户主动上滑（滚轮/触摸）时立刻停掉自动滚动
  box.addEventListener('wheel', e => {
    if (e.deltaY < 0) logAutoScroll = false;
  }, { passive: true });
  box.addEventListener('touchstart', () => { box._touchY = box.scrollTop; }, { passive: true });
  box.addEventListener('touchmove', () => {
    if (box._touchY != null && box.scrollTop < box._touchY - 4) logAutoScroll = false;
  }, { passive: true });
}

/** 平滑滚到底部。远距离直接跳，近距离用动画（同 pk-node 阈值策略）。 */
function scrollLogsToBottom(force) {
  const box = $('logs');
  if (!box) return;
  if (!force && !logAutoScroll) return;

  const dist = box.scrollHeight - box.scrollTop - box.clientHeight;
  if (dist <= 1) return;

  if (dist > LOG_SCROLL_ANIMATION_THRESHOLD) {
    box.scrollTop = box.scrollHeight;         // 太远，直接跳
    return;
  }

  // 近距离：逐帧平滑逼近，带缓动
  logAnimating = true;
  const start = box.scrollTop;
  const target = box.scrollHeight - box.clientHeight;
  const t0 = performance.now();
  const dur = Math.min(320, 120 + dist * 0.5);

  const step = now => {
    const p = Math.min(1, (now - t0) / dur);
    const ease = 1 - Math.pow(1 - p, 3);       // easeOutCubic
    box.scrollTop = start + (target - start) * ease;
    if (p < 1) {
      requestAnimationFrame(step);
    } else {
      box.scrollTop = target;
      logAnimating = false;
    }
  };
  requestAnimationFrame(step);
}

async function loadLogs(manual) {
  try {
    const r = await api('/api/logs');
    const box = $('logs');
    initLogScroll();

    if (!r.logs.length) {
      box.innerHTML = '<div class="empty">暂无日志</div>';
      $('logTag').textContent = '0 条';
      return;
    }

    // 记录渲染前是否在底部
    const wasBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 40;
    const keep = manual ? true : (logAutoScroll || wasBottom);

    box.innerHTML = r.logs.slice().reverse().map(l => {
      const cls = /ERROR|失败/.test(l) ? 'e' : (/警告|⚠/.test(l) ? 'w' : '');
      return `<div class="${cls}">${esc(l)}</div>`;
    }).join('');
    $('logTag').textContent = r.logs.length + ' 条';

    if (keep) {
      logAutoScroll = true;
      scrollLogsToBottom(manual === true);
    }
  } catch { /* 静默 */ }
}

// ─────────── 设备链信息 ───────────
async function loadChainInfo() {
  try {
    const r = await api('/api/leo/chains');
    $('chainHint').textContent = r.count
      ? `内置设备链 ${r.count} 条可用（登录后自动补齐缺失的 ks_*）`
      : '⚠ 未找到内置设备链，登录后可能缺少 ks_* 导致出题 400';
  } catch { /* 忽略 */ }
}

// ─────────── 初始化 ───────────
function bindEvents() {
  document.querySelectorAll('#authTabs .tab').forEach(b => {
    b.onclick = () => setAuthTab(b.dataset.tab);
  });
  document.querySelectorAll('#addTabs .tab').forEach(b => {
    b.onclick = () => setAddTab(b.dataset.tab);
  });
  $('authBtn').onclick = doAuth;
  $('auPass').addEventListener('keydown', e => { if (e.key === 'Enter') doAuth(); });
  $('auPass2').addEventListener('keydown', e => { if (e.key === 'Enter') doAuth(); });
}

async function boot() {
  bindEvents();
  setAuthTab('login');
  setAddTab('sms');

  if (!TOKEN) { showLogin(); return; }
  try {
    const r = await api('/api/auth/me');
    ME = r.user;
    await enterMain();
  } catch {
    showLogin();
  }
}

boot();
/* ═══════════ 请求看板 ═══════════ */
const DASH_COLORS = ['#4aa96c','#e2564a','#d99a2b','#4a8fe2','#9a6ce2','#3fb8af','#e2864a','#8c8c8c'];

function fmtMs(ms) {
  if (!ms) return '-';
  if (ms < 1000) return ms + 'ms';
  return (ms / 1000).toFixed(2) + 's';
}

/** 画环形图。data: [{name, value}] */
function drawRing(canvasId, data) {
  const cv = document.getElementById(canvasId);
  if (!cv) return;
  const ctx = cv.getContext('2d');
  const W = cv.width, H = cv.height;
  ctx.clearRect(0, 0, W, H);
  const total = data.reduce((s, d) => s + d.value, 0);
  const cx = W / 2, cy = H / 2, R = Math.min(W, H) / 2 - 4, r = R * 0.62;

  if (!total) {
    ctx.beginPath();
    ctx.arc(cx, cy, (R + r) / 2, 0, Math.PI * 2);
    ctx.strokeStyle = 'rgba(127,127,127,.25)';
    ctx.lineWidth = R - r;
    ctx.stroke();
    ctx.fillStyle = 'rgba(127,127,127,.75)';
    ctx.font = '12px sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('无数据', cx, cy);
    return;
  }

  let start = -Math.PI / 2;
  data.forEach((d, i) => {
    if (!d.value) return;
    const ang = (d.value / total) * Math.PI * 2;
    ctx.beginPath();
    ctx.arc(cx, cy, R, start, start + ang);
    ctx.arc(cx, cy, r, start + ang, start, true);
    ctx.closePath();
    ctx.fillStyle = DASH_COLORS[i % DASH_COLORS.length];
    ctx.fill();
    start += ang;
  });

  // 中心总数
  ctx.fillStyle = 'rgba(127,127,127,.92)';
  ctx.font = 'bold 16px sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(String(total), cx, cy - 5);
  ctx.font = '10px sans-serif';
  ctx.fillStyle = 'rgba(127,127,127,.6)';
  ctx.fillText('总计', cx, cy + 11);
}

/** 画图例 */
function drawLegend(elId, data) {
  const el = document.getElementById(elId);
  if (!el) return;
  const total = data.reduce((s, d) => s + d.value, 0) || 1;
  el.innerHTML = data.filter(d => d.value > 0).map((d, i) => {
    const pct = Math.round((d.value / total) * 100);
    return '<div class="lg"><span class="dot" style="background:'
      + DASH_COLORS[i % DASH_COLORS.length] + '"></span>'
      + '<span class="nm">' + d.name + '</span>'
      + '<span class="vl">' + d.value + ' / ' + pct + '%</span></div>';
  }).join('') || '<div class="lg"><span class="nm">无数据</span></div>';
}

/** 时间趋势折线：柱状请求数 + 折线首字延迟 */
function drawTrend(series) {
  const cv = document.getElementById('dashTrend');
  if (!cv) return;
  const ctx = cv.getContext('2d');
  const W = cv.width, H = cv.height;
  ctx.clearRect(0, 0, W, H);
  if (!series.length) {
    ctx.fillStyle = 'rgba(127,127,127,.55)';
    ctx.font = '12px sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('暂无数据', W / 2, H / 2);
    return;
  }

  const padL = 34, padR = 34, padT = 10, padB = 16;
  const iw = W - padL - padR, ih = H - padT - padB;
  const maxCount = Math.max(1, ...series.map(s => s.count));
  const maxTtft = Math.max(1, ...series.map(s => s.ttftAvg));
  const bw = iw / series.length;

  // 中线
  ctx.strokeStyle = 'rgba(127,127,127,.15)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(padL, padT + ih);
  ctx.lineTo(padL + iw, padT + ih);
  ctx.stroke();

  // 柱：请求数
  series.forEach((s, i) => {
    const h = (s.count / maxCount) * (ih - 8);
    const x = padL + i * bw + bw * 0.18;
    const w = Math.max(2, bw * 0.64);
    ctx.fillStyle = s.fail > 0 ? 'rgba(226,86,74,.55)' : 'rgba(74,169,108,.55)';
    ctx.fillRect(x, padT + ih - h, w, h);
  });

  // 折线：首字延迟
  ctx.strokeStyle = '#4a8fe2';
  ctx.lineWidth = 1.6;
  ctx.beginPath();
  let started = false;
  series.forEach((s, i) => {
    if (!s.ttftAvg) return;
    const x = padL + i * bw + bw / 2;
    const y = padT + ih - (s.ttftAvg / maxTtft) * (ih - 8);
    if (!started) { ctx.moveTo(x, y); started = true; } else ctx.lineTo(x, y);
  });
  ctx.stroke();

  // 轴标
  ctx.fillStyle = 'rgba(127,127,127,.6)';
  ctx.font = '10px sans-serif';
  ctx.textAlign = 'right';
  ctx.fillText(maxCount + '次', padL - 4, padT + 8);
  ctx.textAlign = 'left';
  ctx.fillText(fmtMs(maxTtft), padL + iw + 4, padT + 8);
}

let dashTimer = null;

async function loadDash(manual) {
  try {
    const [s, sr, rc] = await Promise.all([
      api('/api/metrics/summary'),
      api('/api/metrics/series'),
      api('/api/metrics/recent?n=50'),
    ]);
    if (!s || !s.ok) return;
    const m = s.summary;

    document.getElementById('dashTotal').textContent = m.total + ' 次';
    document.getElementById('kTotal').textContent = m.total;
    document.getElementById('kRate').textContent = m.successRate + '%';
    document.getElementById('kTtft').textContent = fmtMs(m.ttftAvg);
    document.getElementById('kDur').textContent = fmtMs(m.durAvg);
    document.getElementById('kIn').textContent = m.inCharsAvg;
    document.getElementById('kOut').textContent = m.outCharsAvg;

    // 环形图 1：状态分布
    const st = [
      { name: '成功', value: m.ok },
      { name: '失败', value: m.fail },
      { name: '截断', value: m.trunc },
    ];
    drawRing('ringStatus', st);
    drawLegend('legendStatus', st);

    // 环形图 2：请求类型
    // 「流式」按客户端请求统计；「带思考」按实际产出思考统计
    // （旧版按 wantThink 统计，客户端没带 reasoning_effort 时会显示 0，误导）
    const ty = [
      { name: '流式', value: m.stream },
      { name: '非流式', value: m.total - m.stream },
      { name: '实际思考', value: m.think },
      { name: '带工具', value: m.withTools },
    ];
    drawRing('ringType', ty);
    drawLegend('legendType', ty);

    // 环形图 3：账号分布
    const ac = Object.keys(m.byAccount || {}).map(k => ({ name: k, value: m.byAccount[k] }));
    ac.sort((a, b) => b.value - a.value);
    drawRing('ringAcc', ac);
    drawLegend('legendAcc', ac);

    drawTrend((sr && sr.series) || []);

    // 明细
    const tb = document.getElementById('dashBody');
    const list = (rc && rc.list) || [];
    if (!list.length) {
      tb.innerHTML = '<tr><td colspan="10" class="empty">暂无请求</td></tr>';
    } else {
      tb.innerHTML = list.map(r => {
        const t = new Date(r.at);
        const hh = String(t.getHours()).padStart(2, '0')
          + ':' + String(t.getMinutes()).padStart(2, '0')
          + ':' + String(t.getSeconds()).padStart(2, '0');
        const fc = r.ok
          ? (r.finish === 'length' ? 'warn' : 'okc')
          : 'bad';
        const fl = r.ok ? (r.finish || 'stop') : 'error';
        return '<tr>'
          + '<td>' + hh + '</td>'
          + '<td>' + (r.account || '-') + '</td>'
          + '<td>' + (r.stream ? (r.streamActual === false ? '降级' : '是') : '否') + '</td>'
          + '<td>' + ((r.thinkChars || 0) > 0 ? r.thinkChars + '字' : '-') + '</td>'
          + '<td>' + (r.tools || '-') + '</td>'
          + '<td>' + r.inChars + '</td>'
          + '<td>' + r.outChars + '</td>'
          + '<td>' + fmtMs(r.ttftMs) + '</td>'
          + '<td>' + fmtMs(r.durMs) + '</td>'
          + '<td class="' + fc + '">' + fl + '</td>'
          + '</tr>';
      }).join('');
    }

    if (manual) toast && toast('已刷新');
  } catch (e) {
    console.warn('看板加载失败', e);
  }
}

// 登录后自动轮询（每 5 秒）
function startDash() {
  if (dashTimer) clearInterval(dashTimer);
  loadDash(false);
  dashTimer = setInterval(() => loadDash(false), 5000);
}
function stopDash() {
  if (dashTimer) { clearInterval(dashTimer); dashTimer = null; }
}

/* ══════════════════════════════════════════════════════════════
 *  临时内网穿透
 *
 *  地址只在本次进程内有效。每次 start 都会拿到新域名 ——
 *  trycloudflare 不保证复用。所以界面上要明确提示这一点，
 *  而不是让用户把旧地址贴到别处去用。
 * ══════════════════════════════════════════════════════════════ */
(function initTunnelUI() {
  const card = $('tunnelCard');
  if (!card) return;

  const tag = $('tunnelTag');
  const urlBox = $('tunnelUrlBox');
  const urlInput = $('tunnelUrl');
  const meta = $('tunnelMeta');
  const logs = $('tunnelLogs');

  function fmtUptime(ms) {
    if (!ms || ms < 0) return '';
    const s = Math.floor(ms / 1000);
    if (s < 60) return s + ' 秒';
    const m = Math.floor(s / 60);
    if (m < 60) return m + ' 分 ' + (s % 60) + ' 秒';
    return Math.floor(m / 60) + ' 小时 ' + (m % 60) + ' 分';
  }

  function render(t) {
    if (!t) return;
    if (t.running && t.url) {
      tag.textContent = '运行中';
      tag.style.color = '#2ecc71';
      urlBox.style.display = 'block';
      urlInput.value = t.url;
      $('tunnelOpen').href = t.url;
      meta.textContent = '已运行 ' + fmtUptime(t.uptimeMs)
        + '　本地端口 ' + (t.targetPort || '-');
    } else if (t.running) {
      tag.textContent = '启动中';
      tag.style.color = '#f1c40f';
      urlBox.style.display = 'none';
    } else {
      tag.textContent = t.error ? '已停止（有错误）' : '未启动';
      tag.style.color = t.error ? '#e74c3c' : '#888';
      urlBox.style.display = 'none';
      meta.textContent = t.error || '';
    }

    if (t.logs && t.logs.length) {
      logs.style.display = 'block';
      logs.textContent = t.logs.join(String.fromCharCode(10));
      logs.scrollTop = logs.scrollHeight;
    } else {
      logs.style.display = 'none';
    }
  }

  async function refresh() {
    try {
      const d = await api('/api/tunnel');
      render(d.tunnel);
    } catch (e) {
      /* 非管理员不该看到这张卡片，静默即可 */
    }
  }

  $('tunnelStart').onclick = async () => {
    const btn = $('tunnelStart');
    btn.disabled = true;
    btn.textContent = '启动中…';
    try {
      const d = await api('/api/tunnel/start', { method: 'POST' });
      render(d.tunnel);
      toast('隧道已启动', 'ok');
    } catch (e) {
      toast('启动失败：' + e.message, 'err', 6000);
      await refresh();
    } finally {
      btn.disabled = false;
      btn.textContent = '启动隧道';
    }
  };

  $('tunnelStop').onclick = async () => {
    try {
      const d = await api('/api/tunnel/stop', { method: 'POST' });
      render(d.tunnel);
      toast('隧道已停止', 'ok');
    } catch (e) {
      toast('停止失败：' + e.message, 'err');
    }
  };

  $('tunnelRefresh').onclick = refresh;

  $('tunnelCopy').onclick = async () => {
    const url = urlInput.value;
    if (!url) return;
    try {
      /* navigator.clipboard 只在安全上下文（https / localhost）可用。
       * 面板常跑在 http://IP:端口，此时回落到 execCommand。 */
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(url);
      } else {
        urlInput.removeAttribute('readonly');
        urlInput.select();
        urlInput.setSelectionRange(0, url.length);
        document.execCommand('copy');
        urlInput.setAttribute('readonly', 'readonly');
      }
      $('tunnelCopy').textContent = '已复制';
      setTimeout(() => { $('tunnelCopy').textContent = '复制'; }, 1500);
      toast('地址已复制到剪贴板', 'ok');
    } catch (e) {
      urlInput.focus();
      urlInput.select();
      toast('自动复制失败，已选中文本，请按 Ctrl+C', 'err', 5000);
    }
  };

  /* 登录后拉一次状态：管理员刷新页面时能直接看到隧道还在不在 */
  setTimeout(() => { if (ME && ME.role === 'admin') refresh(); }, 400);
})();
