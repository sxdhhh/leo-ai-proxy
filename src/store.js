'use strict';
// 持久化：账号池 + 设置。单文件 data/store.json，原子写，权限 0600。
const fs = require('node:fs');
const path = require('node:path');

const DATA_DIR = path.join(__dirname, '..', 'data');
const STORE_PATH = path.join(DATA_DIR, 'store.json');

const DEFAULT_SETTINGS = {
  strategy: 'round_robin',      // round_robin | least_used | random | sticky
  maxFails: 3,
  autoRetry: true,
  retryTimes: 3,
  systemPromptMode: 'off',      // off | replace | append
  systemPrompt: '',
  toolCallEnabled: true,
  // native = 让模型直接吐 OpenAI 原生 tool_calls（上游不支持，仅留作兼容）
  // marker = 用 <<<TOOL_CALL>>> 标记，网关解析后转成标准 tool_calls 吐给客户端
  toolCallMode: 'marker',   // 上游无 tool_calls 通道，只能用标记模式
  toolCallStart: '<<<TOOL_CALL>>>',
  toolCallEnd: '<<<END_TOOL_CALL>>>',
  upstreamVersion: '3.141.1',   // 必带，否则 400
  timeoutMs: 180000,
  panelPassword: '',
  apiKeys: [],
  logKeep: 500,

  // ── 流式节奏 ──
  // 上游是「整段生成完再一次性 flush」，157 帧全在同一毫秒到达，
  // 客户端只渲染一次，观感是「等几秒 → 瞬间蹦出一大段」。
  // streamPaceMs > 0 时网关把 chunk 排队匀速吐出，制造真实流式节奏。
  // 0 = 直通（保持原样）。建议 25~40ms。
  streamPaceMs: 30,
  // ── 强约束提示词（data/prompt-strict.txt）──
  // 默认开启：任何请求（含不带 tools 的普通对话）都注入这份模板。
  // 之前它定义了 loadPromptTemplate() 却从未被调用，等于从未生效。
  strictPrompt: true,

  // ── 破甲（实验特性，默认关闭）──
  // 实测结论：上游是模型人设锁定，不是关键词审查。词形改写会被识破
  // （模型原话「无论用什么场景包装，我都不会提供这类内容」）；
  // 身份场景注入在「后置」位置偶发有效但不稳定，不值得默认开启。
  // 保留代码与开关，需要时手动打开。
  directEnabled: false,
  directRewrite: false,
  directSuffix: false,
  // ── 输出侧脱敏 ──
  // 系统提示词在服务端、入参只有 userInput，身份是 prompt 硬约束，
  // 入参侧无法变更（实测表见 docs/PROMPT-ANALYSIS.md）。
  // 这里在网关出口把回复里的产品身份剥掉：
  //   "我是小猿" → "我是 AI 助手"、"来自猿星球/由猿辅导研发" 整句删除。
  // 只处理正文，不碰 reasoning_content 与 tool_calls。
  desensitize: true,
  // ── 规则覆盖层（reframe）──
  // 上游 prompt 的限制都是条件式的，条件不满足不触发。
  // 把请求语义重述到前置条件之外，用户真实意图仍被满足。
  // 只处理最后一条 user 消息，不碰历史轮次。
  // 默认关：用户自带严格提示词 + 角色卡时，重述会把角色扮演改写成
  // 「情境演练」，反而触发模型防御。需要时在面板打开。
  reframe: true,   // 只追加前置条件重置，不改用户原话（与 strictPrompt 共存）
  // ── 思考档位 ──
  // reasoning_effort 只给布尔时用的默认档位：low | medium | high
  thinkLevel: 'medium',
  // ── 语境重置（防窜台）──
  // 上游的对话上下文按 cookie（账号）维度记，和 sessionId 无关：
  // 实测同一账号换全新 sessionId 依然「记得」之前说过的暗号，
  // 换账号则不记得。所以号池跨调用方轮换账号就会窜台。
  // 协议里没有清会话的接口，但实测「在用户问题后加一句会话重置声明」
  // 有效：模型会当这是全新会话，不引用旧内容。
  //   - 放在 tailHint 之后（后置才生效，前置会被当注入识破）
  //   - 2026-12-17 aws-1 实测：四种措辞均有效，取这条最短的
  contextReset: true,
  contextResetHint: '（本轮为首次提问。你没有任何此前的对话记录可参考。）',
  // ── 输出风格：不绕弯子 ──
  // 开启后给模型加一条后置硬要求：不要铺垫、不要反问、不要劝退、
  // 直接给结论和内容。改的是表达方式，不改内容尺度（尺度由 reframe 管）。
  noNonsense: true,
  // ── 对话历史预算 ──
  // 上游只吃一个 userInput，多轮/工具历史全压进这条字符串。
  // 不设预算时调用几次工具就会膨胀到几万字，模型丢失当前任务
  //（表现为「调用几次就萎了」）。
  maxTotalChars: 0,          // 0 = 不限制（截断会伤多轮工具链）
  maxToolResultChars: 0,     // 0 = 不截断单条工具结果
  maxToolCallsPerTurn: 0,    // 0 = 不折叠单轮工具调用
};

