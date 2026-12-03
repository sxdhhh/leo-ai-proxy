'use strict';
/**
 * 对话历史预算（history budget）。
 *
 * ── 为什么需要 ──
 *
 * 上游接口只接受一个 userInput 字符串。多轮对话（尤其带工具调用）时，
 * proxy.js 把所有 turns 压成这一条巨长的文本：
 *
 *     用户：帮我查一下…
 *     → 调用工具 search({"q":"x"})
 *     【search 的执行结果】
 *     （可能几千字）
 *     助手：
 *     → 调用工具 fetch({"url":"…"})
 *     【fetch 的执行结果】
 *     （又几千字）
 *     用户：那第二个呢
 *
 * 没有任何截断机制时，调用几次工具后 userInput 就能到几万字：
 *   - 上游 prompt 里有「字数限制」「不要重复」等规则，长文本更容易触发
 *   - 模型在超长 flat 文本里会丢失「当前这轮要做什么」
 *   - 表现就是「调用几次工具就萎了」：答非所问、忘记任务、直接收尾
 *
 * ── 策略 ──
 *
 * 保留最近的历史，早期内容压成一行摘要占位。三条预算同时生效：
 *
 *   1. 单条工具结果超长 → 截断并标注原始长度
 *   2. 总预算超长      → 从最老的非首轮消息开始丢弃，替换为省略标记
 *   3. 首轮 user 消息  → 尽量保留（那是原始任务），超预算时才动
 */

/** 默认预算（字符数，不是 token）。中文 1 字≈1 字符。 */
const DEFAULT = {
  maxTotalChars: 0,      // 0 = 不限制总量（截断会伤多轮工具链，默认关）
  maxToolResultChars: 0,  // 0 = 不截断单条工具结果
  maxToolCallsPerTurn: 0, // 0 = 不折叠单轮工具调用
  keepFirstUser: true,      // 是否尽量保留首轮用户消息
};

/** 截断单条文本，保留头尾（头比尾重要，但尾部常有结论） */
function cut(text, limit) {
  const s = String(text || '');
  if (s.length <= limit) return { text: s, cut: false, original: s.length };
  const head = Math.floor(limit * 0.7);
  const tail = limit - head - 20;
  return {
    text: s.slice(0, head) + '\n…（中间省略 ' + (s.length - limit) + ' 字）…\n'
      + (tail > 0 ? s.slice(-tail) : ''),
    cut: true,
    original: s.length,
  };
}

/**
 * 对一轮 tool 结果做截断。
 *
 * @param {string} content
 * @param {object} opt
 * @returns {string}
 */
function trimToolResult(content, opt = {}) {
  const cfg = { ...DEFAULT, ...opt };
  const r = cut(content, cfg.maxToolResultChars);
  if (!r.cut) return r.text;
  return r.text + `\n[已截断：原 ${r.original} 字，仅保留前 ${Math.floor(cfg.maxToolResultChars * 0.7)} 字与结尾]`;
}

/**
 * 主入口：对 lines 数组（已拼好的对话行）做预算控制。
 *
 * lines 里每项形如 { role, text, index }。role 取值 user/assistant/tool。
 *
 * @param {Array<{role:string,text:string}>} lines
 * @param {object} opt
 * @returns {{lines:Array, dropped:number, chars:number, trimmed:number}}
 */
function fit(lines, opt = {}) {
  const cfg = { ...DEFAULT, ...opt };
  // 全 0 = 不做任何限制，原样返回（不复制、不改写）
  if (!(cfg.maxTotalChars > 0) && !(cfg.maxToolResultChars > 0)) {
    return { lines, dropped: 0, chars: lines.reduce((n, x) => n + x.text.length + 2, 0), trimmed: 0 };
  }
  const arr = lines.map(x => ({ ...x }));

  // 1) 先逐条截断工具结果
  let trimmed = 0;
  for (const it of arr) {
    if (it.role !== 'tool') continue;
    const before = it.text.length;
    it.text = trimToolResult(it.text, cfg);
    if (it.text.length !== before) trimmed += 1;
  }

  // 2) 总长超预算 → 从最老的开始丢（首轮可保留）
  const total = () => arr.reduce((n, x) => n + x.text.length + 2, 0);
  let dropped = 0;
  let firstUserKept = false;

  while (total() > cfg.maxTotalChars && arr.length > 2) {
    // 找最老的、可以丢的一条
    let idx = -1;
    for (let i = 0; i < arr.length - 1; i++) {
      const isFirstUser = arr[i].role === 'user' && !firstUserKept
        && arr.findIndex(x => x.role === 'user') === i;
      if (isFirstUser && cfg.keepFirstUser) continue;
      idx = i;
      break;
    }
    if (idx < 0) break;            // 没得丢了
    if (arr[idx].role === 'user') firstUserKept = true;
    arr.splice(idx, 1);
    dropped += 1;
  }

  // 3) 丢过的位置插入一行提示，让模型知道有省略
  if (dropped > 0) {
    arr.unshift({
      role: 'tool',
      text: `[较早的 ${dropped} 条对话已省略，以控制长度。当前任务是最后一条用户消息。]`,
    });
  }

  return { lines: arr, dropped, chars: total(), trimmed };
}

/** 折叠单轮内过多的工具调用痕迹 */
function foldToolCalls(lines, opt = {}) {
  const cfg = { ...DEFAULT, ...opt };
  if (!(cfg.maxToolCallsPerTurn > 0)) return lines;   // 0 = 不折叠
  const out = [];
  let run = 0;
  for (const it of lines) {
    if (it.role === 'assistant' && /→\s*调用工具/.test(it.text)) {
      run += 1;
      if (run > cfg.maxToolCallsPerTurn) continue;   // 超出直接不显示
    } else if (it.role === 'user') {
      run = 0;
    }
    out.push(it);
  }
  return out;
}

module.exports = {
  DEFAULT, cut, trimToolResult, fit, foldToolCalls,
};