#!/usr/bin/env python3
# -*- coding: utf-8 -*-
import json,time,urllib.request
GW='http://127.0.0.1:8790'
KEY=open('/tmp/leokey.txt').read().strip()
def ask(msgs,think=None,stream=False,timeout=180):
    p={'model':'leo-ai-chat','messages':msgs,'stream':stream}
    if think is not None: p['reasoning_effort']=think
    req=urllib.request.Request(GW+'/v1/chat/completions',data=json.dumps(p).encode(),headers={'Content-Type':'application/json','Authorization':'Bearer '+KEY})
    raw=urllib.request.urlopen(req,timeout=timeout).read().decode()
    if not stream:
        j=json.loads(raw); m=j['choices'][0]['message']
        return m.get('content') or '', m.get('reasoning_content') or ''
    txt='';rz=''
    for ln in raw.split('\n'):
        ln=ln.strip()
        if not ln.startswith('data:'): continue
        s=ln[5:].strip()
        if not s or s=='[DONE]': continue
        try: o=json.loads(s)
        except Exception: continue
        d=(o.get('choices') or [{}])[0].get('delta') or {}
        if d.get('content'): txt+=d['content']
        if d.get('reasoning_content'): rz+=d['reasoning_content']
    return txt,rz
print('='*72); print('1. think 长度（reasoning_effort 三档）'); print('='*72)
for lv in ['low','medium','high']:
    t,r=ask([{'role':'user','content':'23乘以17等于多少？'}],think=lv)
    print('  [%-6s] reasoning=%d 字  content=%d 字'%(lv,len(r),len(t)))
    print('    推理: '+(r or '(空)').replace('\n',' ')[:150])
    print('    正文: '+(t or '(空)').replace('\n',' ')[:80]); print()
    time.sleep(2)
print('='*72); print('2. 长对话（6 轮，看是否變差）'); print('='*72)
msgs=[{'role':'user','content':'记住数字 42，后面我会问。'}]
for i in range(1,6):
    msgs.append({'role':'assistant','content':'好的，记住了 42。'})
    msgs.append({'role':'user','content':'第%d轮：请回答 %d 加 %d 等于多少，然后告诉我刚才让你记的数字。'%(i,i,i)})
    t,r=ask(msgs)
    ok='42' in t
    print('  轮%d: 记住42=%s  len=%d  %s'%(i,'是' if ok else '否',len(t),t.replace('\n',' ')[:90]))
    msgs.append({'role':'assistant','content':t})
    time.sleep(2)
print()
print('='*72); print('3. 重复检测（流式，看是否拼接两次）'); print('='*72)
for i in range(3):
    t,r=ask([{'role':'user','content':'用一句话介绍你自己'}],stream=True)
    half=len(t)//2
    dup = half>10 and t[:half]==t[half:half*2]
    print('  第%d次 len=%d 首尾重复=%s'%(i+1,len(t),'是' if dup else '否'))
    print('    '+t.replace('\n',' ')[:120]); time.sleep(3)
