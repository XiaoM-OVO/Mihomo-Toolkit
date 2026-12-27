# 常驻 HTTP 订阅服务手册

将 Mihomo-Toolkit 部署为私有订阅转换 API 服务，支持实时拉取、自动缓存与鉴权。启动后即可在客户端直接订阅：`http://127.0.0.1:3000/sub`。

## 部署方式 A：Docker 容器化部署（推荐）

仓库内置了轻量基于 Alpine 的 Dockerfile 与 `docker-compose.yml`：

```bash
# 1. 准备本地配置文件
cp config.example.yaml config.yaml

# 2. 一键启动容器（映射 3000 端口，包含自动健康检查）
docker compose up -d
```

> **生产环境安全建议**：把端口映射改为 `127.0.0.1:3000:3000`，由本机 Nginx / Caddy 反代对外；若必须直接暴露到公网，请务必同时配置 `authToken` 与 `allowedHosts`。`docker-compose.yml` 中已给出对应注释示例。

## 部署方式 B：Node.js 本地/服务器直接启动

```bash
# 启动本地服务（默认监听 127.0.0.1:3000，自动读取根目录 config.yaml）
npm start

# 或通过环境变量自定义监听与配置
HOST=0.0.0.0 PORT=8080 CONFIG_PATH=/path/to/my-config.yaml AUTH_TOKEN=your-token npm start
```

## 服务端安全姿态与访问控制

| 监听场景 | 安全行为与访问控制 |
| :--- | :--- |
| **监听 `127.0.0.1`（默认）** | 仅本机可访问，动态参数 `?url=` 与 `?config=` 入口开放可用 |
| **监听非回环地址（如 `0.0.0.0`）且未配置 `authToken`** | **fail-closed**：自动拒绝 `?url=` / `?config=` 参数请求（返回 403）；无参数的 `/sub`（走本地 `config.yaml` 订阅清单）仍可访问 |
| **监听非回环地址且配置了 `authToken`** | 参数入口放行，但所有 `/sub` 请求必须携带 `?token=xxx` 或 `Authorization: Bearer xxx` |
| **请求 `Host` 与 `allowedHosts`** | 未配置 `allowedHosts` 且监听非回环地址时，未鉴权请求的 `Host` 不参与 `subDomain` 直连推导（fail-closed，防规则注入）；已通过 `authToken` 鉴权的请求仍按 `Host` 自动嗅探。配置后仅命中规则的 Host 生效，`*.example.com` 与 `+.example.com` 均为 DOMAIN-SUFFIX 语义（含裸域与任意级子域）。`Host` 只影响本次交付视图，不进入构建与缓存键 |
| **来源 IP 与 `trustedProxies`** | 仅当直连地址命中 `trustedProxies`（精确 IP / CIDR）时才采信 `X-Forwarded-For`，并从右向左跳过受信代理取真实客户端；未配置时一律使用直连地址，伪造转发头不会污染日志与限流判断 |
| **`?config=` 传入的远程配置** | 视为**不可信输入**：仅允许引用 http(s) 订阅源，且 DNS 控制面与本地资源类字段会被强制剥夺 |

> **Token 传递方式**：`?token=xxx` 会随完整 URL 落入 nginx / Caddy / CDN 等反代的访问日志与浏览器历史，HTTPS 只保护传输过程。客户端支持自定义请求头时请改用 `Authorization: Bearer xxx`；只能走 URL 时，请在反代日志格式中屏蔽查询串（如 nginx 的 `log_format` 去掉 `$request` 中的 `$args`）。本服务自身日志始终将 token 脱敏为 `***`。

## 多租户（Phase 1：账号登记表 + profile 隔离）

服务端支持多 profile 隔离运行。**未配置账号登记表时保持原有单 token 行为，输出与现有测试逐字节一致**；只有 `PROFILES_DIR/registry.yaml`（`PROFILES_DIR` 默认 `./data`，支持 `--profiles-dir` / `profilesDir` 覆盖）存在时，才进入多租户模式。

### 数据布局与管理员命令

```text
PROFILES_DIR/                       # 默认 ./data
  registry.yaml                     # 账号登记表：只存 token 哈希（sha256:<hex>），不含明文
  profiles/
    <profileId>.yaml                # 用户层配置：只允许 scope: profile 字段
```

```bash
./m-tk user add alice --name Alice --max-concurrent 2 --max-subscriptions 5
./m-tk user add me --role admin --from-config ./config.yaml
./m-tk user list [--json]
./m-tk user rotate alice
./m-tk user revoke alice
./m-tk user disable alice
./m-tk user enable alice
```

- 登记项含 `id / name / role(admin|user) / tokenHash / config / disabled / limits`；`config` 只能指向 `PROFILES_DIR/profiles/` 内的 `.yaml` 文件（目录逃逸与符号链接逃逸一律拒绝）。
- `add` / `rotate` 只在终端打印一次 `mtk_` 开头的随机 token；服务端只按 `sha256` 哈希索引查找。`revoke` 清空哈希，`disable` 停用账号；两者都会让旧 token 立即返回 401。
- registry 与 profile 配置都支持运行期热重载：更新 registry 后账号增删、token 轮换/停用立即生效；直接编辑 `profiles/<id>.yaml` 也会按 mtime 重新加载。
- 完整字段归属与后续 Phase 2 `/manage` 规划见 [MULTI_TENANT.md](MULTI_TENANT.md)。当前 Phase 1 **不提供 `/manage` HTTP 管理面/UI**，账号与配额统一经 CLI 维护。

