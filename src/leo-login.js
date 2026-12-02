'use strict';
// 小猿账号登录（与 pk-node 对齐）：三种方式
//   1. 短信验证码：发码 → 登录
//   2. 密码登录
//   3. Cookie 直接导入（已有会话）
//
// 关键事实（pk-node 实测，勿改）：
//   POST https://ape-api.yuanfudao.com/verifier/android/sms
//     phone=RSA密文            → 200 + Content-Length:0 即成功（无 JSON 信封）
//   POST https://ape-api.yuanfudao.com/accounts/android/safe/login
//     短信: phone=RSA密文 & verification=RSA密文 & autoRegister=true
//     密码: phone=明文   & password=RSA密文
//   两者都下发 sess / userid / g_sess / persistent / ks_* cookie。
//
// 设备链：登录成功后如果没拿到 ks_*，从内置池补一份，
//   否则 PK / 出题会恒定 400。

const crypto = require('node:crypto');
const https = require('node:https');
const http = require('node:http');
const { URL } = require('node:url');
const store = require('./store');

const YTK_BASE = 'https://ape-api.yuanfudao.com';
const LEO_HOST = 'https://xyks.yuanfudao.com';
const UA_APP = 'okhttp/4.9.2';
const UA_WEB =
  'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Version/4.0 Chrome/120.0.0.0 Mobile Safari/537.36';

// ═══════════ RSA（复刻原版 Lkv/k）═══════════
// RSA/ECB/PKCS1Padding + 硬编码 1024 位 X509 公钥 → Base64
const PUBLIC_KEY_B64 =
  'MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQDSovT1rrwzrGoMCFb6z8e+5lzVdAD5o8krGIwdfxrV' +
  'E2OnMijUZdkQk7etPJvZ2JOVXghthAGUUJkDUE8n2ZMNFKPjMrQJI49ewVzqWOKOvgU6Iu60Sn0xpei' +
  'etP1wWXBkszdV1WfNBJUo2hhPDnIPMGzzdfLW5rMu+tczeUriJQIDAQAB';

let _key = null;
function publicKey() {
  if (!_key) {
    _key = crypto.createPublicKey({
      key: Buffer.from(PUBLIC_KEY_B64, 'base64'),
      format: 'der', type: 'spki',
    });
  }
  return _key;
}

function rsaEncrypt(plain) {
  const out = crypto.publicEncrypt(
    { key: publicKey(), padding: crypto.constants.RSA_PKCS1_PADDING },
    Buffer.from(String(plain), 'utf8'),
  );
  return out.toString('base64');
}

