#!/usr/bin/env python3
"""梳理悬空 ownerId 与原用户的对应关系，为重建做准备。"""
import json

P = '/opt/leo-ai-proxy/data/store.json'
d = json.load(open(P))

users = {u['id']: u for u in d.get('users', [])}

print('=== 现有用户 ===')
for uid, u in users.items():
    print('  %-20s %-12s %s' % (uid, u.get('username'), u.get('role')))

print()
print('=== 账号 -> ownerId 分组 ===')
groups = {}
for a in d.get('accounts', []):
    o = a.get('ownerId') or '(无)'
    groups.setdefault(o, []).append(('账号', a.get('name')))

for k in d.get('keys', []):
    o = k.get('ownerId') or '(无)'
    groups.setdefault(o, []).append(('密钥', k.get('name')))

for oid, items in groups.items():
    alive = oid in users
    print('  %-20s %s' % (oid, '（现存用户 %s）' % users[oid]['username'] if alive else '★ 悬空'))
    for t, n in items:
        print('      %s %s' % (t, n))

print()
print('悬空 ownerId 去重数:', len([o for o in groups if o not in users]))