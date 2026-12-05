# 多机同步与根域名跳转

## 一、根域名跳转

访问根路径 `/` 会 302 跳到 `/panel`，地址栏统一。

| 入口 | 结果 |
|---|---|
| `https://leosxd.kdns.fr/` | `302 → /panel` |
| `https://leosxd.kdns.fr/panel` | `200` |
| `http://$DEPLOY_HOST:8808/` | `302 → /panel` |
| `http://$DEPLOY_HOST:8808/panel` | `200` |

之前是直接把面板渲染在 `/` 上——能用，但地址栏停在根路径，刷新和分享链接都不一致。

## 二、双向自动同步

两台机器（aws-1 与阿里云）的数据每 60 秒自动互相同步。

### 为什么不用拷 store.json

服务把数据缓存在内存里。直接改磁盘文件后，服务一重启（或任意一次 `persist()`）就把内存里的旧数据写回磁盘，覆盖刚拷进去的内容——**aws-1 上因此丢过整张用户表**。

所以同步走服务自己的接口，由 `store` 模块落地，内存与磁盘始终一致：

```
GET  /api/sync/pull     导出快照
POST /api/sync/push     接收快照并合并
```

鉴权用共享密钥 `SYNC_TOKEN`，两台机器用同一个值：

- 服务侧：`/etc/systemd/system/leo-ai-proxy.service.d/sync.conf` 以 `Environment=` 注入
- 定时任务侧：`/etc/systemd/system/leo-sync.service` 里也写了一份

没配 token 时接口直接返回 `503`，等于自动禁用——不会出现"忘了配鉴权就裸奔"的情况。

### 合并规则

每条记录带 `updatedAt`：

| 情况 | 处理 |
|---|---|
| 对端有、本端没有 | 新增 |
| 两端都有，对端更新更晚 | 覆盖本端 |
| 两端都有，本端更新或相同 | 保留本端 |
| 本端有、对端没有 | 保留（不删） |

**不做删除同步**：删账号是低频操作，误删代价远大于多留一条。要删就在两端各删一次。

同步范围只含 `accounts` / `keys` / `users` 三个集合：

- `settings` 不同步——各机可以有不同的流式节奏等配置，不该互相覆盖
- `sessions` 不同步——本机会话跨机复制等于共享登录态

### 部署信息

| 项 | aws-1 | 阿里云 |
|---|---|---|
| IP | `DEPLOY_HOST_AWS1` | `DEPLOY_HOST` |
| 对端地址 | `http://$DEPLOY_HOST:8808` | `https://leosxd.kdns.fr` |
| 本机地址 | `http://127.0.0.1:8790` | `http://127.0.0.1:8790` |

阿里云这边对端必须用域名而不是 `DEPLOY_HOST_AWS1:8790`：aws-1 的 8790 只监听本地，对外由 Caddy 在 443 按域名反代，直连 IP 的 8790 是 `000`。

### 相关文件

```
src/sync.js                       合并策略（纯函数 planMerge）+ token 校验
src/store.js                      exportSnapshot() / applyMerge()
src/panel.js                      两条同步路由
scripts/sync.sh                   同步执行脚本（双向，python3 解析 JSON）
/etc/systemd/system/leo-sync.service
/etc/systemd/system/leo-sync.timer
/etc/systemd/system/leo-ai-proxy.service.d/sync.conf    注入 SYNC_TOKEN
/opt/leo-ai-proxy/logs/sync.log   只在有实际变更时写，避免刷屏
```

### 常用命令

```bash
# 看 timer 下次执行
systemctl list-timers leo-sync.timer

# 立刻跑一次同步
systemctl start leo-sync.service

# 看同步日志（只在有变更时才有输出）
tail -20 /opt/leo-ai-proxy/logs/sync.log

# 临时关闭同步
systemctl stop leo-sync.timer

# 手动对比两端数据
curl -s -H "X-Sync-Token: $TOKEN" http://127.0.0.1:8790/api/sync/pull
```

## 三、踩过的坑

### `Cannot access 'body' before initialization`

同步路由写在了 `const body = ...` 之前，`await body()` 触发 TDZ。表现为接口返回这个错误、脚本 `exit=0` 但什么也没同步。

修法：把 `url` / `body` 的定义提到同步路由之前，并删掉后面重复的定义。

### `norm()` 白名单会丢掉 updatedAt

`store` 里的 `norm()` / `normKey()` 是字段白名单，不认识的字段直接丢弃。加 `updatedAt` 时必须在白名单里显式列出，否则每次 `persist()` 都会把它抹掉，合并退化成"永远保留本端"。
