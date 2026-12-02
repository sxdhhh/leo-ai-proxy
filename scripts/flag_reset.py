#!/usr/bin/env python3
"""给重建的 10 个用户打上 passwordReset 标记。

这样他们登录成功后会被提示「密码是初始值，请立即修改」；
改完密码后端会自动清掉标记，不再提示。
"""
import json
import shutil
import time

P = '/opt/leo-ai-proxy/data/store.json'
TARGETS = ['xiong', 'wzhdsghhh', 'xuyuqing', 'qwe', 'mb2kx',
           '123456789000', 'MiHuan', 'szdxfc', '13872813953', 'LJNB666']

d = json.load(open(P))

bak = P + '.before-flag-' + time.strftime('%m%d-%H%M%S')
shutil.copy2(P, bak)
print('备份:', bak)

n = 0
for u in d.get('users', []):
    if u['username'] in TARGETS:
        u['passwordReset'] = True
        n += 1

json.dump(d, open(P, 'w'), ensure_ascii=False, indent=2)
print('已标记 %d 个用户' % n)
for u in d.get('users', []):
    if u.get('passwordReset'):
        print('   ', u['username'])