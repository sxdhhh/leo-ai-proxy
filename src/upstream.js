'use strict';
// 上游客户端：小猿 AI 对话（SSE）+ 健康探测。
//
// ★ 已实测确认的协议（2026-12-02）
//   POST {LEO_HOST}/leo-ai-chat/api/ai-companion/chat
//        ?_productId=611&_appId=611&version=3.141.1     ← version 必带，缺了 400 invalid req
//   请求体（AiCompanionChatRequest）：
//     { lastEventId, messageId, sessionId, userInput, userInputAudioUrl,
//       requireSpeech, chatSource, extraContents, userChineseExerciseInfo,
//       hasBufferedAudioUrl }
//   认证：cookie（sess/userid/g_sess 等）
//
//   SSE 帧：data: {"index":N,"type":T,"content":"..."}
//     type 23 = 时间戳      type 2  = messageId(session 首帧)
//     type 3  = 正文增量 ★   type 0  = 文本结束
//     type 5  = 剩余时长     type -1 = END
//
//   健康探测：GET /leo-ai-chat/api/ai-companion?_productId=611&_appId=611
//     200 且 body[0].hasChatName===true → cookie 有效

const https = require('node:https');
const http = require('node:http');
const { URL } = require('node:url');

const UA = process.env.UA ||
  'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Version/4.0 Chrome/120.0.0.0 Mobile Safari/537.36';

const HOST = (process.env.LEO_HOST || 'https://xyks.yuanfudao.com').replace(/\/+$/, '');
const PRODUCT_ID = process.env.PRODUCT_ID || '611';
const APP_ID = process.env.APP_ID || '611';

const T = { END: -1, TEXT_END: 0, SESSION_ID: 1, MESSAGE_ID: 2, CONTENT: 3,
  REMAIN: 5, TTS: 4, AI_ANSWER: 13, COMPOSE: 14, COMPOSE_CONTENT: 15 };

function baseHeaders(cookie, extra) {
  return Object.assign({
    'User-Agent': UA,
    'Accept': 'application/json, text/plain, */*',
    'Accept-Language': 'zh-CN,zh;q=0.9',
    'Origin': HOST,
    'Referer': HOST + '/bh5/leo-web-ai-chat/single-chat.html',
    'Cookie': cookie,
  }, extra || {});
}

/** 通用请求。onFrame 存在时按 SSE 解析。 */
function request(method, pathWithQuery, { cookie, body, timeoutMs = 180000, onFrame, headers } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(pathWithQuery.startsWith('http') ? pathWithQuery : HOST + pathWithQuery);
    const lib = u.protocol === 'https:' ? https : http;
    const payload = body == null ? null : (typeof body === 'string' ? body : JSON.stringify(body));
    const h = baseHeaders(cookie, headers);
    if (payload != null) h['Content-Length'] = Buffer.byteLength(payload);

    const req = lib.request({
      protocol: u.protocol, hostname: u.hostname,
      port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + u.search, method, headers: h, timeout: timeoutMs,
    }, res => {
      const status = res.statusCode;
      let acc = '';
      let buf = '';
      const frames = [];
      res.setEncoding('utf8');
      res.on('data', chunk => {
        acc += chunk;
        if (!onFrame) return;
        buf += chunk;
        let i;
        while ((i = buf.search(/\r\n\r\n|\n\n|\r\r/)) >= 0) {
          const len = buf.startsWith('\r\n\r\n', i) ? 4 : 2;
          const rawSeg = buf.slice(0, i);
          buf = buf.slice(i + len);
          const f = parseFrame(rawSeg);
          if (f) { frames.push(f); try { onFrame(f); } catch { } }
        }
      });
      res.on('end', () => {
        if (onFrame && buf.trim()) {
          const f = parseFrame(buf);
          if (f) { frames.push(f); try { onFrame(f); } catch { } }
        }
        resolve({ status, headers: res.headers, text: acc, frames });
      });
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('上游超时')));
    req.on('error', reject);
    if (payload != null) req.write(payload);
    req.end();
  });
}

function parseFrame(raw) {
  let data = '';
  for (const line of raw.split(/\r\n|\n|\r/)) {
    const s = line.trim();
    if (!s || s.startsWith(':')) continue;
    const c = s.indexOf(':');
    const field = c < 0 ? s : s.slice(0, c);
    const val = c < 0 ? '' : s.slice(c + 1).trim();
    if (field === 'data') data += val;
  }
  if (!data) return null;
  if (data === '[DONE]') return { done: true };
  try { return { obj: JSON.parse(data), raw: data }; } catch { return { raw: data }; }
}

/** 从帧里取正文增量。严格按 type 判定。 */
function frameText(f) {
  if (!f || !f.obj) return '';
  const t = f.obj.type;
  if (t === T.CONTENT || t === T.COMPOSE_CONTENT) {
    return typeof f.obj.content === 'string' ? f.obj.content : '';
  }
  return '';
}

