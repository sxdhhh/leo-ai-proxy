'use strict';
// 主服务：OpenAI 兼容 API + 面板 API 挂载。
const http = require('node:http');
const { URL } = require('node:url');
const store = require('./store');
const pool = require('./pool');
const up = require('./upstream');
const tc = require('./toolcall');
const panel = require('./panel');

const PORT = parseInt(process.env.PORT || '8790', 10);
const HOST = process.env.HOST || '0.0.0.0';

const MODELS = [
  { id: 'deepseek-r1', owned_by: 'yuanfudao', desc: '小猿 AI（上游 DeepSeek R1）' },
  { id: 'leo-ai', owned_by: 'yuanfudao', desc: '小猿 AI 通用' },
  { id: 'gpt-3.5-turbo', owned_by: 'alias', desc: '别名 → 小猿 AI' },
  { id: 'gpt-4', owned_by: 'alias', desc: '别名 → 小猿 AI' },
  { id: 'gpt-4o', owned_by: 'alias', desc: '别名 → 小猿 AI' },
];

const logs = [];
function log(...a) {
  const line = `[${new Date().toISOString().replace('T', ' ').slice(0, 19)}] ` + a.join(' ');
  console.log(line);
  logs.push(line);
  const keep = store.getSettings().logKeep || 500;
  if (logs.length > keep) logs.splice(0, logs.length - keep);
}

function sendJson(res, status, obj) {
  const b = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(b),
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': '*',
    'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS',
  });
  res.end(b);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let d = '';
    req.setEncoding('utf8');
    req.on('data', c => {
      d += c;
      if (d.length > 16 * 1024 * 1024) { reject(new Error('请求体过大')); req.destroy(); }
    });
    req.on('end', () => resolve(d));
    req.on('error', reject);
  });
}

function tryJson(s) { try { return JSON.parse(s); } catch { return null; } }

/** 校验 Bearer key。密钥池为空时不校验（本机自用方便）。 */
function checkApiKey(req) {
  const keys = store.listKeys().filter(k => k.enabled);
  if (!keys.length) return true;
  const h = (req.headers['authorization'] || '').trim();
  const m = /^Bearer\s+(.+)$/i.exec(h);
  if (!m) return false;
  const hit = store.verifyKey(m[1].trim());
  if (hit) store.touchKey(hit.id);
  return !!hit;
}

// ─────── 组装 userInput：system 提示词 + tool 协议 + 历史 ───────
function buildUserInput(body) {
  const s = store.getSettings();
  const msgs = Array.isArray(body.messages) ? body.messages : [];

  const sysTexts = [];
  const turns = [];
  for (const m of msgs) {
    const text = typeof m.content === 'string' ? m.content
      : Array.isArray(m.content) ? m.content.map(p => p.text || '').join('') : '';
    if (!text) continue;
    if (m.role === 'system') sysTexts.push(text);
    else turns.push({ role: m.role, content: text });
  }

  let finalSys = sysTexts.slice();
  if (s.systemPromptMode === 'replace' && s.systemPrompt) finalSys = [s.systemPrompt];
  else if (s.systemPromptMode === 'append' && s.systemPrompt) finalSys.push(s.systemPrompt);

  const tools = tc.normalizeTools(body);
  const toolPrompt = tools.length ? tc.buildToolPrompt(tools) : '';

  const parts = [];
  if (finalSys.length) parts.push('[系统指令]\n' + finalSys.join('\n'));
  if (toolPrompt) parts.push(toolPrompt);

  if (turns.length <= 1) {
    parts.push(turns[0] ? turns[0].content : '');
  } else {
    const lines = [];
    for (const t of turns) {
      lines.push((t.role === 'user' ? '用户：' : t.role === 'assistant' ? '助手：' : t.role + '：') + t.content);
    }
    lines.push('助手：');
    parts.push(lines.join('\n'));
  }

  return { userInput: parts.filter(Boolean).join('\n\n'), tools };
}

