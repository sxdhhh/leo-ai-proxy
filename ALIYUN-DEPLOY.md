# leo-ai-proxy 阿里云部署记录

## 访问入口

**面板**
```
http://$DEPLOY_HOST:8808/panel
```

**API Base**
```
http://$DEPLOY_HOST:8808/v1
```

## 为什么是 8808，不是 80/443

这是本次部署最关键的一条，实测结论：

| 端口 | 外部访问结果 |
|---|---|
| 80 | `403` `<title>Non-compliance ICP Filing</title>` |
| 443 | `400` |
| 8790 | `000`（安全组未放行） |
| 8788 | `200`（被 python3 占用） |
| 8807 | `200`（被 docker 占用） |
| **8808** | **`200` ✓ 本次选用** |

阿里云对未备案机器的 80/443 做强制拦截，nginx 配得再对，
从外部访问也会被阿里云侧返回 `403 Non-compliance ICP Filing`。
高位端口不受此限制，所以用 8808。

## 服务器信息

- 主机：`DEPLOY_HOST`（广州 · 阿里云 AS37963）
- 系统：Debian 13 (trixie) · kernel 6.18 · x86_64
- Node：v20.19.2（`/usr/bin/node`）
- 资源：40G 磁盘（余 26G）· 1.8G 内存
- 目录：`/opt/leo-ai-proxy`
- 单元：`leo-ai-proxy.service`（systemd, enabled）
- 监听：`127.0.0.1:8790`（不直接对外）
- 日志：`/opt/leo-ai-proxy/logs/proxy.log`

## 架构

```
外网 :8808
  └─ nginx (sites-enabled/leo-ai-proxy → sites-available/leo-ai-proxy.conf)
       └─ 127.0.0.1:8790  leo-ai-proxy (systemd)
            └─ https://xyks.yuanfudao.com
```

nginx 配置要点（SSE 必须关缓冲，否则会攒完才吐）：
```nginx
proxy_buffering off;
proxy_cache off;
proxy_read_timeout 600s;
proxy_send_timeout 600s;
chunked_transfer_encoding on;
proxy_set_header Connection '';
```

## 与 aws-1 的关系

同一份 `store.json` 同步过来：
- 15 个用户
- 4 个账号（xuyuqing / 1 / 老挂戏老叟dev / 灭绝师太）
- 4 个密钥

**两台机器各自独立跑，数据不自动同步。**
在阿里云上改账号/密钥，不会同步回 aws-1，反之亦然。
需要保持一致时手动同步：

```bash
# 从 aws-1 拉最新
PASS=$(head -1 /root/.vps-pass)
sshpass -p "$PASS" scp -o StrictHostKeyChecking=no \
  root@DEPLOY_HOST_AWS1:/opt/leo-ai-proxy/data/store.json /tmp/store-aws1.json

# 推到阿里云（先停服务，避免内存 cache 覆盖）
sshpass -p "$PASS" ssh -o StrictHostKeyChecking=no root@$DEPLOY_HOST \
  'systemctl stop leo-ai-proxy'
sshpass -p "$PASS" scp -o StrictHostKeyChecking=no \
  /tmp/store-aws1.json root@$DEPLOY_HOST:/opt/leo-ai-proxy/data/store.json
sshpass -p "$PASS" ssh -o StrictHostKeyChecking=no root@$DEPLOY_HOST \
  'chmod 600 /opt/leo-ai-proxy/data/store.json; systemctl start leo-ai-proxy'
```

⚠ **必须停服务再改 store.json**。否则服务内存里的 cache 会把旧数据
覆盖回去（这个坑在 aws-1 上踩过，丢了整张用户表）。

## 常用命令

```bash
systemctl status leo-ai-proxy
systemctl restart leo-ai-proxy
journalctl -u leo-ai-proxy -n 50 --no-pager
tail -f /opt/leo-ai-proxy/logs/proxy.log
curl -s http://$DEPLOY_HOST:8808/health
nginx -t && systemctl reload nginx
```

## 管理员

- 账号：`sxd`
- 密码：**不写在这里。** 见服务器 `/root/.leo-admin-pass`（权限 600），
  或 `systemctl cat leo-ai-proxy | grep ADMIN_PASS`。

要改密码，用仓库里的脚本（先停服、改完自验、再启服）：

```bash
systemctl stop leo-ai-proxy
python3 /opt/leo-ai-proxy/scripts/set_admin_password.py \
  /opt/leo-ai-proxy/data/store.json sxd '<新密码>'
systemctl start leo-ai-proxy
```

顺序不能反。`store.js` 的 `persist()` 用内存 `cache` 整体覆盖磁盘，
先改文件后重启会让旧值被写回去（这个坑踩过一次）。

管理员初始化读的是 systemd 环境变量 `ADMIN_PASS`，但它只在
「一个管理员都没有」时生效（`ensureAdmin`）；日常登录走的是
store.json 里的 scrypt 哈希，改密码改的是后者。


## 更新代码

```bash
# 本地打包（排除运行时数据）
cd /root
tar czf /tmp/leo.tar.gz --exclude='.git' --exclude='data/store.json' \
  --exclude='logs/*' --exclude='data/*.bak*' leo-ai-proxy/

# 上传并重启
PASS=$(head -1 /root/.vps-pass)
sshpass -p "$PASS" scp -o StrictHostKeyChecking=no /tmp/leo.tar.gz root@$DEPLOY_HOST:/tmp/
sshpass -p "$PASS" ssh -o StrictHostKeyChecking=no root@$DEPLOY_HOST \
  'cd /opt && tar xzf /tmp/leo.tar.gz && systemctl restart leo-ai-proxy'
```

## 回滚

```bash
# 停服务
systemctl stop leo-ai-proxy

# 恢复 nginx（如需）
rm -f /etc/nginx/sites-enabled/leo-ai-proxy
nginx -t && systemctl reload nginx

# 数据备份（每次操作前都留了）
ls -la /opt/leo-ai-proxy/data/store.json.*
```

## 如果以后要绑域名

1. 域名 A 记录指向 `DEPLOY_HOST`
2. 修改 `/etc/nginx/sites-available/leo-ai-proxy.conf` 的 `listen 8808` 改回 `80`/`443`
3. 但 **80/443 必须先完成 ICP 备案**，否则阿里云会拦成 403
4. 未备案时只能继续用 `:8808`，或走 Cloudflare 之类的 CDN 回源到 8808