function frameEnd(f) {
  if (!f) return false;
  if (f.done) return true;
  const t = f.obj && f.obj.type;
  return t === T.END || t === T.TEXT_END;
}

/** 健康探测：确认 cookie 是否还能用。 */
async function checkAccount(cookie, version = '3.141.1') {
  const q = `?_productId=${PRODUCT_ID}&_appId=${APP_ID}&version=${encodeURIComponent(version)}`;
  try {
    const r = await request('GET', '/leo-ai-chat/api/ai-companion' + q, { cookie, timeoutMs: 25000 });
    if (r.status !== 200) {
      return { ok: false, reason: 'HTTP ' + r.status + ' ' + r.text.slice(0, 120) };
    }
    const j = (() => { try { return JSON.parse(r.text); } catch { return null; } })();
    const first = Array.isArray(j) ? j[0] : j;
    if (!first) return { ok: false, reason: '响应体为空' };
    if (first.hasChatName === true) {
      const p = first.userChatProfile || {};
      return { ok: true, nickname: p.nickname || '', userData: first };
    }
    return { ok: false, reason: '未登录（hasChatName=false）' };
  } catch (e) {
    return { ok: false, reason: '网络错误: ' + e.message };
  }
}

/**
 * 构造对话请求体（AiCompanionChatRequest）。
 *
 * ★ messageId 是幂等键：同一个 messageId 重复请求会返回缓存结果，
 *   空字符串也会命中上一次的缓存。所以每次请求必须生成唯一值，
 *   否则会出现「问什么答什么都是上一题的答案」。
 */
function buildBody({ userInput, sessionId = 0, messageId = '', lastEventId = '', chatSource = '',
  extraContents = [], bookVersion = 0, grade = 0, semester = 0, requireSpeech = false }) {
  return {
    lastEventId: lastEventId || '',
    // 必须唯一，否则命中上游缓存
    messageId: messageId || uuid(),
    sessionId: sessionId || 0,
    userInput: String(userInput || ''),
    userInputAudioUrl: '',
    requireSpeech: !!requireSpeech,
    chatSource: chatSource || '',
    extraContents: extraContents || [],
    userChineseExerciseInfo: { bookVersion, grade, semester },
    hasBufferedAudioUrl: false,
  };
}

/** 生成 uuid v4 */
function uuid() {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => {
    const r = (Math.random() * 16) | 0;
    return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
  });
}

/** 发对话请求。返回 {ok, text, sessionId, messageId, remain, status} */
async function chat(cookie, { userInput, version = '3.141.1', timeoutMs = 180000,
  sessionId = 0, messageId = '', lastEventId = '', chatSource = '', onDelta = null,
  retried = false } = {}) {
  const q = `?_productId=${PRODUCT_ID}&_appId=${APP_ID}&version=${encodeURIComponent(version)}`;
  const path = '/leo-ai-chat/api/ai-companion/chat' + q;
  const body = buildBody({ userInput, sessionId, messageId, lastEventId, chatSource });
  let text = '';
  let sid = sessionId;
  let mid = messageId;
  let remain = null;
  /*
   * 是否收到上游的 END 帧（type = -1）。
   *
   * 上游正常结束时会发 type=-1 content="[END]"。收不到就说明是被截断的
   * （连接被掐、上游限流、内容审核中途掐断）。之前不看这个标志，
   * 一律把结果当成功，客户端拿到的 finish_reason 永远是 stop，
   * 于是「回答说到一半没了」也无法察觉、无法续写。
   */
  let sawEnd = false;
  const r = await request('POST', path, {
    cookie, body, timeoutMs,
    headers: { 'Content-Type': 'application/json', 'Accept': 'text/event-stream, application/json' },
onFrame: f => {
      if (!f.obj) return;
      const t = f.obj.type;
      if (t === T.END) { sawEnd = true; return; }
      if (t === T.CONTENT || t === T.COMPOSE_CONTENT) {
        const d = f.obj.content || '';
        if (d) { text += d; if (onDelta) { try { onDelta(d); } catch { } } }
      } else if (t === T.SESSION_ID) {
        const v = Number(f.obj.content);
        if (!Number.isNaN(v) && v > 0) sid = v;
      } else if (t === T.MESSAGE_ID) {
        if (f.obj.content) mid = f.obj.content;
      } else if (t === T.REMAIN) {
        const v = Number(f.obj.content);
        if (!Number.isNaN(v)) remain = v;
      }
    },
  });

  if (r.status === 401) return { ok: false, status: 401, reason: 'cookie 失效（401）' };
  if (r.status === 400) return { ok: false, status: 400, reason: '请求被拒（400）: ' + r.text.slice(0, 200) };
  if (r.status !== 200) return { ok: false, status: r.status, reason: 'HTTP ' + r.status + ' ' + r.text.slice(0, 160) };

  // 上游偶发「只回 sessionId 不回正文」的空响应（约 5-10%）。
  // 这不是账号问题，重试同账号一次即可，避免误判。
  if (!text && !retried) {
    await new Promise(r2 => setTimeout(r2, 800));
    return chat(cookie, { userInput, version, timeoutMs, sessionId, messageId: '',
      lastEventId, chatSource, onDelta, retried: true });
  }

  if (!text) return { ok: false, status: 200, reason: '上游空响应（已重试一次）: ' + r.text.slice(0, 160) };
  return { ok: true, status: 200, text, sessionId: sid, messageId: mid, remain, sawEnd };
}

