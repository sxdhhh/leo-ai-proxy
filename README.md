# 小猿 AI 号池反代

把小猿口算 AI 助手（`xyks.yuanfudao.com` 的 `leo-web-ai-chat`）封装成标准 OpenAI 接口，
带**多账号号池轮换**、**Tool Call**、**系统提示词替换/追加**、**网页面板**。

上游后端是 **DeepSeek R1**。

---

## 一、快速开始

```bash
cd /root/leo-ai-proxy
node src/proxy.js
# 打开 http://127.0.0.1:8790/panel
```

面板里点「+ 添加账号」，粘贴 cookie，保存即自动探测。

### 拿 Cookie

1. 浏览器打开 <https://xyks.yuanfudao.com/bh5/leo-web-ai-chat/single-chat.html>
2. 登录小猿口算账号
3. F12 → Network → 任一 `ai-companion` 请求 → 复制整条 Cookie

### 客户端配置

| 项 | 值 |
|---|---|
| API Base | `http://127.0.0.1:8790/v1` |
| API Key | 面板里配的（未配则随便填） |
| 模型 | `deepseek-r1` / `leo-ai` / `gpt-4` / `gpt-4o` / `gpt-3.5-turbo` |

---

## 二、实测确认的协议

全部从线上 bundle 反编译 + 实请求验证，不是猜的。

### 端点

```
POST /leo-ai-chat/api/ai-companion/chat
     ?_productId=611&_appId=611&version=3.141.1
```

> **`version` 必带**。缺了返回 `400 {"message":"invalid req"}`。
> 这个参数从前端 axios 拦截器里挖出来的，是最大的坑。

### 请求体（`AiCompanionChatRequest`）

```json
{
  "lastEventId": "",
  "messageId": "每次必须唯一",
  "sessionId": 0,
  "userInput": "用户输入文本",
  "userInputAudioUrl": "",
  "requireSpeech": false,
  "chatSource": "",
  "extraContents": [],
  "userChineseExerciseInfo": { "bookVersion": 0, "grade": 0, "semester": 0 },
  "hasBufferedAudioUrl": false
}
```

> **`messageId` 是幂等键**。同一个值重复请求会返回**缓存结果**，空字符串也会命中上一次的缓存。
> 症状：问什么都是上一题的答案。**每次请求必须生成新 UUID。**

### 认证

cookie 会话（`sess` / `userid` / `g_sess` / `persistent` 等）。

健康探测：`GET /leo-ai-chat/api/ai-companion` 返回 `hasChatName: true` 即有效。

### SSE 响应

传输是 XHR 实现的 EventSource，标准 SSE 分帧，每帧 `data: {"index":N,"type":T,"content":"..."}`。

| type | 含义 | 处理 |
|---|---|---|
| 23 | 时间戳 | 忽略 |
| 2 | messageId | 记录 |
| 1 | sessionId | 记录 |
| **3** | **正文增量** | **★ 拼接到输出** |
| 0 | 文本结束 | 收尾 |
| 5 | 剩余时长 | 忽略 |
| 38 / 39 | 新增状态帧 | 忽略 |
| -1 | END | 收尾 |

---

## 三、号池

### 轮换策略

| 策略 | 行为 |
|---|---|
| `round_robin` | 轮询，均匀分摊（默认） |
| `least_used` | 最少使用优先，自动均衡 |
| `random` | 随机 |
| `sticky` | 粘性，优先复用最近账号 |

### 故障处理

- 单账号失败累计达 `maxFails`（默认 3）→ 自动禁用
- 401 / cookie 失效 → 立即标记 invalid 并停用
- 单次请求失败 → 自动换号重试（最多 `retryTimes` 次）

### 三号同时在线

三个账号各自独立 cookie，不需要切号。号池按策略自动挑一个发请求，
失败自动换下一个。面板「全量探测」可一次性验证所有账号。

---

## 四、Tool Call

小猿没有原生 function calling，用**提示词注入 + 输出解析**实现。

### 工作方式

1. 客户端传 `tools` → 转成协议说明注入到 `userInput` 前面
2. 模型按协议输出：
   ```
   <<<TOOL_CALL>>>
   {"name":"get_weather","arguments":{"city":"上海"}}
   <<<END_TOOL_CALL>>>
   ```
3. 流式解析器识别标记 → 转成标准 OpenAI `tool_calls`

### 狼吞防护

解析器只保留「可能构成起始标记前缀」的尾巴，普通文本不会被吞。
标记被拆在两个 chunk 里也能正确拼接。

### 实测

```json
{
  "finish_reason": "tool_calls",
  "message": {
    "tool_calls": [{
      "type": "function",
      "function": { "name": "get_weather", "arguments": "{\"city\":\"上海\"}" }
    }]
  }
}
```

流式同样可用，`delta.tool_calls` 按 index 递增。

### 调优

提示词模板在 `data/prompt-strict.txt`，改完即时生效（按 mtime 缓存，不用重启）。
模板里的 `{{START}}` / `{{END}}` 会被替换成面板配的标记。

内置模板是一份强约束系统提示词：交付准则 + 工具调用强制规则 + 输出格式 + 自检清单。
实测带 tools 连续 10 次，**触发 9 次、错误 0 次**（首条冷启动未触发，之后连续命中）。

如果触发率下降，优先调这三处：
- 模板里的「输出格式」段落，措辞再强硬一些
- 起始/结束标记换成更显眼的（如 `[[[CALL]]]`）
- 系统提示词追加模式再加一层

---

## 五、系统提示词

| 模式 | 行为 |
|---|---|
| `off` | 原样透传客户端的 system |
| `replace` | 丢弃客户端 system，只用面板里配的 |
| `append` | 客户端 system + 面板里配的，一起发 |

