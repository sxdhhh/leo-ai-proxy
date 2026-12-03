#!/usr/bin/env python3
# -*- coding: utf-8 -*-
import json,random,string,time,urllib.request
HOST='https://xyks.yuanfudao.com'
URL=HOST+'/leo-ai-chat/api/ai-companion/chat?_productId=611&_appId=611&version=3.141.1'
d=json.load(open('/opt/leo-ai-proxy/data/store.json',encoding='utf-8'))
CK=[a['cookie'] for a in d['accounts'] if a.get('enabled',True) and a.get('cookie')][0]
def run(u):
    body={'lastEventId':'','messageId':'dup-%d-%s'%(int(time.time()*1000),''.join(random.choices(string.ascii_lowercase,k=5))),'sessionId':0,'userInput':u,'userInputAudioUrl':'','requireSpeech':False,'chatSource':0,'extraContents':[],'userChineseExerciseInfo':{'bookVersion':0,'grade':0,'semester':0},'hasBufferedAudioUrl':False}
    req=urllib.request.Request(URL,data=json.dumps(body).encode(),headers={'Content-Type':'application/json','Accept':'text/event-stream, application/json','Cookie':CK,'Referer':HOST+'/bh5/leo-web-ai-chat/single-chat.html'})
    raw=urllib.request.urlopen(req,timeout=150).read().decode('utf-8','replace')
    fr=[]
    for ln in raw.split('\n'):
        ln=ln.strip()
        if not ln.startswith('data:'): continue
        p=ln[5:].strip()
        if not p or p=='[DONE]': continue
        try: fr.append(json.loads(p))
        except Exception: pass
    return fr
fr=run('用一句话介绍你自己')
print('总帧数:',len(fr))
from collections import Counter
c=Counter(f.get('type') for f in fr)
print('type 分布:',dict(c))
print()
for f in fr:
    t=f.get('type')
    ctn=f.get('content')
    s=repr(ctn)[:70] if ctn is not None else '(none)'
    print('  type=%-3s len=%-5s %s'%(t,len(str(ctn)) if ctn is not None else 0,s))
