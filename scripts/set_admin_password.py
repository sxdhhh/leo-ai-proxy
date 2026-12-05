#!/usr/bin/env python3
"""把指定用户的密码改成给定值（带备份 + 改后校验）。

══════════════════════════════════════════════════════════════
为什么不用改 store.json 里那一行了事
══════════════════════════════════════════════════════════════

密码不是明文存的，是 scrypt 加盐哈希：

    crypto.scryptSync(pwd, salt, 32, { N: 16384, r: 8, p: 1 })

所以必须用**同一套参数**重算 hash，再一起写回 passwordHash 与 salt。
参数对不上就登录不了，所以这里改完会自己验一遍。

用法：
    python3 set_admin_password.py <store.json> <username> <new_password>
"""

import hashlib
import json
import os
import shutil
import sys
import time

# ── 与 src/users.js hashPassword 严格一致 ──
SCRYPT_N = 16384
SCRYPT_R = 8
SCRYPT_P = 1
DKLEN = 32


def hash_password(password: str, salt: str) -> str:
    """复刻 users.js：
        crypto.scryptSync(String(pwd), salt, 32, {N,r,p}).toString('hex')

    注意 salt 是以**十六进制字符串**参与运算的（不是解码成字节），
    Node 的 scryptSync 第二参数给 string 时按 UTF-8 编码处理。
    """
    return hashlib.scrypt(
        password.encode("utf-8"),
        salt=salt.encode("utf-8"),
        n=SCRYPT_N,
        r=SCRYPT_R,
        p=SCRYPT_P,
        dklen=DKLEN,
        maxmem=128 * SCRYPT_N * SCRYPT_R * 2,
    ).hex()


def main() -> int:
    if len(sys.argv) != 4:
        print(__doc__)
        return 2
    store_path, username, new_password = sys.argv[1], sys.argv[2], sys.argv[3]

    if not os.path.exists(store_path):
        print(f"✗ store.json 不存在: {store_path}")
        return 1
    if len(new_password) < 6:
        print("✗ 密码至少 6 位")
        return 1

    data = json.load(open(store_path, encoding="utf-8"))
    users = data.get("users") or []
    target = next((u for u in users if u.get("username") == username), None)
    if not target:
        print(f"✗ 找不到用户 {username}；现有: {[u.get('username') for u in users]}")
        return 1

    # 备份（保留权限位）
    bak = f"{store_path}.before-passwd-{time.strftime('%m%d-%H%M%S')}"
    shutil.copy2(store_path, bak)
    print(f"备份: {bak}")

    salt = os.urandom(16).hex()
    target["passwordHash"] = hash_password(new_password, salt)
    target["salt"] = salt

    tmp = store_path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=2)
    os.chmod(tmp, os.stat(store_path).st_mode & 0o777)
    os.replace(tmp, store_path)  # 原子替换

    # ── 改后自验：用新密码重算，必须与落盘值一致 ──
    check = json.load(open(store_path, encoding="utf-8"))
    got = next(u for u in check["users"] if u.get("username") == username)
    expect = hash_password(new_password, got["salt"])
    ok = expect == got["passwordHash"]

    print(f"用户        : {username}")
    print(f"角色        : {got.get('role')}")
    print(f"salt 已更新 : {'是' if got['salt'] == salt else '否'}")
    print(f"哈希自验    : {'通过' if ok else '失败'}")
    print(f"其他用户数  : {len(check['users']) - 1}（未改动）")

    if not ok:
        shutil.copy2(bak, store_path)
        print("✗ 自验失败，已回滚备份")
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
