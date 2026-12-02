#!/usr/bin/env python3
"""按备份里的原始 ownerId，把账号/密钥重新分配给重建后的用户。

原始映射来自 store.json.emergency-1202-234235（覆盖前的现场）：
    u_mx670xd50vdo -> xuyuqing
    u_mx670whyjec4 -> mb2kx
    u_mx66ofatizyb -> xiong
    u_mx69ala0bmhe -> MiHuan
    u_mx67877nf4sv -> LJNB666
    u_mx6akeb7yzp5 -> admin（现存）

做法：按账号/密钥的【名字】匹配，因为名字是稳定的业务标识。
"""
import json
import shutil
import time

P = '/opt/leo-ai-proxy/data/store.json'
SRC = '/opt/leo-ai-proxy/data/store.json.emergency-1202-234235'

cur = json.load(open(P))
old = json.load(open(SRC))

# 原始 ownerId -> 用户名
OID2NAME = {
    'u_mx670xd50vdo': 'xuyuqing',
    'u_mx670whyjec4': 'mb2kx',
    'u_mx66ofatizyb': 'xiong',
    'u_mx69ala0bmhe': 'MiHuan',
    'u_mx67877nf4sv': 'LJNB666',
    'u_mx6akeb7yzp5': 'admin',
}

name2uid = {u['username']: u['id'] for u in cur.get('users', [])}

# 旧文件里每个账号/密钥名 -> 应归属的用户名
acc_target = {}
key_target = {}
for a in old.get('accounts', []):
    n = a.get('name')
    o = a.get('ownerId')
    if o in OID2NAME:
        acc_target[n] = OID2NAME[o]
for k in old.get('keys', []):
    n = k.get('name')
    o = k.get('ownerId')
    if o in OID2NAME:
        key_target[n] = OID2NAME[o]

bak = P + '.before-reassign-' + time.strftime('%m%d-%H%M%S')
shutil.copy2(P, bak)
print('备份:', bak)
print()

print('=== 账号重新归属 ===')
moved = 0
for a in cur.get('accounts', []):
    n = a.get('name')
    tgt = acc_target.get(n)
    if not tgt:
        print('  %-18s 无原始记录，保持 %s' % (n, a.get('ownerId')))
        continue
    uid = name2uid.get(tgt)
    if not uid:
        print('  %-18s 目标用户 %s 不存在' % (n, tgt))
        continue
    a['ownerId'] = uid
    moved += 1
    print('  %-18s -> %s (%s)' % (n, tgt, uid))

print()
print('=== 密钥重新归属 ===')
kmoved = 0
for k in cur.get('keys', []):
    n = k.get('name')
    tgt = key_target.get(n)
    if not tgt:
        print('  %-18s 无原始记录，保持 %s' % (n, k.get('ownerId')))
        continue
    uid = name2uid.get(tgt)
    if not uid:
        print('  %-18s 目标用户 %s 不存在' % (n, tgt))
        continue
    k['ownerId'] = uid
    kmoved += 1
    print('  %-18s -> %s (%s)' % (n, tgt, uid))

json.dump(cur, open(P, 'w'), ensure_ascii=False, indent=2)
print()
print('完成：账号 %d 个，密钥 %d 个' % (moved, kmoved))