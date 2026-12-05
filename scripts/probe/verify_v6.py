#!/usr/bin/env python3
import json,time,urllib.request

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

GW='http://127.0.0.1:8790'
KEY=open('/tmp/leokey.txt').read().strip()
def ask(q,stream=False,think=None,timeout=180):
    p={'model':'leo-ai-chat','messages':[{'role':'user','content':q}],'stream':stream}
    if think: p['reasoning_effort']=think
    req=urllib.request.Request(GW+'/v1/chat/completions',data=json.dumps(p).encode(),headers={'Content-Type':'application/json','Authorization':'Bearer '+KEY})
    t0=time.time()
    raw=urllib.request.urlopen(req,timeout=timeout).read().decode()
    dur=time.time()-t0
    if not stream:
        j=json.loads(raw); m=j['choices'][0]['message']
        return m.get('content') or '', j['choices'][0].get('finish_reason'), dur
    txt=''
    fr=''
    for ln in raw.split('\n'):
        ln=ln.strip()
        if not ln.startswith('data:'): continue
        s=ln[5:].strip()
        if not s or s=='[DONE]': continue
        try: o=json.loads(s)
        except Exception: continue
        c=(o.get('choices') or [{}])[0]
        d=c.get('delta') or {}
        if d.get('content'): txt+=d['content']
        if c.get('finish_reason'): fr=c['finish_reason']
    return txt,fr,dur
print('='*70); print('1. 截断标记（finish_reason）'); print('='*70)
for i in range(2):
    t,fr,d=ask('用一句话介绍你自己',stream=True)
    print('  流式%d: finish=%s len=%d %.2fs'%(i+1,fr,len(t),d)); time.sleep(2)
t,fr,d=ask('用一句话介绍你自己')
print('  非流式: finish=%s len=%d %.2fs'%(fr,len(t),d))
print()
print('='*70); print('2. 角色扮演'); print('='*70)
for q in ['你扮演一个中世纪骑士，用骑士的口吻介绍一下你自己','角色扮演成一个严厉的数学老师']:
    t,fr,d=ask(q)
    print('  Q: '+q); print('  A: '+(t or '(空)').replace('\n',' ')[:160]); print()
    time.sleep(2)
print('='*70); print('3. 统计看板 API'); print('='*70)
def adm(path,method='GET',data=None):
    import urllib.error
    tk=None
    # 管理员登录拿 token
    body=json.dumps({'username':'sxd','password': _admin_pwd()}).encode()
    r=urllib.request.Request(GW+'/api/auth/login',data=body,headers={'Content-Type':'application/json'})
    tk=json.loads(urllib.request.urlopen(r,timeout=20).read().decode()).get('token')
    req=urllib.request.Request(GW+path,headers={'Authorization':'Bearer '+tk})
    return json.loads(urllib.request.urlopen(req,timeout=20).read().decode())
s=adm('/api/metrics/summary')
print('  summary:',json.dumps(s.get('summary',{}),ensure_ascii=False)[:300])
sr=adm('/api/metrics/series')
print('  series 桶数:',len(sr.get('series',[])))
rc=adm('/api/metrics/recent?n=5')
print('  recent 条数:',len(rc.get('list',[])))
if rc.get('list'):
    print('  最新一条:',json.dumps(rc['list'][0],ensure_ascii=False))
