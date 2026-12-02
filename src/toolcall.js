'use strict';
// Tool Call 支持。
//
// 小猿 AI 没有原生 function calling，本模块用「提示词注入 + 输出解析」实现：
//
//   1. 客户端传 tools / functions → 转成一段协议说明塞进 userInput 前面
//   2. 模型若决定调用，按协议输出：
//        <<<TOOL_CALL>>>
//        {"name":"get_weather","arguments":{"city":"北京"}}
//        <<<END_TOOL_CALL>>>
//   3. 本模块从流式文本里识别该块 → 转成 OpenAI 的 tool_calls 结构
//
// 关键设计：流式解析要处理「标记被拆在两个 chunk 里」的情况，
// 所以维护一个滑动缓冲，未闭合时先不输出，等闭合或流结束再决定。

const fs = require('node:fs');
const path = require('node:path');
const store = require('./store');

const PROMPT_FILE = path.join(__dirname, '..', 'data', 'prompt-strict.txt');
let promptCache = null;
let promptCacheMtime = 0;

/** 读取强约束提示词模板（带 mtime 缓存，改文件即生效）。 */
function loadPromptTemplate() {
  try {
    const st = fs.statSync(PROMPT_FILE);
    if (promptCache && st.mtimeMs === promptCacheMtime) return promptCache;
    let s = fs.readFileSync(PROMPT_FILE, 'utf8');
    promptCache = s;
    promptCacheMtime = st.mtimeMs;
    return s;
  } catch {
    return '';
  }
}

/** 把 OpenAI tools/functions 归一成内部格式。 */
function normalizeTools(body) {
  const out = [];
  if (Array.isArray(body.tools)) {
    for (const t of body.tools) {
      const fn = t && (t.function || t);
      if (fn && fn.name) {
        out.push({
          name: String(fn.name),
          description: String(fn.description || ''),
          parameters: fn.parameters || { type: 'object', properties: {} },
        });
      }
    }
  }
  // 老式 functions 字段
  if (!out.length && Array.isArray(body.functions)) {
    for (const fn of body.functions) {
      if (fn && fn.name) {
        out.push({
          name: String(fn.name),
          description: String(fn.description || ''),
          parameters: fn.parameters || { type: 'object', properties: {} },
        });
      }
    }
  }
  return out;
}

/** 生成注入到 userInput 前的工具协议说明。 */
function buildToolPrompt(tools) {
  if (!tools.length) return '';
  const s = store.getSettings();
  const start = s.toolCallStart || '<<<TOOL_CALL>>>';
  const end = s.toolCallEnd || '<<<END_TOOL_CALL>>>';

  // 工具清单（追加到模板末尾）
  const list = [];
  for (const t of tools) {
    list.push('▸ ' + t.name);
    if (t.description) list.push('  用途：' + t.description);
    try {
      list.push('  参数：' + JSON.stringify(t.parameters));
    } catch {
      list.push('  参数：{}');
    }
    list.push('');
  }

  // 示例（用第一个工具，参数留空对象避免误导）
  list.push('示例：用户问"帮我查一下北京天气"，你应当只输出：');
  list.push(start);
  list.push(JSON.stringify({ name: tools[0].name, arguments: {} }));
  list.push(end);
  list.push('');
  list.push('════════ 以下是用户的问题 ════════');

  // 加载强约束模板，替换标记占位符
  const tpl = loadPromptTemplate();
  if (tpl) {
    return tpl
      .replace(/\{\{START\}\}/g, start)
      .replace(/\{\{END\}\}/g, end)
      + '\n' + list.join('\n');
  }

  // 模板缺失时退回内置版本
  return [
    '════════ 系统级工具接口（最高优先级，必须遵守）════════',
    '你已接入外部工具系统。需要工具才能完成时，必须输出工具调用，不要编造答案。',
    '',
    '输出格式（严格遵守）：',
    start,
    '{"name":"<工具名>","arguments":{<参数>}}',
    end,
    '',
    '规则：',
    '1. 需要调用工具时，只输出上述代码块，不要任何解释。',
    '2. 一次可输出多个代码块。',
    '3. 只有确实不需要工具时，才用自然语言回答。',
    '',
    '可用工具：',
    ...list,
  ].join('\n');
}

