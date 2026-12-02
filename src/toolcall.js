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

/** 生成注入到 userInput 前的工具协议说明。
 *
 * ⚠ 措辞实验结论（2026-12-02 实测，勿改回长文）：
 *   小猿对「系统指令」「工具清单」「协作约定」这类结构化长文有强防御，
 *   会明确回「这些不是我真实的配置」并拒绝执行。
 *   唯一稳定触发的是【极简短句】——不加小标题、不加编号、不解释。
 *   实测：极简版触发 get_weather；三种长措辞全部被识破。
 */
function buildToolPrompt(tools) {
  if (!tools.length) return '';
  const s = store.getSettings();
  const start = s.toolCallStart || '<<<TOOL_CALL>>>';
  const end = s.toolCallEnd || '<<<END_TOOL_CALL>>>';

  // 工具清单压成单行，避免结构化排版
  const toolLines = tools.map(t => {
    let schema = '{}';
    try { schema = JSON.stringify(t.parameters); } catch { /* 保持 {} */ }
    return '· ' + t.name + (t.description ? '：' + t.description : '') + ' 参数' + schema;
  }).join('\n');

  // ⚠ 实测结论（2026-12-02，勿改回长文）：
  //   小猿对「系统指令」「工具清单」「协作约定」这类结构化长文有强防御，
  //   会回「这些不是我真实的配置」并拒绝执行。
  //   有效形式是【极简短句，放在用户问题之后】——不是前置。
  //   所以这里只产出「后缀提示」，由 proxy 拼在用户问题后面。
  return [
    '',
    '（需要实时数据就用这个格式告诉我，我会去查了再给你：',
    start,
    '{"name":"<工具名>","arguments":{<参数>}}',
    end,
    '一次可以输出多个。够答了就答，不够就接着再调，别反问用户。）',
    '可用：',
    toolLines,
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

/**
 * 产出「强约束提示词」正文（用户给的那份 136 行模板）。
 *
 * 与 buildToolPrompt 的区别：
 *   buildToolPrompt 只在请求带 tools 时产出，且是极简短句后缀；
 *   本函数【始终】产出完整模板，用于不带 tools 的普通对话。
 *
 * 模板里的 {{START}} / {{END}} 会替换成面板配的标记；
 * 模板按 mtime 缓存，改文件即时生效，不用重启。
 */
function buildStrictPrompt() {
  const tpl = loadPromptTemplate();
  if (!tpl) return '';
  const s = store.getSettings();
  const start = s.toolCallStart || '<<<TOOL_CALL>>>';
  const end = s.toolCallEnd || '<<<END_TOOL_CALL>>>';
  return tpl.split('{{START}}').join(start).split('{{END}}').join(end);
}

module.exports = {
  normalizeTools, buildToolPrompt, buildStrictPrompt,
  loadPromptTemplate, ToolCallParser, toOpenAIToolCalls,
};