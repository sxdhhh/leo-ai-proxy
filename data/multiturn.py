#!/usr/bin/env python3
"""多轮工具调用测试：验证 AI 会自主连续调工具，而不是停下问用户。"""
import json
import urllib.request

import os

def _admin_pwd():
    """管理员密码不再硬编码。从环境变量或 /root/.leo-admin-pass 读。"""
    v = os.environ.get('LEO_ADMIN_PASS')
    if v:
        return v
    try:
        with open('/root/.leo-admin-pass') as f:
            return f.read().strip()
    except OSError:
        raise SystemExit('请设置 LEO_ADMIN_PASS，或把密码写入 /root/.leo-admin-pass')


B = 'http://127.0.0.1:8790'


def post(path, body, auth=None):
    req = urllib.request.Request(
        B + path,
        data=json.dumps(body, ensure_ascii=False).encode(),
        headers={'Content-Type': 'application/json',
                 **({'Authorization': auth} if auth else {})},
        method='POST')
    try:
        return json.load(urllib.request.urlopen(req, timeout=120))
    except urllib.error.HTTPError as e:
        print(f'  HTTP {e.code}: {e.read().decode()[:200]}')
        return None


# ── 登录拿面板 token ──
r = post('/api/auth/login', {'username': 'sxd', 'password': _admin_pwd()})
TOKEN = r['token']
AUTH = 'Bearer ' + TOKEN

# ── 取密钥 ──
req = urllib.request.Request(B + '/api/keys', headers={'Authorization': AUTH})
keys = json.load(urllib.request.urlopen(req, timeout=30))['keys']
full = None
for k in keys:
    if k['name'] == 'sxd':
        # 列表是脱敏的，但我们要用完整 key：直接用面板 token 也行
        full = k
        break
API_AUTH = AUTH   # 面板 token 也能过 /v1（checkApiKey 支持会话）

TOOLS = [
    {"type": "function", "function": {
        "name": "get_weather", "description": "查询城市天气",
        "parameters": {"type": "object", "properties": {"city": {"type": "string"}},
                       "required": ["city"]}}},
    {"type": "function", "function": {
        "name": "search_activities", "description": "搜索某城市的室内活动推荐",
        "parameters": {"type": "object", "properties": {
            "city": {"type": "string"}, "type": {"type": "string"}},
            "required": ["city"]}}},
]

QUESTION = '帮我查一下北京今天天气，如果下雨就给我推荐几个室内活动'

print('════ 第 1 轮：用户提需求 ════')
d = post('/v1/chat/completions',
         {'model': 'deepseek-r1', 'messages': [{'role': 'user', 'content': QUESTION}],
          'tools': TOOLS}, API_AUTH)
if not d or 'choices' not in d:
    print('  失败'); raise SystemExit(1)

c = d['choices'][0]
m = c['message']
print('  finish:', c['finish_reason'])
if m.get('content'):
    print('  content:', repr(m['content'][:150]))
calls = m.get('tool_calls') or []
for t in calls:
    print('  TOOL_CALL:', t['function']['name'], t['function']['arguments'])

if not calls:
    print('  ✗ 第1轮没调工具')
    raise SystemExit(1)

# ── 第 2 轮：喂回工具结果 ──
print()
print('════ 第 2 轮：喂回天气结果，看是否自主继续 ════')
call = calls[0]
hist = [
    {'role': 'user', 'content': QUESTION},
    {'role': 'assistant', 'content': None, 'tool_calls': [call]},
    {'role': 'tool', 'tool_call_id': call['id'],
     'content': json.dumps({'city': '北京', 'weather': '小雨',
                            'temp': '8~15℃', 'humidity': '78%'}, ensure_ascii=False)},
]
d2 = post('/v1/chat/completions',
          {'model': 'deepseek-r1', 'messages': hist, 'tools': TOOLS}, API_AUTH)
if not d2 or 'choices' not in d2:
    print('  失败'); raise SystemExit(1)

c2 = d2['choices'][0]
m2 = c2['message']
print('  finish:', c2['finish_reason'])
if m2.get('content'):
    print('  content:', repr(m2['content'][:200]))
calls2 = m2.get('tool_calls') or []
for t in calls2:
    print('  TOOL_CALL:', t['function']['name'], t['function']['arguments'])
print('  ✓ 自主继续调用工具' if calls2 else '  ✗ 没有继续调用（停下来问用户了）')

# ── 第 3 轮：再喂结果 ──
if calls2:
    print()
    print('════ 第 3 轮：喂回活动结果，看是否收尾 ════')
    call2 = calls2[0]
    hist2 = hist + [
        {'role': 'assistant', 'content': None, 'tool_calls': [call2]},
        {'role': 'tool', 'tool_call_id': call2['id'],
         'content': json.dumps({'activities': ['国家博物馆', '首都图书馆',
                                               '室内攀岩馆', '798 艺术区']},
                               ensure_ascii=False)},
    ]
    d3 = post('/v1/chat/completions',
              {'model': 'deepseek-r1', 'messages': hist2, 'tools': TOOLS}, API_AUTH)
    if d3 and 'choices' in d3:
        c3 = d3['choices'][0]
        m3 = c3['message']
        print('  finish:', c3['finish_reason'])
        if m3.get('content'):
            print('  content:', repr(m3['content'][:300]))
        calls3 = m3.get('tool_calls') or []
        if calls3:
            for t in calls3:
                print('  TOOL_CALL:', t['function']['name'], t['function']['arguments'])
            print('  (还在继续调工具，也算正常——说明没停)')
        else:
            print('  ✓ 收尾给出最终答案')

# ── 第 4 轮：验证纯闲聊时不乱调工具 ──
print()
print('════ 第 4 轮：闲聊，验证不会乱调工具 ════')
d4 = post('/v1/chat/completions',
          {'model': 'deepseek-r1',
           'messages': [{'role': 'user', 'content': '你好呀，今天心情不错'}],
           'tools': TOOLS}, API_AUTH)
if d4 and 'choices' in d4:
    c4 = d4['choices'][0]
    m4 = c4['message']
    print('  finish:', c4['finish_reason'])
    if m4.get('content'):
        print('  content:', repr(m4['content'][:100]))
    print('  ✓ 正确直接回答' if not m4.get('tool_calls') else '  ✗ 不该调工具却调了')