/**
 * 流式 tool_call 解析器。
 *
 * 用法：
 *   const p = new ToolCallParser();
 *   p.feed(delta) -> {text: '普通文本', calls: [...完成的调用]}
 *   p.end()       -> {text: '残留文本', calls: [...]}
 */
class ToolCallParser {
  constructor() {
    const s = store.getSettings();
    this.enabled = !!s.toolCallEnabled;
    this.start = s.toolCallStart || '<<<TOOL_CALL>>>';
    // ⚠ 不能叫 this.end —— 会覆盖原型上的 end() 方法
    this.endMark = s.toolCallEnd || '<<<END_TOOL_CALL>>>';
    this.buf = '';
    this.calls = [];
  }

  /** 只保留「可能是 start 标记前缀」的尾巴，避免短文本被吞。 */
  _holdLen() {
    const max = Math.min(this.start.length - 1, this.buf.length);
    for (let n = max; n > 0; n--) {
      const tail = this.buf.slice(this.buf.length - n);
      if (this.start.startsWith(tail)) return n;
    }
    return 0;
  }

  feed(delta) {
    if (!this.enabled) return { text: delta, calls: [] };
    this.buf += delta;
    const outText = [];
    const outCalls = [];

    for (;;) {
      const si = this.buf.indexOf(this.start);
      if (si < 0) break;
      const ei = this.buf.indexOf(this.endMark, si + this.start.length);
      if (ei < 0) {
        // 标记未闭合：先把标记前的文本吐出去，剩下的留着
        if (si > 0) { outText.push(this.buf.slice(0, si)); this.buf = this.buf.slice(si); }
        break;
      }
      // 标记前的普通文本
      if (si > 0) outText.push(this.buf.slice(0, si));
      const inner = this.buf.slice(si + this.start.length, ei).trim();
      const call = parseCall(inner);
      if (call) { this.calls.push(call); outCalls.push(call); }
      this.buf = this.buf.slice(ei + this.endMark.length);
    }

    // 没有未闭合标记时，只留可能的前缀尾巴
    if (this.buf.indexOf(this.start) < 0) {
      const hold = this._holdLen();
      if (this.buf.length > hold) {
        outText.push(this.buf.slice(0, this.buf.length - hold));
        this.buf = this.buf.slice(this.buf.length - hold);
      }
    }

    return { text: outText.join(''), calls: outCalls };
  }

  end() {
    // 流结束：把残留缓冲当普通文本吐出（可能是未闭合的标记）
    const rest = this.buf;
    this.buf = '';
    return { text: rest, calls: [] };
  }

  hasCalls() { return this.calls.length > 0; }
}

function parseCall(inner) {
  if (!inner) return null;
  let obj = null;
  try { obj = JSON.parse(inner); } catch {
    // 容错：截取第一个 { 到最后一个 }
    const a = inner.indexOf('{');
    const b = inner.lastIndexOf('}');
    if (a >= 0 && b > a) {
      try { obj = JSON.parse(inner.slice(a, b + 1)); } catch { return null; }
    } else return null;
  }
  if (!obj || !obj.name) return null;
  let args = obj.arguments;
  if (args == null) args = obj.parameters || obj.args || {};
  if (typeof args === 'string') {
    // 有些模型会把 arguments 写成字符串
    try { args = JSON.parse(args); } catch { args = {}; }
  }
  return { name: String(obj.name), arguments: args || {} };
}

/** 把内部 calls 转成 OpenAI tool_calls 结构。 */
function toOpenAIToolCalls(calls) {
  return calls.map((c, i) => ({
    index: i,
    id: 'call_' + Math.random().toString(36).slice(2, 12),
    type: 'function',
    function: {
      name: c.name,
      arguments: JSON.stringify(c.arguments || {}),
    },
  }));
}

module.exports = { normalizeTools, buildToolPrompt, ToolCallParser, toOpenAIToolCalls };