# 部署记录

## 当前线上

| 入口 | 地址 |
|---|---|
| 独立域名 | https://leosxd.kdns.fr/ |
| 独立域名（HTTP） | http://leosxd.kdns.fr/ |
| 托管子路径 | https://DEPLOY_DOMAIN/server/leo-ai-proxy/ |

两套入口指向同一个进程（127.0.0.1:8790）。

## 服务器

- 主机：DEPLOY_HOST_AWS1（aws-1）
- 目录：/opt/leo-ai-proxy
- 单元：leo-ai-proxy.service（systemd, enabled）
- 监听：127.0.0.1:8790（不对外）
- 日志：/opt/leo-ai-proxy/logs/proxy.log

## 前置

- Caddy 在 :443 终结 TLS，按 SNI 分发
- LocalHub 独占 :80，并兼作 leosxd 的明文入口（extraHosts 分流）
- 项目自带 vendor（sign + 设备链），不依赖外部 pk-node

## 常用命令

```bash
systemctl status leo-ai-proxy
systemctl restart leo-ai-proxy
journalctl -u leo-ai-proxy -n 50 --no-pager
tail -f /opt/leo-ai-proxy/logs/proxy.log
curl -s https://leosxd.kdns.fr/health
```

## 更新代码

```bash
# 本地
tar czf /tmp/leo.tar.gz --exclude='.git' --exclude='data/store.json' leo-ai-proxy/
scp /tmp/leo.tar.gz root@DEPLOY_HOST_AWS1:/tmp/

# 服务器
cd /opt && tar xzf /tmp/leo.tar.gz
systemctl restart leo-ai-proxy
```

注意：`data/store.json` 是运行时数据（账号/密钥/用户），**不要覆盖**。
