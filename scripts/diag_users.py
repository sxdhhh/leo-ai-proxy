#!/usr/bin/env python3
"""诊断用户与账号归属。"""
import json

P = '/opt/leo-ai-proxy/data/store.json'
d = json.load(open(P))

users = {u['id']: u for u in d.get('users', [])}

print('=== 现有用户 (%d) ===' % len(users))
for uid, u in users.items():
    print('  %-20s %-10s role=%s' % (uid, u.get('username'), u.get('role')))

print()
print('=== 账号归属检查 (%d) ===' % len(d.get('accounts', [])))
orphan = 0
for a in d.get('accounts', []):
    o = a.get('ownerId')
    ok = o in users
    if not ok:
        orphan += 1
    print('  %-16s owner=%-20s %s' % (a.get('name'), o, 'OK' if ok else '悬空'))

print()
print('=== 密钥归属 ===')
for k in d.get('keys', []):
    o = k.get('ownerId')
    print('  %-18s owner=%-20s %s' % (k.get('name'), o, 'OK' if o in users else '悬空'))

print()
print('孤儿账号数:', orphan)
print('sessions:', len(d.get('sessions', [])))