### 鉴权、隔离与配额

- **凭据解析**：请求 token（`?token=` 或 `Authorization: Bearer`）先算哈希查 registry，命中且未停用则使用对应 profile；否则按常量时间比较回退到根配置 `authToken` / `AUTH_TOKEN`（映射为隐藏的 legacy admin profile，使用根 `config.yaml` 构建）。都未命中或账号已停用返回 401。`AUTH_TOKEN` 环境变量始终优先于根配置 `authToken`。
- **参数收窄**：普通 `user` profile 携带 `url` / `config` / `refresh` / `force` / `debug` / `mode` 查询参数返回 403（`os` 参数仍允许）；`admin` profile 与隐藏 legacy admin 可正常使用参数化入口。
- **fail-closed 加载**：profile 配置只允许 `scope: profile` 字段。出现 `include`、`servicesConfigFile`、`authToken`、`dns*`、挂载路径、`security` 等任意服务端字段，或未知字段、坏 YAML、缺失配置文件、超过 `maxSubscriptions` 配额时，该 profile 的 `/sub` 返回 `503`（`Retry-After: 5`，通用错误文案，不回显本地路径），不影响其他 profile。运行期从合法热更新到非法时保留上一份有效配置（与既有热重载语义一致）；启动即非法则进入加载失败状态。`subscriptions` 只接受 `http(s)` URL 与内联节点 URI，拒绝 `file://` 与本地路径。
- **隔离**：每个 profile 拥有独立产物缓存（`ProfileCache`，上限 16 条）、独立刷新冷却/退避/单飞状态与构建健康快照；缓存键 `profile:v3:<profileId 或 legacy>:<hash>`，不会跨租户命中。产物只包含本人订阅节点。
- **并发与配额**：每 profile 并发上限 `limits.maxConcurrentBuilds`（默认 2），超限返回 `429` + `Retry-After: 5`；全局并发上限沿用根配置 `maxConcurrentBuilds`（默认 8），超限返回 `503` + `Retry-After: 5`。每个 profile 的有效订阅数上限取 `min(limits.maxSubscriptions（默认 20）, 根 security.maxSubscriptionUrls（默认 20）)`。
- **`/healthz` 分级**：未鉴权、普通用户或无效 token 仅返回聚合字段（`status / service / version / uptime / activeBuilds / maxConcurrentBuilds / cache`），不暴露 profile 列表、订阅数量或失败标签；携带 admin 凭据（registry 中 `role: admin` 的 profile 或隐藏 legacy admin token）时额外返回 `profiles` 健康快照数组（每个 profile 的缓存/健康状态，不含 token 明文）。
- **后台任务**：多租户模式下由单一调度器遍历启用的 profile，按 profile 独立标记刷新/预热状态，避免 profile 间互相阻塞；优雅停机等待进行中的构建与刷新排空。

> 提示：`/sub?token=xxx` 仍会进入反代访问日志，建议使用 `Authorization: Bearer xxx` 或在反代日志格式中去除查询串；本服务自身日志始终对 token 脱敏。

## 接入方式选型

`authToken` 与 `allowedHosts` 是两个独立开关，按部署场景组合即可，无需同时开启：

| 部署场景 | 推荐组合 |
| :--- | :--- |
| 反代后面 + 已配置 `authToken` | 不必配置 `allowedHosts`：已鉴权请求仍按 `Host` 自动嗅探，保留订阅域名直连规则自适应 |
| 公网直接暴露 | `authToken` + `allowedHosts` 双保险：凭据控访问，白名单把 `Host` 收敛到已知域名，杜绝任意 Host 注入直连规则 |
| 客户端只会填 URL（Clash Verge Rev / FlClash） | 只能 `?token=xxx`（两个 GUI 均不支持自定义 `Authorization` 头），并在反代日志格式中屏蔽查询串 |
| curl / 脚本 / sing-box 等可设请求头 | `Authorization: Bearer xxx`，避免 token 进入 URL、浏览器历史与反代日志 |

## 硬性资源配额

单次最多 20 个订阅 URL、远程配置 ≤ 1MB、单订阅响应体 ≤ 8MB（流式截断）、单次构建节点总量 ≤ 5000、单订阅 ≤ 3000 节点、并发构建上限 8（超限返回 503）。

## 缓存与容灾行为

常驻服务对产物做进程内 SWR 缓存（`HIT` / `STALE` / `MISS` / `BYPASS`，默认 `cacheTtl` 300s、`cacheStaleMaxAge` 24h），单订阅失败独立退避并优先复用旧缓存，支持 `enableWarmup` 预热与 `autoRefreshInterval` 定时刷新，`?refresh=1` 受 `refreshCooldown` 冷却保护。完整状态机、退避曲线与代际保护见 [ARCHITECTURE.md](ARCHITECTURE.md) 的「内存 SWR 缓存与请求合并」一节，参数语义见 [CONFIGURATION.md](CONFIGURATION.md)。

> 拉取订阅偶尔报 403 / 502 但节点没有消失，是 **Stale 容灾兜底机制**在生效：远程订阅网络抖动或超时时系统自动重试；若依然失败，自动激活最近一次成功拉取的本地缓存快照（默认保留 24h）并打印告警，保障订阅抖动时节点配置持续可用。CLI 侧对应 `fetchStaleTtl`。
