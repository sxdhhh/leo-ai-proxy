#!/usr/bin/env python3
"""把重建用户的密码统一设为 123456，之后他们可自助改密。

哈希参数与 src/users.js 严格一致：
    crypto.scryptSync(pwd, salt, 32, { N: 16384, r: 8, p: 1 })
salt 以十六进制字符串参与运算，dklen=32。
"""
import hashlib
import json
import shutil
import time

P = '/opt/leo-ai-proxy/data/store.json'
NEW_PWD = '123456'

# 只改这些重建用户，不动 sxd / admin
TARGETS = ['xiong', 'wzhdsghhh', 'xuyuqing', 'qwe', 'mb2kx',
           '123456789000', 'MiHuan', 'szdxfc', '13872813953', 'LJNB666']

d = json.load(open(P))

bak = P + '.before-setpwd-' + time.strftime('%m%d-%H%M%S')
shutil.copy2(P, bak)
print('备份:', bak)
print()


def hash_password(pwd, salt_hex):
    return hashlib.scrypt(pwd.encode(), salt=salt_hex.encode(),
                          n=16384, r=8, p=1, dklen=32).hex()


import secrets

changed = []
for u in d.get('users', []):
    if u['username'] not in TARGETS:
        continue
    salt = secrets.token_hex(16)
    u['salt'] = salt
    u['passwordHash'] = hash_password(NEW_PWD, salt)
    u['note'] = '密码已重置为初始值，登录后请自行修改'
    changed.append(u['username'])

json.dump(d, open(P, 'w'), ensure_ascii=False, indent=2)

print('=== 已重置密码 ===')
for n in changed:
    print('  %-16s %s' % (n, NEW_PWD))
print()
print('共 %d 个，总用户数 %d' % (len(changed), len(d['users'])))