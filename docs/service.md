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

## 多租户（Phase 1 账号登记表 + profile 隔离；Phase 2 `/manage` 自助配置）

服务端支持多 profile 隔离运行。**未配置账号登记表时保持原有单 token 行为，输出与现有测试逐字节一致**；只有 `PROFILES_DIR/registry.yaml`（`PROFILES_DIR` 默认 `./data`，支持 `--profiles-dir` / `profilesDir` 覆盖）存在时，才进入多租户模式并挂载 `/manage`。

### 数据布局与管理员命令

```text
PROFILES_DIR/                       # 默认 ./data
  registry.yaml                     # 账号登记表：只存 token 哈希（sha256:<hex>），不含明文
  profiles/
    <profileId>.yaml                # 用户层配置：只允许 scope: profile 字段
    <profileId>.history/<ts>.yaml   # 保存前自动备份（默认保留最近 5 版）
  audit.jsonl                       # 审计日志（JSONL，权限 600，大小上限与轮转）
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
- registry 与 profile 配置都支持运行期热重载：更新 registry 后账号增删、token 轮换/停用立即生效；直接编辑 `profiles/<id>.yaml` 也会按文件变化（`mtimeMs + size + ino`）重新加载。
- CLI 账号操作（`add` / `rotate` / `revoke` / `disable` / `enable`）会向 `PROFILES_DIR/audit.jsonl` 追加审计记录，只记动作/账号/角色，不写 token 明文或完整哈希。
- 完整字段归属与接口契约见 [MULTI_TENANT.md](MULTI_TENANT.md)；Phase 1 实施记录见 [history/multi-tenant-phase1.md](history/multi-tenant-phase1.md)，Phase 2 见 [history/multi-tenant-phase2.md](history/multi-tenant-phase2.md)。

### 自助管理页 `/manage`（Phase 2 + Phase 3 分流表编辑器）

仅当 `PROFILES_DIR/registry.yaml` 存在时挂载；未启用 registry 时 `/manage` 与 `/manage/api/*` 均返回 404，旧部署行为不变。页面为服务端直接托管的静态资源（零构建工具、零新增依赖、无内联脚本/样式）：

| 路径 | 说明 |
| :--- | :--- |
| `GET /manage` / `GET /manage/` | 静态登录与自助管理页面 |
| `GET /manage/static/app.js` / `app.css` | 前端脚本与样式（与页面同源） |

#### 会话、CSRF 与限速

1. 用户在登录页输入 token，`POST /manage/api/login`（token 只放 JSON 请求体）换取内存会话；响应下发 `HttpOnly; SameSite=Strict` Cookie：本地回环 HTTP 使用 `mtk_session`，HTTPS / 显式 `publicOrigin` / 受信代理下使用 `Secure` 的 `__Host-mtk_session`。是否 HTTPS 由显式配置、TLS socket 或受信代理信息决定，不盲信客户端伪造头；本地调试可显式允许 HTTP。
2. `/manage` 从不接受 `?token=` 查询串（出现即 400）；现有 `/sub?token=` 仅为客户端兼容保留。
3. 会话空闲 30 分钟 / 绝对 12 小时过期；重登、token 轮换/吊销或账号停用会立即令旧会话失效（会话绑定 profile 运行态与 `tokenHash`）。重启进程后会话清空，需重新登录。
4. 写操作（`PUT`、`preview`、`logout`）强制同源 `Origin`/`Referer` 校验与 `X-CSRF-Token` 头（`GET /manage/api/session` 可恢复 CSRF token 与过期时间，不返回 token 明文）。
5. 登录失败按来源 IP 限速（5 次/分钟），超限返回 429 + `Retry-After`；写接口按 profile+IP 限速（30 次/分钟）。所有响应带 `Cache-Control: no-store`、`no-cache`、`X-Content-Type-Options: nosniff`、`Referrer-Policy: no-referrer`、`X-Frame-Options: DENY` 与严格 CSP（`default-src 'self'`、`object-src 'none'`、`base-uri 'none'`、`frame-ancestors 'none'`、`form-action 'self'`，无 `unsafe-inline`）。
6. 非回环部署下，`/manage` 需要 HTTPS（受信反代 TLS 终止或 `manage.secureCookies`/`publicOrigin` 显式配置）；如确需内网明文调试可显式设置 `MANAGE_ALLOW_INSECURE_HTTP=1`（或选项 `manage.allowInsecureHttp`）。公开来源可用 `MANAGE_PUBLIC_ORIGIN=https://your.domain`（或选项 `manage.publicOrigin`）显式固定，Cookie `Secure` 也可用 `MANAGE_COOKIE_SECURE=1/0`（或 `manage.secureCookies`）覆盖。

#### 接口契约

| 方法与路径 | 作用 | 权限 |
| :--- | :--- | :--- |
| `POST /manage/api/login` | 请求体 `{ token }` 换取会话 Cookie 与 CSRF token | 公开（限速） |
| `POST /manage/api/logout` | 销毁会话并清除 Cookie | 会话（CSRF） |
| `GET /manage/api/session` | 恢复当前会话 CSRF token、过期时间与 profile 摘要（不含 token 明文） | 会话 |
| `GET /manage/api/profile` | 返回纳管字段元数据、当前用户层配置、`etag` 与 `routingHelp` 速查（可用预设/服务/字段/目标/示例）；订阅 URL 默认打码，`?reveal=1` 返回本人完整值并写审计 | 会话 |
| `PUT /manage/api/profile` | 字段级 patch 保存；必须携带 `If-Match`；成功返回新 `ETag` | 会话（CSRF） |
| `POST /manage/api/profile/preview` | 静态校验草稿（不写盘、不触网、不构建）+ 已保存配置的只读缓存摘要 | 会话（CSRF） |
| `GET /manage/api/profile/health` | 本人 profile 最近构建健康快照与缓存统计 | 会话 |

错误响应统一为 `{ ok: false, errors: [{ path, code, message }] }`；HTTP 状态码：未知字段/未纳管字段/打码占位符 400、服务端字段 403、配置校验失败（类型/枚举/结构/配额/URL 字面量）422、配置或请求体过大 413、缺失 `If-Match` 428、`etag` 不匹配 409（响应头与响应体带当前 `etag`，需重新加载后保存）。

#### 保存语义、备份与审计

- **字段级 patch**：请求体只包含修改的 dirty 字段；缺省＝保留原值、出现＝覆盖、空数组＝清空列表、可重置字段标量 `null`＝删除该键回退默认。`routing` 以 YAML 数组文本提交（`routing-yaml`，不含顶层 `routing:`；`null` 删除键回退默认分流表，页面清空文本会自动提交 `null`），由 YAML Document 解析后走同一套 `validateProfileDraft` fail-closed 校验（错误路径定位到 `routing[i]` / `routing[i].field`），写回时局部替换 `routing` 节点并保留条目内注释、其他字段/注释/顺序；提交旧的 `routingPresets` 合成字段按未知字段 400 拒绝。页面在编辑器旁提供服务/字段/目标/示例速查（来自服务目录、预设表与当前 profile 的自定义服务/池，不展示 `providerOnly` 内部条目；`@pool:` 目标需加引号），不提供与 DSL 语义冲突的布尔开关或完整图形化分流编辑器。
- **写回方式**：读现有文件 → 白名单 patch 合并（YAML Document API 局部更新，保留未纳管字段语义与注释）→ 在归一化副本上执行 `validateProfileDraft`（不把归一化默认值写回文件）→ 备份旧文件到 `profiles/<id>.history/<ts>.yaml` → 同目录临时文件 + fsync + 原子 rename → 备份轮转（保留最近 5 版）→ 追加 `audit.jsonl`。`etag` 比对、patch、校验、写盘、备份与审计均在 per-profile 串行临界区内完成，并发双写只有一个成功，另一个 409。
- **即时生效**：保存成功后同步更新 profile 运行时配置，`/sub` 立即按新配置构建；非法保存不落盘、不影响仍在生效的旧配置。
- **打码与 reveal**：`GET` 默认把订阅 URL/URI 替换为 `***REDACTED***`；编辑订阅数组需显式打开页面「显示完整链接」开关重新取得完整值。提交值中若包含打码占位符，返回 400 `masked-value` 且不落盘；`reveal=1` 会写入 `profile_reveal` 审计（仅记录动作/IP，不记录 URL）。
- **预览**：只做静态校验与归一化摘要（订阅条数、内联节点数、组/路由规模、输出模式）；缓存摘要通过 `ProfileCache.peek` 非变更读取「当前已保存配置」最近缓存条目（时间、剩余 TTL、降级/失败标签、产物规模），不累加命中/未命中统计、不刷新 LRU，明确标注非草稿构建；无缓存时提示保存后访问 `/sub`。草稿产物/激活摘要预览留到 Phase 3。
- **审计日志**：`PROFILES_DIR/audit.jsonl` 记录 `login` / `login_failed`（只记哈希前缀）/ `logout` / `session_denied` / `profile_reveal` / `profile_save`（结果含 `ok` / `conflict` / `rejected`，只记字段名与错误码，不记字段取值或 token 明文）；文件权限 600，写入前检查大小并在超限时轮转为 `audit.jsonl.1...`。
- **表单范围**：一期「订阅清单」、二期「常用清洗/重命名开关」（`enableDedupe`、`enableNodeSort`、`removeInfoNodes`、`enableNodeRename`、`renameTemplate`、`strictRegionMatch`）、三期「`routing` YAML 文本编辑器 + 速查提示」；`routing` 不提供开关式预设控件，`groups`、`customRuleProviders`、`pools`/`exemptGroups`、进程名单的图形化编辑与整份 raw YAML 编辑留到后续 Phase 3（`groups`、`pools`/`exemptGroups` 等当前仍可直接编辑文件热重载）。
- **Docker 持久化**：`docker-compose.yml` 已将 `./data` 挂载到 `/app/data` 并设置 `PROFILES_DIR=/app/data`；未在其中创建 `registry.yaml` 时服务保持旧单 token 模式，行为不变。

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
