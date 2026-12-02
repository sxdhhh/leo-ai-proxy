#!/usr/bin/env python3
"""重建丢失的用户，并恢复账号/密钥的原始归属。

密码哈希（scrypt+salt）随文件覆盖丢失，无法还原。
这里用一次性随机密码重建账号，密码打印出来交给本人。

哈希参数必须与 src/users.js 完全一致：
    crypto.scryptSync(pwd, salt, 32, { N: 16384, r: 8, p: 1 })
注意 salt 是【十六进制字符串】直接参与运算，不是字节；dklen=32。
"""
import hashlib
import json
import secrets
import shutil
import string
import time

P = '/opt/leo-ai-proxy/data/store.json'

d = json.load(open(P))

# 悬空 ownerId -> 用户名（依据备份里的归属 + 日志注册顺序）
OWNER_MAP = {
    'u_mx66ofatizyb': 'xiong',
    'u_mx670xd50vdo': 'xuyuqing',
    'u_mx670whyjec4': 'mb2kx',
    'u_mx69ala0bmhe': 'MiHuan',
    'u_mx67877nf4sv': 'LJNB666',
}

existing = {u['username'] for u in d.get('users', [])}
print('现有用户:', sorted(existing))

ALL_LOST = ['xiong', 'wzhdsghhh', 'xuyuqing', 'qwe', 'mb2kx',
            '123456789000', 'MiHuan', 'szdxfc', '13872813953', 'LJNB666']
todo = [n for n in ALL_LOST if n not in existing]
print('待重建 (%d):' % len(todo), todo)
print()

bak_file = P + '.before-restore-' + time.strftime('%m%d-%H%M%S')
shutil.copy2(P, bak_file)
print('备份:', bak_file)
print()


def hash_password(pwd, salt_hex):
    # 与 users.js 一致：salt 以字符串形式参与，dklen=32
    return hashlib.scrypt(pwd.encode(), salt=salt_hex.encode(),
                          n=16384, r=8, p=1, dklen=32).hex()


created = []
for name in todo:
    pwd = ''.join(secrets.choice(string.ascii_letters + string.digits) for _ in range(10))
    salt = secrets.token_hex(16)
    h = hash_password(pwd, salt)
    uid = 'u_' + secrets.token_hex(8)
    d['users'].append({
        'id': uid,
        'username': name,
        'passwordHash': h,
        'salt': salt,
        'role': 'user',
        'enabled': True,
        'createdAt': int(time.time() * 1000),
        'lastLogin': 0,
        'note': '重建（原密码哈希已丢失）',
    })
    created.append((name, pwd, uid))
    for old_oid, uname in OWNER_MAP.items():
        if uname != name:
            continue
        for a in d.get('accounts', []):
            if a.get('ownerId') == old_oid:
                a['ownerId'] = uid
        for k in d.get('keys', []):
            if k.get('ownerId') == old_oid:
                k['ownerId'] = uid

json.dump(d, open(P, 'w'), ensure_ascii=False, indent=2)

print('=== 重建完成 ===')
print('%-16s %-14s %s' % ('用户名', '一次性密码', '用户ID'))
for name, pwd, uid in created:
    print('%-16s %-14s %s' % (name, pwd, uid))
print()
print('总用户数:', len(d['users']))
print('账号数:', len(d['accounts']), '密钥数:', len(d['keys']))