// ═══════════ cookie 工具 ═══════════
function parseCookieHeader(s) {
  const out = {};
  for (const part of String(s || '').split(';')) {
    const i = part.indexOf('=');
    if (i <= 0) continue;
    out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

function cookieHeader(obj) {
  return Object.entries(obj).map(([k, v]) => `${k}=${v}`).join('; ');
}

/** 从 Set-Cookie 数组吸收到 map */
function absorbSetCookie(map, setCookies) {
  for (const raw of setCookies || []) {
    const first = String(raw).split(';')[0];
    const i = first.indexOf('=');
    if (i <= 0) continue;
    map[first.slice(0, i).trim()] = first.slice(i + 1).trim();
  }
}

// ═══════════ 设备链 ═══════════
let _chains = null;
function loadChains() {
  if (_chains) return _chains;
  const candidates = [
    process.env.PK_NODE_CHAINS,
    // 项目自带的 vendor
    __dirname + '/../vendor/pk/builtin-chains',
    '/root/pk-node/src/builtin-chains',
    '../pk-node/src/builtin-chains',
  ].filter(Boolean);
  for (const p of candidates) {
    try {
      const m = require(p);
      if (m && Array.isArray(m.CHAINS) && m.CHAINS.length) {
        _chains = m.CHAINS;
        return _chains;
      }
    } catch { /* 下一个 */ }
  }
  _chains = [];
  return _chains;
}

/** 是否已有设备链（ks_persistent / ks_deviceid） */
function hasChain(cookies) {
  return !!(cookies.ks_persistent || cookies.ks_deviceid);
}

/** 从内置池随机挑一份补齐 */
function fillChain(cookies) {
  if (hasChain(cookies)) return false;
  const list = loadChains();
  if (!list.length) return false;
  const pick = list[Math.floor(Math.random() * list.length)];
  for (const c of pick.cookies || []) cookies[c.name] = c.value;
  return true;
}

// ═══════════ HTTP ═══════════
function postForm(urlStr, form, cookieMap, timeoutMs = 30000) {
  return new Promise((resolve) => {
    const u = new URL(urlStr);
    const lib = u.protocol === 'https:' ? https : http;
    const payload = new URLSearchParams(form).toString();
    const headers = {
      'User-Agent': UA_APP,
      'Content-Type': 'application/x-www-form-urlencoded',
      'Content-Length': Buffer.byteLength(payload),
    };
    if (cookieMap && Object.keys(cookieMap).length) {
      headers['Cookie'] = cookieHeader(cookieMap);
    }
    const req = lib.request({
      protocol: u.protocol, hostname: u.hostname,
      port: u.port || 443, path: u.pathname + u.search,
      method: 'POST', headers, timeout: timeoutMs,
    }, res => {
      const sc = res.headers['set-cookie'];
      if (sc && cookieMap) absorbSetCookie(cookieMap, sc);
      let d = '';
      res.setEncoding('utf8');
      res.on('data', c => { d += c; });
      res.on('end', () => {
        let j = null;
        try { j = JSON.parse(d); } catch { /* 可能空体 */ }
        resolve({ status: res.statusCode, headers: res.headers, text: d, json: j });
      });
    });
    req.on('timeout', () => req.destroy(new Error('超时')));
    req.on('error', e => resolve({ status: 0, text: 'ERR ' + e.message, json: null }));
    req.write(payload);
    req.end();
  });
}

function getJson(urlStr, cookieMap, timeoutMs = 25000) {
  return new Promise((resolve) => {
    const u = new URL(urlStr);
    const lib = u.protocol === 'https:' ? https : http;
    const headers = { 'User-Agent': UA_WEB, 'Accept': 'application/json, text/plain, */*' };
    if (cookieMap && Object.keys(cookieMap).length) headers['Cookie'] = cookieHeader(cookieMap);
    const req = lib.request({
      protocol: u.protocol, hostname: u.hostname,
      port: u.port || 443, path: u.pathname + u.search,
      method: 'GET', headers, timeout: timeoutMs,
    }, res => {
      const sc = res.headers['set-cookie'];
      if (sc && cookieMap) absorbSetCookie(cookieMap, sc);
      let d = '';
      res.setEncoding('utf8');
      res.on('data', c => { d += c; });
      res.on('end', () => {
        let j = null;
        try { j = JSON.parse(d); } catch { /* ignore */ }
        resolve({ status: res.statusCode, text: d, json: j });
      });
    });
    req.on('timeout', () => req.destroy(new Error('超时')));
    req.on('error', e => resolve({ status: 0, text: 'ERR ' + e.message, json: null }));
    req.end();
  });
}

// ═══════════ 对外：三种登录 ═══════════

/** 1) 发送短信验证码 */
async function sendSmsCode(phone) {
  if (!/^1[3-9]\d{9}$/.test(String(phone || '').trim())) {
    return { ok: false, reason: '手机号格式不对' };
  }
  const r = await postForm(YTK_BASE + '/verifier/android/sms', {
    phone: rsaEncrypt(phone),
  }, {});
  // 成功 = 200 且 body 为空
  if (r.status === 200) return { ok: true };
  return { ok: false, reason: `HTTP ${r.status} ${String(r.text).slice(0, 150)}` };
}

/** 2) 短信验证码登录 */
async function loginBySms(phone, code) {
  if (!/^\d{4,8}$/.test(String(code || '').trim())) {
    return { ok: false, reason: '验证码应为 4-8 位数字' };
  }
  const jar = {};
  const r = await postForm(YTK_BASE + '/accounts/android/safe/login', {
    phone: rsaEncrypt(phone),
    verification: rsaEncrypt(code),
    autoRegister: 'true',
  }, jar);

  if (r.status !== 200) {
    return { ok: false, reason: `HTTP ${r.status} ${String(r.text).slice(0, 200)}` };
  }
  return finalize(jar, r.json, '短信登录');
}

/** 3) 密码登录 */
async function loginByPassword(phone, password) {
  if (!/^1[3-9]\d{9}$/.test(String(phone || '').trim())) {
    return { ok: false, reason: '手机号格式不对' };
  }
  if (!password) return { ok: false, reason: '密码不能为空' };
  const jar = {};
  const r = await postForm(YTK_BASE + '/accounts/android/safe/login', {
    phone: String(phone).trim(),              // 明文
    password: rsaEncrypt(password),           // 密文
  }, jar);

  if (r.status !== 200) {
    return { ok: false, reason: `HTTP ${r.status} ${String(r.text).slice(0, 200)}` };
  }
  return finalize(jar, r.json, '密码登录');
}

/** 4) Cookie 直接导入 */
async function loginByCookie(cookieStr) {
  const jar = parseCookieHeader(cookieStr);
  if (!jar.sess && !jar.persistent) {
    return { ok: false, reason: 'cookie 里没有 sess / persistent，不像有效登录态' };
  }
  return finalize(jar, null, 'Cookie 导入', true);
}

/**
 * 登录成功后统一收尾：补设备链、拉昵称、组装 cookie 串。
 */
async function finalize(jar, loginJson, how, skipCheck) {
  const filled = fillChain(jar);

  const cookie = cookieHeader(jar);
  const yfdU = jar.YFD_U || jar.userid || '';
  const userId = jar.userid || '';

  // 拉昵称验证会话
  let nickname = '';
  let valid = skipCheck;
  try {
    const r = await getJson(
      LEO_HOST + '/leo-ai-chat/api/ai-companion?_productId=611&_appId=611&version=3.141.1',
      jar,
    );
    if (r.status === 200 && r.json) {
      const first = Array.isArray(r.json) ? r.json[0] : r.json;
      if (first && first.hasChatName === true) {
        valid = true;
        nickname = (first.userChatProfile || {}).nickname || '';
      }
    }
    // 吸收探测中刷新的 cookie
    if (Object.keys(jar).length) {
      // jar 已被 getJson 就地更新
    }
  } catch { /* 忽略 */ }

  if (!valid) {
    return {
      ok: false,
      reason: '登录成功但会话校验失败（cookie 可能不完整）',
      cookie: cookieHeader(jar),
    };
  }

  return {
    ok: true,
    how,
    cookie: cookieHeader(jar),
    yfdU,
    userId,
    nickname,
    chainFilled: filled,
    chainCount: loadChains().length,
    raw: loginJson || null,
  };
}

module.exports = {
  rsaEncrypt, sendSmsCode, loginBySms, loginByPassword, loginByCookie,
  loadChains, hasChain, fillChain, parseCookieHeader, cookieHeader,
};