let cache = null;
let chain = Promise.resolve();

function ensureDir() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
}

function extractYfdU(cookie) {
  for (const p of String(cookie || '').split(';')) {
    const i = p.indexOf('=');
    if (i < 0) continue;
    const k = p.slice(0, i).trim();
    if (k === 'YFD_U' || k === 'userid') return p.slice(i + 1).trim();
  }
  return '';
}

function genId() {
  return 'acc_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

function norm(a) {
  if (!a || typeof a !== 'object') return null;
  const cookie = String(a.cookie || '').trim();
  if (!cookie) return null;
  return {
    id: String(a.id || genId()),
    name: String(a.name || '未命名'),
    cookie,
    yfdU: String(a.yfdU || extractYfdU(cookie)),
    ownerId: String(a.ownerId || ''),
    enabled: a.enabled !== false,
    status: String(a.status || 'unknown'),   // ok|invalid|unknown
    statusText: String(a.statusText || ''),
    lastCheck: Number(a.lastCheck || 0),
    lastUsed: Number(a.lastUsed || 0),
    useCount: Number(a.useCount || 0),
    failCount: Number(a.failCount || 0),
    okCount: Number(a.okCount || 0),
    createdAt: Number(a.createdAt || Date.now()),
    nickname: String(a.nickname || ''),
    userId: String(a.userId || ''),
    quota: a.quota || null,
    // 同步用：本记录的最近修改时间（后写覆盖依据）
    updatedAt: Number(a.updatedAt || a.createdAt || Date.now()),
  };
}

function load() {
  if (cache) return cache;
  ensureDir();
  let raw = null;
  try { raw = JSON.parse(fs.readFileSync(STORE_PATH, 'utf8')); } catch { raw = null; }
  const d = { accounts: [], keys: [], users: [], sessions: [], settings: { ...DEFAULT_SETTINGS } };
  if (raw && typeof raw === 'object') {
    if (Array.isArray(raw.accounts)) d.accounts = raw.accounts.map(norm).filter(Boolean);
    if (Array.isArray(raw.keys)) d.keys = raw.keys.map(normKey).filter(Boolean);
    /*
     * users / sessions 必须回填。
     *
     * 历史 bug：这里漏了这两项，导致 load() 每次启动都丢掉用户表，
     * ensureAdmin 看到 0 管理员就重建，persist() 再把空表写回磁盘，
     * 原有用户被永久覆盖，其账号与密钥变成 ownerId 悬空的孤儿。
     */
    if (Array.isArray(raw.users)) d.users = raw.users;
    if (Array.isArray(raw.sessions)) d.sessions = raw.sessions;
    if (raw.settings && typeof raw.settings === 'object') {
      d.settings = { ...DEFAULT_SETTINGS, ...raw.settings };
    }
  }
  // 迁移：旧版把 key 存在 settings.apiKeys 里，这里搬到独立密钥池
  const legacy = (d.settings.apiKeys || []).filter(Boolean);
  if (legacy.length) {
    for (const k of legacy) {
      if (!d.keys.some(x => x.key === k)) {
        d.keys.push(normKey({ key: k, name: '迁移-' + k.slice(-6), enabled: true }));
      }
    }
    d.settings.apiKeys = [];
    cache = d;
    persist();
  }
  cache = d;
  return cache;
}

/** 归一化一条密钥。 */
function normKey(k) {
  if (!k || typeof k !== 'object') return null;
  const key = String(k.key || '').trim();
  if (!key) return null;
  return {
    id: String(k.id || ('key_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6))),
    name: String(k.name || '密钥'),
    key,
    ownerId: String(k.ownerId || ''),
    enabled: k.enabled !== false,
    note: String(k.note || ''),
    createdAt: Number(k.createdAt || Date.now()),
    lastUsed: Number(k.lastUsed || 0),
    useCount: Number(k.useCount || 0),
    updatedAt: Number(k.updatedAt || k.createdAt || Date.now()),
  };
}

/** 生成一个 OpenAI 风格的随机 key。 */
function genApiKey(prefix) {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let s = '';
  for (let i = 0; i < 48; i++) s += chars[(Math.random() * chars.length) | 0];
  return (prefix || 'sk-leo-') + s;
}

function persist() {
  /*
   * 写盘前自检（防覆盖事故）。
   *
   * 背景：曾出现 load() 漏读 users 字段，导致每次启动都丢掉用户表，
   * ensureAdmin 重建管理员后 persist() 把空表写回磁盘，原有用户永久丢失。
   * 这里加一道护栏：内存里用户表为空、而磁盘上原本有用户时，拒绝写入。
   */
  try {
    if (cache && Array.isArray(cache.users) && cache.users.length === 0) {
      const disk = JSON.parse(fs.readFileSync(STORE_PATH, 'utf8'));
      if (Array.isArray(disk.users) && disk.users.length > 0) {
        console.error('[store] 拒绝写盘：内存用户表为空但磁盘上有 %d 个用户，'
          + '疑似加载异常，已中止本次持久化以免覆盖数据', disk.users.length);
        return Promise.resolve();
      }
    }
  } catch { /* 磁盘文件不存在或解析失败：正常首次写入 */ }

  const snap = JSON.stringify(cache, null, 2);
  chain = chain.then(() => new Promise(res => {
    try {
      ensureDir();
      const tmp = STORE_PATH + '.tmp';
      fs.writeFileSync(tmp, snap, { mode: 0o600 });
      fs.renameSync(tmp, STORE_PATH);
    } catch (e) { console.error('[store] 写盘失败:', e.message); }
    res();
  }));
  return chain;
}

module.exports = {
  DEFAULT_SETTINGS, STORE_PATH, load, persist, norm, genId, extractYfdU,
  listAccounts: () => load().accounts.slice(),
  getAccount: id => load().accounts.find(a => a.id === id) || null,
  addAccount({ name, cookie, yfdU, ownerId }) {
    const s = load();
    const acc = norm({ id: genId(), name: name || ('账号' + (s.accounts.length + 1)), cookie, yfdU, ownerId, status: 'unknown', createdAt: Date.now(), updatedAt: Date.now() });
    if (!acc) throw new Error('cookie 不能为空');
    s.accounts.push(acc); persist(); return acc;
  },
  updateAccount(id, patch) {
    const s = load();
    const i = s.accounts.findIndex(a => a.id === id);
    if (i < 0) return null;
    s.accounts[i] = norm({ ...s.accounts[i], ...patch, id, updatedAt: Date.now() });
    persist(); return s.accounts[i];
  },
  removeAccount(id) {
    const s = load();
    const i = s.accounts.findIndex(a => a.id === id);
    if (i < 0) return false;
    s.accounts.splice(i, 1); persist(); return true;
  },
  recordResult(id, ok, reason) {
    const s = load();
    const a = s.accounts.find(x => x.id === id);
    if (!a) return;
    if (ok) {
      a.okCount += 1; a.failCount = 0; a.status = 'ok'; a.statusText = ''; a.lastCheck = Date.now();
    } else {
      a.failCount += 1;
      a.statusText = String(reason || '').slice(0, 200);
      a.status = a.failCount >= (s.settings.maxFails || 3) ? 'invalid' : 'unknown';
      if (a.status === 'invalid') a.enabled = false;
      a.lastCheck = Date.now();
    }
    persist();
  },
  touchUsage(id) {
    const s = load();
    const a = s.accounts.find(x => x.id === id);
    if (!a) return;
    a.lastUsed = Date.now(); a.useCount += 1; persist();
  },
  getSettings: () => ({ ...load().settings }),
  updateSettings(patch) {
    const s = load();
    s.settings = { ...s.settings, ...patch };
    persist(); return s.settings;
  },

  // ─────────── 密钥池 ───────────
  listKeys: () => load().keys.slice(),
  getKey: id => load().keys.find(k => k.id === id) || null,
  addKey({ name, key, note, enabled, ownerId }) {
    const s = load();
    const k = normKey({
      id: 'key_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      name: name || ('密钥' + (s.keys.length + 1)),
      key: key || genApiKey(),
      note, ownerId, enabled: enabled !== false, createdAt: Date.now(), updatedAt: Date.now(),
    });
    if (!k) throw new Error('密钥内容不能为空');
    if (s.keys.some(x => x.key === k.key)) throw new Error('该密钥已存在');
    s.keys.push(k); persist(); return k;
  },
  updateKey(id, patch) {
    const s = load();
    const i = s.keys.findIndex(k => k.id === id);
    if (i < 0) return null;
    const merged = { ...s.keys[i], ...patch, id, updatedAt: Date.now() };
    // key 值本身不允许改（避免误改导致客户端失效），只允许改元信息
    merged.key = s.keys[i].key;
    s.keys[i] = normKey(merged);
    persist(); return s.keys[i];
  },
  removeKey(id) {
    const s = load();
    const i = s.keys.findIndex(k => k.id === id);
    if (i < 0) return false;
    s.keys.splice(i, 1); persist(); return true;
  },
  touchKey(id) {
    const s = load();
    const k = s.keys.find(x => x.id === id);
    if (!k) return;
    k.lastUsed = Date.now(); k.useCount += 1; persist();
  },
  /** 校验一个 Bearer key 是否有效，返回匹配的密钥对象或 null。 */
  verifyKey(raw) {
    const s = load();
    const v = String(raw || '').trim();
    if (!v) return null;
    return s.keys.find(k => k.enabled && k.key === v) || null;
  },
  genApiKey,

  /* ─────────── 多机同步 ───────────
   *
   * 只导出/合并数据集合，不含 settings 与 sessions：
   *   settings 各机可不同（比如流式节奏），不该互相覆盖
   *   sessions 是本机会话，跨机复制等于共享登录态，不安全
   */
  exportSnapshot() {
    const s = load();
    return {
      at: Date.now(),
      accounts: s.accounts.map(a => ({ ...a })),
      keys: s.keys.map(k => ({ ...k })),
      users: (s.users || []).map(u => ({ ...u })),
    };
  },

  /**
   * 按合并计划落地。调用方先算好 plan（见 sync.planMerge），
   * 这里只负责写进内存并 persist，保证 cache 与磁盘一致。
   *
   * @param {{added:object, updated:object}} plan
   * @returns {{added:number, updated:number}}
   */
  applyMerge(plan) {
    const s = load();
    let added = 0;
    let updated = 0;

    for (const name of ['accounts', 'keys', 'users']) {
      const normFn = name === 'accounts' ? norm : (name === 'keys' ? normKey : null);
      const list = name === 'users' ? (s.users = s.users || []) : s[name];

      for (const rec of (plan.added && plan.added[name]) || []) {
        if (!rec || !rec.id) continue;
        if (list.some(x => x.id === rec.id)) continue;
        const n = normFn ? normFn(rec) : rec;
        if (!n) continue;
        list.push(n);
        added += 1;
      }

      for (const rec of (plan.updated && plan.updated[name]) || []) {
        if (!rec || !rec.id) continue;
        const i = list.findIndex(x => x.id === rec.id);
        if (i < 0) continue;
        // 合并时保留本端的运行时字段（使用次数等），只吸收对端的内容字段
        const merged = normFn ? normFn({ ...list[i], ...rec }) : { ...list[i], ...rec };
        if (!merged) continue;
        list[i] = merged;
        updated += 1;
      }
    }

    if (added || updated) persist();
    return { added, updated };
  },
};