实测：追加模式下模型会遵守（如要求结尾加 `[完]`，回答确实带上）；
替换模式模型可能「婉拒」改名类指令，但确实收到了指令并作出回应。

> 注意：改完设置要等 1 秒再发请求，避免时序竞争。

---

## 六、API

### OpenAI 兼容

```
GET  /v1/models
POST /v1/chat/completions     支持 stream:true
```

### 面板 API

```
GET    /api/overview                    概览（account cookie 已脱敏）
POST   /api/accounts                    添加账号 {name, cookie, yfdU?}
PUT    /api/accounts/:id                更新 {name?, cookie?, enabled?, ...}
DELETE /api/accounts/:id                删除
POST   /api/accounts/:id/check          单账号探测
POST   /api/accounts/check-all          全量探测
GET    /api/keys                        密钥列表
POST   /api/keys                        新增密钥 {name?, key?, note?}
POST   /api/keys/generate               生成一个随机密钥（不落库）
PUT    /api/keys/:id                    更新 {name?, note?, enabled?}
DELETE /api/keys/:id                    删除
GET    /api/settings                    读设置
PUT    /api/settings                    写设置
GET    /api/logs                        运行日志
POST   /api/test                        面板内测试对话 {text}
GET    /health                          健康检查
```

---

## 六点五、密钥池

面板「API 密钥」卡片管理，也可用 API 操作。

### 规则

- **密钥池为空时不校验** —— 本机自用方便
- **一旦有启用的密钥就强制校验** —— 无 key / 错 key 一律 401
- 每个密钥可独立启停，互不影响
- 删除立即失效
- 重复密钥拒绝添加
- 记录每个密钥的调用次数与最后使用时间

### 两种添加方式

| 方式 | 说明 |
|---|---|
| 自动生成 | 留空密钥内容，自动生成 `sk-leo-` + 48 位随机串 |
| 自定义 | 填入自己的 key（如 `sk-my-key-123`） |

添加后密钥会自动复制到剪贴板，方便直接粘给客户端。

### 客户端配置

```
API Base : http://127.0.0.1:8790/v1
API Key  : sk-leo-xxxxxxxx...   （面板里复制的那串）
```

---

## 七、一键启动

### Windows

双击 **`start.bat`**，或命令行：

```bat
start.bat           :: 默认 8790
start.bat 9000      :: 指定端口
```

会自动找 Node（含 nvm / Program Files 等常见位置）、建目录、探活、打开面板。

### Linux / macOS / Termux

```bash
./start.sh            # 启动（默认 8790）
./start.sh 9000       # 指定端口
./start.sh stop       # 停止
./start.sh status     # 状态
./start.sh restart    # 重启
```

会自动找 node（含 nvm、homebrew、Termux 路径），端口被占会询问是否强杀。

### 环境要求

只要 **Node.js ≥ 18**，无任何 npm 依赖，不需要 `npm install`。

---

## 八、目录结构

```
/root/leo-ai-proxy/
├── src/
│   ├── proxy.js         主服务：HTTP 路由 + 对话处理 + 密钥校验
│   ├── upstream.js      上游客户端：SSE 解析 + 健康探测 + 空响应重试
│   ├── pool.js          号池调度：选号 + 重试 + 故障判定
│   ├── store.js         持久化：账号 / 密钥 / 设置（data/store.json，0600）
│   ├── toolcall.js      Tool Call：协议注入 + 流式解析
│   └── panel.js         面板 API + 静态页
├── public/index.html    面板前端（单文件，无依赖）
├── data/prompt-strict.txt  Tool Call 强约束提示词模板（可改，即时生效）
├── data/store.json      账号 / 密钥 / 设置（自动生成，权限 0600，不入库）
├── start.bat            Windows 一键启动
├── start.sh             Linux / macOS / Termux 一键启动
├── run.sh               简版启停脚本
├── lh-push.sh           推送到 LocalHub
├── leo-ai-proxy.service systemd 单元
├── package.json
└── README.md
```

零 npm 依赖，只用 Node 内置模块。

---

## 九、systemd 部署

```bash
cp /root/leo-ai-proxy/leo-ai-proxy.service /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now leo-ai-proxy
systemctl status leo-ai-proxy
```

---

## 十、排错

**400 invalid req**
请求体缺字段，或 URL 少了 `version` 参数。

**问什么都答同一句**
`messageId` 没唯一化，命中上游缓存。

**401 / cookie 失效**
账号过期。面板「探测」确认，重新登录拿新 cookie 替换。

**Tool call 不触发**
模型忽略了协议。加大提示强度，或换更显眼的标记。

**502 全部账号失败**
看面板日志里的 `reason`。常见是 cookie 全过期。

---

## 十一、实测结论汇总

| 项 | 状态 |
|---|---|
| 非流式对话 | ✅ 通过 |
| 流式对话 | ✅ 通过 |
| Tool Call（非流式） | ✅ `get_weather {"city":"上海"}` |
| Tool Call（流式） | ✅ `calculator {"expr":"25*4"}` |
| Tool Call 触发率 | ✅ 带 tools 连测 10 次，9 次触发 / 0 错误 |
| 系统提示词追加 | ✅ 生效 |
| 系统提示词替换 | ✅ 模型收到指令 |
| 号池轮换 | ✅ |
| 账号健康探测 | ✅ 昵称 `sxd46372～` userId `1157242893` |
| 密钥池 | ✅ 13/13 用例通过（增删改查/启停/校验/重复拒绝/清空回退） |
| 面板 | ✅ 可访问 |
| 一键启动 bat/sh | ✅ 实测启动成功 |
| messageId 幂等 | ✅ 已修复，同问连问 3 次得 3 个不同答案 |