// ─────── 核心对话 ───────
async function handleChat(req, res, body) {
  const model = body.model || 'deepseek-r1';
  const stream = body.stream === true;
  const { userInput } = buildUserInput(body);

  if (!userInput) {
    return sendJson(res, 400, { error: { message: 'messages 里没有可用内容', type: 'invalid_request_error' } });
  }
  if (!pool.available().length) {
    return sendJson(res, 503, { error: { message: '号池没有可用账号，请先在面板添加或启用账号', type: 'no_account' } });
  }

  const s = store.getSettings();
  const id = 'chatcmpl-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  const created = Math.floor(Date.now() / 1000);

  if (!stream) {
    const r = await pool.run(acc => up.chat(acc.cookie, {
      userInput, version: s.upstreamVersion, timeoutMs: s.timeoutMs,
    }));

    if (!r.ok) {
      log(`chat 失败 tried=${r.tried} reason=${r.lastReason}`);
      return sendJson(res, 502, { error: { message: r.lastReason || '全部账号失败', type: 'upstream_error' } });
    }

    const parser = new tc.ToolCallParser();
    const fed = parser.feed(r.result.text);
    const tail = parser.end();
    const plain = (fed.text + tail.text).trim();
    const calls = parser.calls;

    log(`chat ok acc=${r.account.name} len=${r.result.text.length} tools=${calls.length}`);

    if (calls.length) {
      return sendJson(res, 200, {
        id, object: 'chat.completion', created, model,
        choices: [{
          index: 0,
          message: { role: 'assistant', content: plain || null, tool_calls: tc.toOpenAIToolCalls(calls) },
          finish_reason: 'tool_calls',
        }],
        usage: { prompt_tokens: userInput.length, completion_tokens: r.result.text.length, total_tokens: userInput.length + r.result.text.length },
      });
    }

    return sendJson(res, 200, {
      id, object: 'chat.completion', created, model,
      choices: [{ index: 0, message: { role: 'assistant', content: plain }, finish_reason: 'stop' }],
      usage: { prompt_tokens: userInput.length, completion_tokens: r.result.text.length, total_tokens: userInput.length + r.result.text.length },
    });
  }

  // 流式
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no',
    'Access-Control-Allow-Origin': '*',
  });

  let closed = false;
  const write = o => { if (!closed) res.write('data: ' + JSON.stringify(o) + '\n\n'); };
  const finish = reason => {
    if (closed) return;
    write({ id, object: 'chat.completion.chunk', created, model,
      choices: [{ index: 0, delta: {}, finish_reason: reason || 'stop' }] });
    res.write('data: [DONE]\n\n');
    closed = true; res.end();
  };

  write({ id, object: 'chat.completion.chunk', created, model,
    choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] });
  req.on('close', () => { closed = true; });

  const parser = new tc.ToolCallParser();
  let toolIdx = 0;

  const r = await pool.run(acc => up.chat(acc.cookie, {
    userInput, version: s.upstreamVersion, timeoutMs: s.timeoutMs,
    onDelta: d => {
      if (closed) return;
      const p = parser.feed(d);
      if (p.text) {
        write({ id, object: 'chat.completion.chunk', created, model,
          choices: [{ index: 0, delta: { content: p.text }, finish_reason: null }] });
      }
      for (const c of p.calls) {
        const calls = tc.toOpenAIToolCalls([c]).map(x => ({ ...x, index: toolIdx++ }));
        write({ id, object: 'chat.completion.chunk', created, model,
          choices: [{ index: 0, delta: { tool_calls: calls }, finish_reason: null }] });
      }
    },
  }));

  if (closed) return;

  if (!r.ok) {
    log(`chat stream 失败 tried=${r.tried} reason=${r.lastReason}`);
    write({ error: { message: r.lastReason || '全部账号失败', type: 'upstream_error' } });
    return finish('stop');
  }

  const tail = parser.end();
  if (tail.text) {
    write({ id, object: 'chat.completion.chunk', created, model,
      choices: [{ index: 0, delta: { content: tail.text }, finish_reason: null }] });
  }
  for (const c of tail.calls) {
    const calls = tc.toOpenAIToolCalls([c]).map(x => ({ ...x, index: toolIdx++ }));
    write({ id, object: 'chat.completion.chunk', created, model,
      choices: [{ index: 0, delta: { tool_calls: calls }, finish_reason: null }] });
  }

  log(`chat stream ok acc=${r.account.name} len=${r.result.text.length}`);
  finish(parser.calls.length ? 'tool_calls' : 'stop');
}

// ─────── 路由 ───────
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const path = url.pathname;

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': '*',
      'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS',
      'Access-Control-Max-Age': '86400',
    });
    return res.end();
  }

  try {
    if (await panel.handle(req, res, path, { readBody, sendJson, tryJson, log, logs })) return;

    if (path === '/health' || path === '/api/health') {
      return sendJson(res, 200, {
        status: 'ok', service: 'leo-ai-proxy', upstream: up.HOST,
        pool: pool.summary(),
        auth_required: store.listKeys().filter(k => k.enabled).length > 0,
        models: MODELS.map(m => m.id),
      });
    }

    if (path === '/v1/models' || path === '/models') {
      if (!checkApiKey(req)) return sendJson(res, 401, { error: { message: 'Invalid API key' } });
      return sendJson(res, 200, {
        object: 'list',
        data: MODELS.map(m => ({ id: m.id, object: 'model', created: 0, owned_by: m.owned_by, description: m.desc })),
      });
    }

    if ((path === '/v1/chat/completions' || path === '/chat/completions') && req.method === 'POST') {
      if (!checkApiKey(req)) return sendJson(res, 401, { error: { message: 'Invalid API key' } });
      const raw = await readBody(req);
      return await handleChat(req, res, tryJson(raw) || {});
    }

    return sendJson(res, 404, { error: { message: 'Not found: ' + path } });
  } catch (e) {
    log('ERROR ' + ((e && e.stack) || e));
    if (!res.headersSent) return sendJson(res, 500, { error: { message: String((e && e.message) || e) } });
    try { res.end(); } catch { }
  }
});

server.headersTimeout = 0;
server.requestTimeout = 0;
server.timeout = 0;
server.keepAliveTimeout = 75000;

server.listen(PORT, HOST, () => {
  log('════════════════════════════════════════════');
  log('小猿 AI 号池反代已启动');
  log('  API Base : http://127.0.0.1:' + PORT + '/v1');
  log('  面板     : http://127.0.0.1:' + PORT + '/panel');
  log('  上游     : ' + up.HOST);
  const sum = pool.summary();
  log('  号池     : ' + sum.total + ' 个（启用 ' + sum.enabled + '，正常 ' + sum.ok + '）');
  log('  策略     : ' + sum.strategy);
  log('════════════════════════════════════════════');
});

module.exports = { log, logs };