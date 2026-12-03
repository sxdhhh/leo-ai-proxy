#!/usr/bin/env python3
import json,time,urllib.request
GW='http://127.0.0.1:8790'
KEY=open('/tmp/leokey.txt').read().strip()
def ask(lv,q='23乘以17等于多少？'):
    p={'model':'leo-ai-chat','messages':[{'role':'user','content':q}],'stream':False}
    if lv: p['reasoning_effort']=lv
    req=urllib.request.Request(GW+'/v1/chat/completions',data=json.dumps(p).encode(),headers={'Content-Type':'application/json','Authorization':'Bearer '+KEY})
    j=json.loads(urllib.request.urlopen(req,timeout=180).read().decode())
    m=j['choices'][0]['message']
    return m.get('content') or '', m.get('reasoning_content') or '', j.get('usage')
for lv in ['low','medium','high']:
    for attempt in range(2):
        t,r,u=ask(lv)
        print('[%s 尝试%d] content=%d reasoning=%d usage=%s'%(lv,attempt+1,len(t),len(r),json.dumps(u) if u else 'none'))
        print('   reasoning: '+(r or '(空)').replace('\n',' ')[:120])
        print('   content:   '+(t or '(空)').replace('\n',' ')[:120])
        time.sleep(2)
    print()