// ═══════════════ 图片上传 ═══════════════
// 逆向确认（2026-12-02）：
//   POST /leo-gallery/api/image/upload?version=3.141.1&sign=<sign>
//   multipart: ossClientName=ai-image, imageFile=<file>
//   ⚠ 必须带 sign，缺了返回 417
//   返回: {"url":"https://leo.fbcontent.cn/leo-gallery/ai-image/xxx.jpg","spam":false}
//
// sign 由 pk-node 的纯 JS 实现计算（模拟 arm64 lre.so）。

let signFn = null;
let signTried = false;

/** 惰性加载 sign 计算器：优先用环境变量给出的模块路径。 */
function getSigner() {
  if (signTried) return signFn;
  signTried = true;
  const candidates = [
    process.env.LEO_SIGN_MODULE,
    // 项目自带的 vendor（零外部依赖，跟着仓库走）
    __dirname + '/../vendor/pk/native',
    '/root/pk-node/src/native',
    '../pk-node/src/native',
  ].filter(Boolean);
  for (const p of candidates) {
    try {
      const m = require(p);
      if (m && typeof m.calcSign === 'function') {
        signFn = (path, version) => m.calcSign(path, { version });
        return signFn;
      }
    } catch { /* 试下一个 */ }
  }
  return null;
}

/** 上传图片。返回 {ok, url, spam, reason} */
async function uploadImage(cookie, buf, { filename = 'file.jpg', contentType = 'image/jpeg',
  version = '3.141.1', timeoutMs = 60000 } = {}) {
  const signer = getSigner();
  const base = '/leo-gallery/api/image/upload';
  const q = new URLSearchParams({
    _productId: PRODUCT_ID, _appId: APP_ID, version,
  });
  if (signer) q.set('sign', signer(base, version));

  const boundary = '----LeoFormBoundary' + Math.random().toString(36).slice(2, 14);
  const CRLF = '\r\n';

  const parts = [];
  parts.push(Buffer.from(
    `--${boundary}${CRLF}` +
    `Content-Disposition: form-data; name="ossClientName"${CRLF}${CRLF}` +
    `ai-image${CRLF}`));
  parts.push(Buffer.from(
    `--${boundary}${CRLF}` +
    `Content-Disposition: form-data; name="imageFile"; filename="${filename}"${CRLF}` +
    `Content-Type: ${contentType}${CRLF}${CRLF}`));
  parts.push(buf);
  parts.push(Buffer.from(`${CRLF}--${boundary}--${CRLF}`));
  const payload = Buffer.concat(parts);

  return new Promise((resolve) => {
    const u = new URL(HOST + base + '?' + q.toString());
    const req = https.request({
      protocol: u.protocol, hostname: u.hostname, port: 443,
      path: u.pathname + u.search, method: 'POST',
      headers: {
        'User-Agent': UA,
        'Accept': 'application/json, text/plain, */*',
        'Origin': HOST,
        'Referer': HOST + '/bh5/leo-web-ai-chat/single-chat.html',
        'Cookie': cookie,
        'Content-Type': 'multipart/form-data; boundary=' + boundary,
        'Content-Length': payload.length,
      },
      timeout: timeoutMs,
    }, res => {
      let d = '';
      res.setEncoding('utf8');
      res.on('data', c => { d += c; });
      res.on('end', () => {
        let j = null;
        try { j = JSON.parse(d); } catch { /* ignore */ }
        if (res.statusCode === 200 && j && j.url) {
          resolve({ ok: true, url: j.url, spam: !!j.spam });
        } else {
          resolve({
            ok: false,
            reason: `HTTP ${res.statusCode} ${d.slice(0, 200)}`,
            needSign: res.statusCode === 417,
          });
        }
      });
    });
    req.on('timeout', () => req.destroy(new Error('上传超时')));
    req.on('error', e => resolve({ ok: false, reason: '网络错误: ' + e.message }));
    req.write(payload);
    req.end();
  });
}

module.exports = {
  request, checkAccount, chat, buildBody, frameText, frameEnd, parseFrame,
  uploadImage, getSigner, T, HOST,
};