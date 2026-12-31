# 多租户与自助配置（设计文档）

> **状态**：**Phase 1 已实施**（记录见 [history/multi-tenant-phase1.md](history/multi-tenant-phase1.md)）；**Phase 2 已实施**（记录见 [history/multi-tenant-phase2.md](history/multi-tenant-phase2.md)，`/manage` 管理面仅在 registry 存在时挂载）；**Phase 3 部分实施**（`/manage` 内 `routing` YAML 文本编辑器 + 可用服务/字段/目标/示例速查，其余 Phase 3 项可选）。
> 本文定义目标、边界与接口契约；实施记录移入 `docs/history/`。  
> 相关契约：[service.md](service.md)、[security.md](security.md)、[CONFIGURATION.md](CONFIGURATION.md)、[ARCHITECTURE.md](ARCHITECTURE.md)。

---

## 1. 背景与目标

当前常驻服务是**单 token 单配置**：`config.yaml` 通过 `CONFIG_PATH` 指定，`authToken`（或 `AUTH_TOKEN`）只有一个，配置只能由管理员改文件。多人共用一台 VPS 时，其他用户增删订阅、调整分流都得提需求让管理员改。

目标：

1. **多 token → 多 profile**：每个用户一条独立凭据，对应一份独立配置；请求之间配置、缓存、健康状态、并发配额互不串扰。
2. **用户自助改自己的配置**：无需管理员审批，管理员只负责开/停账号、发/吊销 token、配额与全局默认。
3. **保留只读预览**：保存前先做静态校验预览（真实产物/激活摘要的草稿预览留到 Phase 3），保存后立即可用。
4. **向后兼容**：不启用多租户时行为与现状逐字节一致，现有测试与 golden 基线全部保持。

非目标（明确不做）：

- 用户注册、找回密码、邮箱验证、细粒度 RBAC；账号由管理员发放 token。
- 管理员 Web 后台（全局配置仍由管理员改文件 / CLI 维护）。
- 修改任何生成产物语义（节点清洗、策略组拓扑、分流规则、DNS 等一律复用现有流水线）。
- 跨租户共享配置或订阅。
- Phase 1 / 2 不做“整份 raw YAML 在线编辑”（见 §8 Phase 3）。

---

## 2. 权限分层与字段归属

把配置拆成两层，**字段归属以 `src/data/field-registry.js` 的单一事实源为准**：

| 层 | 内容 | 谁能读 | 谁能写 |
| :--- | :--- | :--- | :--- |
| **服务端层（server）** | 监听/鉴权/反代信任、`include` / `servicesConfigFile`、本地路径与挂载、并发与刷新配额、`output`、`security`、本机控制面字段 | 管理员 | 仅管理员（改文件 / CLI） |
| **用户层（profile）** | `subscriptions`、`routing`、`groups`、自定义服务/规则、节点清洗与命名、DNS 覆盖产物、裂变、进程名单、图标、测速参数等 | 本人 + 管理员 | 本人（经管理接口）+ 管理员 |
| **账号登记（registry）** | profile id、角色、token 哈希、配置文件路径、配额、启停 | 管理员 | 仅管理员 |

### 2.1 新增 `scope` 维度

现有 `trust` 回答的是「远程 `?config=` 能不能写这个字段」，`scope` 回答的是「这是不是服务端级字段」。两者**独立**，不能复用：

- `routing` / `groups` / `customRuleProviders` 的 `trust: 'local'`（远程配置必须剥离），但归属用户层 `scope: 'profile'`；`routing` 在 Phase 3 以 YAML 数组文本纳入 `/manage`（不提供开关式预设，带服务/字段/目标/示例速查），`groups` / `customRuleProviders` 暂不纳管（直接编辑 profile 文件热重载）；
- `include` / `servicesConfigFile` 既 `trust: 'local'` 又 `scope: 'server'`；
- 安全默认：**未登记字段一律禁止写入用户层**（fail-closed）。

已定稿的 `scope: 'server'` 清单（27 项，详见 [CONFIGURATION.md §1.2.1](CONFIGURATION.md#121-字段归属层-scope-与多租户)）：

- 基础：`include`、`servicesConfigFile`、`logLevel`
- 运行与配额：`output`、`maxConcurrentBuilds`、`refreshCooldown`、`autoRefreshInterval`、`enableWarmup`、`enableUrlParams`、`redactLevel`、`security`
- 网络/代理：`fetchProxyPort`、`fetchProxyStrategy`
- 本机控制面 / DNS 宿主面：`hosts`、`nameserverPolicy`、`trustedHostDomains`、`allowInternalHosts`、`allowedHosts`、`trustedProxies`、`authToken`、`dns*`（全部以 `dns` 开头的字段，7 项）
- 其余 92 个业务字段为 `scope: 'profile'`，包括 `subscriptions`、`routing`、`groups`、`customRuleProviders`、`customServices`、`pools`、`exemptGroups` 及清洗/命名/图标/裂变/进程名单/测速/内核覆写类字段。

> 登记表示例：`{ key: 'routing', ..., trust: 'local', scope: 'profile' }`；`{ key: 'include', ..., trust: 'local', scope: 'server' }`。  
> [CONFIGURATION.md](CONFIGURATION.md) 字段表已同步「归属」列；`test/security/profile-scope.test.js` 对 scope 派生结果与白名单断言。

---

## 3. 数据布局与账号登记

```
data/                                  # PROFILES_DIR（新配置项/环境变量；默认 ./data）
  registry.yaml                        # 账号登记表（只存 token 哈希，不含明文）
  profiles/
    <profileId>.yaml                   # 用户层配置（只允许 scope=profile 字段）
    <profileId>.history/<ts>.yaml      # 最近 N 版备份（默认保留 5 版）
  audit.jsonl                          # 审计日志（JSONL，敏感值脱敏）
```

`registry.yaml` 示意：

```yaml
profiles:
  - id: me
    name: 管理员
    role: admin            # admin | user
    tokenHash: "sha256:<hex>"
    config: ./profiles/me.yaml   # 或指向现有 config.yaml（见 §6 兼容）
    disabled: false
    limits:
      maxConcurrentBuilds: 8
      maxSubscriptions: 20
  - id: family
    name: 家人
    role: user
    tokenHash: "sha256:<hex>"
    config: ./profiles/family.yaml
    limits:
      maxConcurrentBuilds: 2
      maxSubscriptions: 5
```

约定：

- **Token 形态**：`mtk_` + 32 字节随机（base64url），只在创建/轮换时由 CLI 打印一次；落盘只存 `sha256(token)`；请求时算哈希查表，不在日志/错误里出现明文。
- **Profile 配置**：用户层是**完整文件**且只含 `scope: profile` 字段；未写字段回退内置默认值（不继承管理员的业务字段取值，避免管理员改动意外影响所有用户）。首次创建时由模板（`config.example.yaml` 的用户层字段）生成。
- **管理员账号**：`role: admin` 的 profile 额外允许 `?url=` / `?config=` / `?mode=` / `?refresh=1` / `?debug=1` 等参数化入口，可查看 `/healthz` 明细，并可管理其他 profile（CLI）。`role: user` 只能使用自己 profile 的产物与自助编辑接口。
- **管理命令**（扩展现有 CLI 子命令，如 `m-tk user add|list|rotate|revoke|disable|enable`）：改 registry 后热生效（重新构建 token→profile 哈希表）；不建议手改哈希，手改也允许。
- **CLI 生成的 token 只出现一次**；`registry.yaml` 建议 `chmod 600`。

---

## 4. 运行时模型（`src/targets/server.js` 改造）

当前 `ctx` 里 `configState` / `buildHealth` / `lastRefreshTimes` / `activeBuilds` 都是**单例**，多租户需要拆成「共享运行态 + 每 profile 运行态」：

```
ctx = {
  共享：
    port, host, boundLoopback, serverLogger,
    maxConcurrentBuilds,                  # 全局并发上限（沿用现值）
    profiles: Map<profileId, ProfileRuntime>,
    tokenIndex: Map<tokenHash, profileId>,
    sessions: Map<sessionId, Session>,
    runtime: { activeBuilds, requestSeq, isShuttingDown, isBackgroundRefreshingByProfile },
    overloadAuditGate, remoteConfigAuditGate, uaPatternAuditGate
  ProfileRuntime = {
    id, role, limits { maxConcurrentBuilds, maxSubscriptions },
    configPath, configState { localConfig, lastConfigMtime, reloadFlight },
    buildHealth,                           # 原全局快照，改为每 profile 一份
    lastRefreshTimes: Map,                 # 刷新冷却按 profile 隔离
    activeBuilds                           # 每 profile 并发计数（另加全局计数）
  }
}
```

要点：

- **请求解析**：`/sub` 鉴权处把 `authToken` 单值比较改为「求哈希查 `tokenIndex` → 取 `ProfileRuntime`」。未配置任何 profile 时退化为现有单 token 路径（兼容）。
- **参数收窄**：非 admin profile 请求携带 `url` / `config` / `refresh` / `force` / `debug` / `mode` 时返回 403（`os` 仍允许，用于 UA 变体）。参数化入口 `?url=` / `?config=` 的行为仅对 admin 开放。
- **缓存隔离**：`getCacheKey()`（`src/pipeline/engine.js`）把 `profileId` 纳入规范化输入并递增 `CACHE_KEY_VERSION`，防止跨租户命中同一缓存键、后台刷新串台或退避互相影响。缓存容量从全局 100 条改为「全局上限 + 每 profile 上限（建议 16 条）」，或独立 `ProfileCache` 实例；实施时二选一并写清淘汰公平性。
- **并发与配额**：每 profile 的 `maxConcurrentBuilds`（默认 2）+ 全局上限（沿用 `maxConcurrentBuilds`，默认 8）双闸门；单 profile 超限返回 429（带 `Retry-After`），全局超限维持 503。`maxSubscriptions` 从现有 `security.subscriptionUrls` 上限中取更小值。用户层无法调高自己的配额。
- **后台任务**：把 `scheduleBackgroundTasks` 改为单个调度器按 profile 扫描到期项（每 profile 单独防重叠标志、按 profile 串行），不为每个 profile 各起 timer。预热按 profile 懒加载/首启，且受并发上限约束。
- **`/healthz`**：无凭据仅返回全局聚合（status / uptime / 全局并发 / 版本），不暴露 profile 列表、订阅数量与失败标签；带 admin token 返回各 profile 健康快照；用户 token 只能通过管理接口看自己的。错误日志按 profile 打 tag，避免跨用户泄露；沿用日志脱敏规则。
- **热重载**：`getOrReloadConfig(ctx)` 改为接受 `ProfileRuntime` 读写其 `configState`，其余单飞/0 字节重试/降级逻辑原样保留（SSH 手改 profile 文件仍可热生效）。
- **trust 边界（半可信加载）**：用户层配置虽由本人填写，但仍不得获得本机资源能力：
  - 加载 profile 时**不展开** `include`、**不做** `absolutizeMountPaths` 挂载解析、`servicesConfigFile` 一律拒绝（`scope: server` 校验 + 加载期 fail-closed 双保险）；
  - `subscriptions` 只接受 `http(s)://` URL 或内联单节点 URI，拒绝本地路径 / `file://`；仍走现有 `isAllowedUrlAsync` SSRF 预检；
  - 其余字段走现有 `resolveConfig` → `validateConfigSchema` 流水线。
- **文件路径约束**：profile id 限定 `^[a-z0-9_-]{1,32}$`；配置文件路径只从 registry 的 `config` 推导且 `realpath` 必须落在 `PROFILES_DIR/profiles/` 内；写入用同目录临时文件 + fsync + 原子 rename，不跟随符号链接。

---

## 5. 自助编辑（管理界面与 API）

入口建议挂在同端口 `/manage`（静态页 + JSON API，无构建工具、零新增依赖）。

### 5.1 认证：会话 Cookie，token 不进 URL

1. `GET /manage` 返回登录页，输入 token → `POST /manage/api/login`（token 放请求体）。
2. 服务端按 §4 查 token → 为该 profile 建会话：随机 32 字节 sessionId → 内存 `sessions`；下发 `Set-Cookie: mtk_session=<id>; HttpOnly; SameSite=Strict; Path=/`（反代 HTTPS 时加 `Secure`，可启用 `__Host-` 前缀；是否 `Secure` 由显式配置/可信反代信息决定，不盲信客户端可伪造的头；本地 http 调试留开关）。
3. 会话空闲 30 分钟 / 绝对 12 小时过期；重登或轮换 token、禁用账号立即吊销；重启进程会话清空（需重新登录，可接受）。
4. 写接口要求：`POST`/`PUT` 方法 + 会话 + **CSRF token**（登录响应下发，写请求走 `X-CSRF-Token` 头校验）+ `Origin`/`Referer` 同源校验（以可信 Host 或显式配置的公开 Origin 为准）；响应统一 `Cache-Control: no-store`、`X-Content-Type-Options: nosniff`、严格 CSP（`default-src 'self'`、`frame-ancestors 'none'`、`base-uri 'none'`、`form-action 'self'`、`object-src 'none'`，禁止内联脚本与内联样式）。
5. 登录失败按 IP 限速（如 5 次/分钟）并写审计日志（token 只记哈希前缀/脱敏）。
6. `/manage` 管理接口**不接受 `?token=`**；现有 `/sub?token=` 仅为客户端兼容保留，继续建议反代屏蔽查询串日志。
7. `GET /manage/api/session` 对已有有效会话返回 CSRF token 与过期时间（页面刷新恢复用），不返回 token 明文；会话失效返回 401。

### 5.2 API 契约（草案）

| 方法与路径 | 作用 | 权限 |
| :--- | :--- | :--- |
| `POST /manage/api/login` | token 换会话 | 公开（限速） |
| `POST /manage/api/logout` | 销毁会话 | 会话 |
| `GET /manage/api/session` | 恢复当前会话 CSRF token 与过期时间（不返回 token 明文） | 会话（本人） |
| `GET /manage/api/profile` | 返回纳管字段元数据（来自 field-registry，必须 `scope: profile`）+ 当前用户层配置 + `routingHelp` 只读速查（可用预设/服务/目标/字段/示例）；订阅 URL 默认打码，显式 `reveal=1` 重新读取本人完整值（`no-store`） | 会话（本人） |
| `PUT /manage/api/profile` | 字段级 patch 保存；必须带 `If-Match`；校验失败 422 不落盘；成功后原子写 + 备份 + 审计 | 会话（本人） |
| `POST /manage/api/profile/preview` | 不落盘静态校验（同保存门禁，不触网）；可选非变更读取「已保存配置」最近缓存摘要（非草稿） | 会话（本人） |
| `GET /manage/api/profile/health` | 本人 profile 最近构建健康快照 | 会话（本人） |
| （Phase 3）`PUT /manage/api/profile/yaml` | 整份用户层 YAML 编辑（同一校验管线 + diff） | 会话（本人） |
| （可选）`GET /manage/api/profile/history` / `POST .../rollback` | 版本列表与回滚 | 会话（本人） |

错误契约：`{ ok: false, errors: [{ path: 'routing[2].to', code: 'unknown-target', message: '...' }] }`，`path` 与 CLI/配置校验消息口径一致，便于表单定位。

### 5.3 保存门禁（不依赖网络、确定性、fail-closed）

`PUT`/`preview` 执行同一条离线校验管线；**校验在归一化副本上运行，写回只更新原始文档中的纳管脏字段**：

1. 结构校验：只接受纳管字段清单且 `scope: 'profile'` 的字段（未知/未纳管字段 400、server 字段 403），值类型/枚举/数组上限；文件大小上限（如 512 KB）。
2. 归一化校验：在归一化副本上复用配置归一化（时长字段、groups/routing 声明校验、宏/池引用存在性、include 类字段拒绝），即 `validateConfigSchema` 及配置装载期校验；**不得把归一化补出的默认值写回文件**。
3. 配额检查：`subscriptions` 数量 ≤ 该 profile 的 `maxSubscriptions`；订阅 URL 通过 `isAllowedUrlAsync` 的**同步/字面量部分**预检（保存/预览不做 DNS 外网请求，真正拉取仍在 `/sub` 或预览构建时执行）。
4. 全部通过才写盘：读现有文件 → 白名单字段 patch 合并（YAML Document API 局部更新，保留未纳管字段语义与注释）→ 备份旧文件到隐藏历史目录 → 同目录临时文件 → fsync → 原子 rename → 备份轮转（保留 5 版）→ 追加 `audit.jsonl`（记录：时间、profileId、动作、变更字段名列表、结果、来源 IP；**不记录字段取值**；文件权限 600，设大小上限并轮转）。`etag` 比对、patch、校验、写盘与审计必须在同一 per-profile 串行临界区内完成。
5. 快照版本：读取时返回 `etag`（内容哈希）；`PUT` 必须携带 `If-Match`，缺失 428、不匹配 409，响应返回新 `ETag`，防止两个标签页互相覆盖。
6. **预览**（区别于保存门禁）：只做上述静态校验，不写盘、不触网、不触发回源、不触发构建；可选通过**非变更读取**（不累加命中/未命中计数、不刷新 LRU）查看「当前已保存配置」最近缓存条目的基础摘要，并明确标注不是草稿构建结果；无可用快照时提示保存后访问 `/sub`。草稿的真实产物/激活摘要（`--explain`）预览留到 Phase 3（现有缓存键包含整份配置与订阅，草稿改动后必然 miss；且 `explain` 摘要不进缓存）。

### 5.4 表单范围（Phase 2）

- 表单只渲染**显式纳管字段清单**中的 `scope: profile` 字段（元数据与字段声明解耦：`key → { kind, bound?, redact? }`，`doc/type/group/default` 取自 `field-registry`），不是自动铺开全部 92 个用户层字段；未纳管字段即使属于 `scope: profile` 也由 `PUT` 拒绝（400）并在 patch 中保持原样。
- 一期：订阅清单（`subscriptions`）；二期（P2-7）：常用清洗/重命名开关；三期：`routing` YAML 数组文本编辑器（`kind: 'routing-yaml'`）。
- `routing` **不提供开关式预设控件**：分流规则只认 DSL「表里出现即生效、没写就没有」，布尔开关无法无损表达 `service` / `rule` / `direction` / `to` 等条目（默认表就通过 `service: ad-block` / `service: telegram` 部分启用），强加开关只会重新制造「界面显示关闭但规则仍生效」之类的心智错位。
- `routing` 编辑器只写数组本身（不含顶层 `routing:`），后端用 YAML Document 解析片段并复用保存校验管线（未知字段/坏 YAML/非数组/未知预设或服务/目标不存在等按 `routing[i]` / `routing[i].field` 定位），写回时局部替换该节点并保留条目内注释和其他字段/注释/顺序；提交 `null`（页面清空文本时会自动提交 `null`）删除 `routing` 键回退默认分流表。`/manage/api/profile` 同时下发来自服务目录/预设表/当前 profile 的 `routingHelp`（预设、分类服务含 `customServices`、内置/目录/节点池目标、字段速查与可点击追加的示例，不显示 `providerOnly` 内部条目）；`routingPresets` 合成字段仍按未知字段 400 拒绝。
- `groups`、`customRuleProviders`、`pools`/`exemptGroups`、进程名单的图形化编辑器留到后续 Phase 3（`pools`/`exemptGroups` 当前可继续直接编辑文件热重载）。
- 复杂字段（如 `subscriptions`，后续批次同模式）用专用重复项编辑器或字段级 JSON 文本域承载，后端同一套校验。
- 订阅 URL 默认打码；编辑数组时须经显式「显示完整链接」开关重新取得本人完整值，前端只提交 dirty 字段且不得包含打码占位符（后端发现即 400）。
- 用户侧不提供 raw 整文件 YAML 编辑（留到 Phase 3）；管理员全局 `config.yaml` 仍走文件/SSH。

---

## 6. 兼容与迁移

- **未配置 registry 时零变化**：现有 `CONFIG_PATH` + `authToken` / `AUTH_TOKEN` 路径与输出完全不变；现有 931 用例与 golden 基线作为回归门槛。
- **旧 token 升级**：现有 `config.yaml` 的 `authToken` 自动映射为隐藏 admin profile（配置即 `config.yaml`）；`AUTH_TOKEN` 环境变量维持最高优先级。两边同时存在时都可登录（旧 token = admin，registry 内 token 各自角色），禁用/移除 registry 不影响旧 token。
- **开启多租户的最小步骤**：
  1. 设置 `PROFILES_DIR`（如挂载 `/app/data`）；
  2. `m-tk user add --role admin --name me` / `m-tk user add --role user --name family`（可 `--from-config` 基于现有 config.yaml 生成用户层字段）；
  3. 反代增加 `/manage` 的 HTTPS 访问与访问日志脱敏；轮换旧 token（若曾以查询串落日志）。
- **手工编辑兼容**：直接 SSH 改 `profiles/<id>.yaml` 仍按 mtime 热重载；坏配置保留上一份有效配置并报错（与现状一致）。
- **回滚**：备份文件即回滚素材；最坏情况管理员把 `.history/<ts>.yaml` 拷回或改 registry 指向即可。

---

## 7. 安全清单（实施必查）

- [x] token 只存哈希；全链路日志/错误/审计不落明文；CLI 管理不接受 query token（Phase 1 建立、Phase 2 `/manage` 复核；登录失败审计只记哈希前缀）。
- [x] 会话 Cookie `HttpOnly` + `SameSite=Strict`（HTTPS 下 `Secure`，不盲信客户端头）；写操作 CSRF + Origin 校验；登录限速。（Phase 2）
- [x] 严格 CSP（含 `default-src 'self'`、`frame-ancestors 'none'`、`base-uri 'none'`、`form-action 'self'`、`object-src 'none'`、无 `unsafe-inline`）、输出转义、JSON API 不反射未转义输入；响应 `no-store` / `nosniff`；打码 URL 不可回写，显式 reveal 仅限本人会话且 `no-store`。（Phase 2）
- [x] 字段写入白名单（`scope` 派生，默认拒绝）；`include` / `servicesConfigFile` / 挂载 / 本地订阅路径在用户层加载器内硬拒绝。
- [x] profile id 与路径正则约束 + `realpath` 目录逃逸校验；写入原子 rename、不跟随符号链接。
- [x] 写入并发保护：`etag` 比对、patch、校验、写盘、备份与审计在同一 per-profile 串行临界区；审计/备份写串行化。（Phase 2）
- [x] 每 profile 并发生成配额 + 全局上限；写操作限流（Phase 2 `/manage` 写限流已接入）。
- [x] 跨租户不可见：缓存键带 profileId、`buildHealth`/刷新冷却按 profile 隔离、`/healthz` 无无凭据明细（日志带 profile 标识）。
- [x] 订阅 URL 仍走 SSRF 预检；错误回显不泄露上游细节与本地路径（profile 失效统一 503 通用文案）。
- [x] 审计覆盖 save/login 失败/reveal/token 轮换与吊销；审计文件权限 600 并设大小上限/轮转。（Phase 2：`/manage` 与 `user` CLI 均追加 `PROFILES_DIR/audit.jsonl`）

---

## 8. 实施阶段与验收

### Phase 1：多租户底座（服务端）

范围：field-registry 加 `scope`；registry + token 哈希索引 + CLI user 子命令；`ProfileRuntime` 拆分；profile 加载器（禁 include/挂载/本地路径）；缓存键命名空间；每 profile 配额与健康快照；`/healthz` 分级；文档与单测。

验收：

- 两个不同 profile token 请求 `/sub` 分别得到各自配置产物，互不串缓存/健康/冷却/退避；
- 未配置 registry 时现有行为与 golden 基线零差异；
- 用户层含 `include`/`servicesConfigFile`/`authToken` 等 server 字段时加载/请求 fail-closed 拒绝；
- admin 与 user 参数化入口权限差异（user 带 `?url=`/`?config=` 返回 403）；
- 单 profile 并发上限触发 429，不影响其他 profile。

### Phase 2：自助编辑（核心价值）

> **状态**：已实施（2026-12-27，P2-1 → P2-7 全部完成；记录见 [history/multi-tenant-phase2.md](history/multi-tenant-phase2.md)）。

#### 2.0 先定稿的关键决策

1. **保存是 patch，不是整文件替换**：请求体只承载纳管字段，字段三态——未出现＝保持原值、出现＝覆盖、`null` / 空数组＝显式清除/删除（空数组清空列表；标量 `null` 仅对声明为可空/可重置的字段表示删键回退默认，其余类型 400/422）。保存链路固定为「读原始文件 → 白名单 patch 合并 → 对归一化副本做校验 → 写回 patch 后的原始文档（YAML Document API 局部更新，保留未纳管字段语义与注释）」，保证未提交的 `groups` / `routing` / `pools` 等字段不改动，也不会把归一化默认值灌进文件。
2. **打码值不回写 + 显式 reveal**：`GET` 默认把订阅 URL 打码；需要编辑时经显式「显示完整链接」开关（本人会话、`no-store`）重新取得完整值，前端只提交 dirty 字段；后端若发现提交值含打码占位符直接 400 拒绝。这样既避免把 `https://***` 写进配置，也避免数组整组提交时把未改动条目的打码值误当真实值。
3. **预览降级（修订）**：Phase 2 预览只做静态校验（同一保存校验管线，不触网、不落盘、不触发回源）；可选展示「当前已保存配置」的最近缓存摘要，但必须走不改变命中计数与 LRU 的非变更读取，并明确标注不是草稿构建。草稿的真实产物/激活摘要预览需要离线快照重放，留到 Phase 3——现有缓存键包含整份配置与订阅，草稿改动后必然 miss；`explain` 摘要也不进缓存。
4. **表单分期**：一期「订阅清单」（P2-5）；二期「常用清洗/重命名开关」（P2-7）；三期在 `/manage` 以 YAML 文本编辑器承载 `routing`（附速查与示例，同一套校验入口），不提供与 DSL 语义冲突的开关式预设；`groups` / `pools` / 进程名单的图形化编辑器留到后续 Phase 3。
5. **静态资源外链**：`/manage` 返回 `index.html` + `/manage/static/app.js` / `app.css`，严格 CSP（`default-src 'self'`、`frame-ancestors 'none'`、`base-uri 'none'`、`form-action 'self'`、`object-src 'none'`，无内联脚本/样式）、零构建工具、零新增依赖。

#### P2-1 契约与字段元数据

- [x] 表单元数据与字段声明解耦：新增「表单字段清单」映射（`key → { kind, bound?, redact? }`），显式冻结各期纳管字段，不改动 `field-registry` 既有声明结构。
- [x] 定义错误契约 `{ ok: false, errors: [{ path, code, message }] }`，`path` 与配置校验消息口径一致，便于表单定位。
- [x] 新增 `applyProfilePatch(current, patch)` 纯函数：实现 §2.0 的三态合并（含标量 `null` 规则与数组清空），只处理纳管字段，未纳管字段（即使 `scope: profile`）拒绝写入，不修改入参；写回采用 YAML Document 局部更新，保留注释。
- [x] 新增 `validateProfileDraft(draft)`：对归一化副本复用 `assertProfileConfigSafe` + `resolveConfig({ profileMode: true })` + `validateConfigSchema`（不触网、不做 DNS），同时校验订阅配额与 URL 字面量；不得把归一化结果作为写回内容。
- [x] 预览/保存/未来 YAML 编辑共用这一套「解析 → 校验 → 写入」入口。

验收：单测覆盖三态语义（含 `null`/空数组）、未知/未纳管字段、server 字段、坏 YAML、超配额、URL 字面量；patch 后未纳管字段 YAML 语义不变且既有注释保留。

#### P2-2 `/manage` 外壳与会话鉴权（`src/targets/manage/`，入口 `index.js`）

- [x] 仅在 `registry` 存在时挂载；未配置时该路径 404，与现状完全一致。
- [x] `POST /manage/api/login`：token 换会话，下发 HttpOnly + SameSite=Strict Cookie 与 CSRF token；`Secure`（及 `__Host-` 前缀）由显式配置或可信反代信息决定，不盲信客户端可伪造的 `X-Forwarded-Proto`；本地 http 调试留开关。
- [x] `GET /manage/api/session`：已有有效会话时恢复 CSRF token 与过期时间（页面刷新不丢），不返回 token 明文。
- [x] 写接口强制校验 CSRF 头 + `Origin` / `Referer` 同源（以可信 Host/显式配置的公开 Origin 为准，确认反代透传 Host）；`/manage` 全程不接受 `?token=`。
- [x] 会话与 token 生命周期绑定：每个请求校验 ProfileRuntime 仍存在且 `tokenHash` 未变；轮换 / 吊销 / 停用后旧会话立即失效。
- [x] 登录失败按来源 IP 限速并写审计（token 只记哈希前缀）；写接口（`PUT` / `preview`）同样限速。
- [x] `POST /manage/api/logout` 销毁会话；会话空闲 30 分钟 / 绝对 12 小时过期。
- [x] 响应统一 `no-store` + `nosniff` + 严格 CSP（含 `frame-ancestors 'none'` / `base-uri 'none'` / `form-action 'self'`）。

验收：无 Cookie / 伪造 CSRF / 跨源 Origin / 过期会话 / 已停用账号全部拒绝；未启用 registry 时访问 `/manage` 得 404；刷新页面后已有会话仍可继续保存。

#### P2-3 Profile 读取与保存 API

- [x] `GET /manage/api/profile`：返回纳管字段元数据（`doc` / 类型 / 默认值）+ 当前用户层配置；订阅 URL 默认打码，支持显式 `reveal=1` 重新读取本人完整值（`no-store`，不写日志/审计取值）。
- [x] `PUT /manage/api/profile`：只接受纳管字段且必须 `scope: profile`；执行订阅配额与 URL 字面量预检（不触网、不做 DNS）；校验失败 422 且不落盘。
- [x] 并发保护：`GET` 返回 `etag`（内容哈希），`PUT` 必须携带 `If-Match`（缺失 428、不匹配 409，响应返回新 `ETag`）；**etag 比对、patch、校验、写盘与审计必须在同一个 per-profile 串行临界区内完成**，防止并发双写同时通过检查。
- [x] 写盘顺序：读现有文件 → 白名单 patch 合并（YAML Document API 局部更新）→ 归一化副本校验 → 备份旧文件到隐藏历史目录 → 同目录临时文件 → fsync → 原子 rename → 备份轮转（保留 5 版）→ 追加 `audit.jsonl`（只记字段名与结果，不记取值，权限 600，设大小上限/轮转）。
- [x] `audit.jsonl` 与备份轮转串行化（随同一 per-profile 临界区），避免并发交错写坏行。
- [x] 变更检测从 `mtimeMs` 升级为 `mtimeMs + size + ino`（原子 rename 会换 inode；如需更强可用内容哈希），避免同一毫秒连续保存且长度相同漏热重载。

验收：保存成功后 `/sub` 立即可见新配置；非法配置 422 且原文件与生效产物零变化；并发双写只有一个成功（另一个 409）；保存后未纳管字段语义与注释保留，归一化默认值未灌入文件。

#### P2-4 预览与健康接口

- [x] `POST /manage/api/profile/preview`：不落盘、不触网、不触发回源；执行与保存同一套静态校验并返回错误/警告（`path` 定位）及归一化后的摘要信息。
- [x] 可选缓存摘要：通过非变更读取（不累加 hit/miss 计数、不刷新 LRU）查看「当前已保存配置」的最近缓存条目基础信息（时间、降级标记、可用订阅数、产物规模等），明确标注「已保存配置，非草稿」；无快照时提示保存后访问 `/sub`。
- [x] 预览不计入构建并发配额（Phase 2 无构建），但受写接口限速约束；确实不改变构建健康快照、订阅退避状态与 `/healthz` 口径。未来若引入真实预览构建，再按每 profile 并发配额计入。
- [x] `GET /manage/api/profile/health`：返回本人 profile 的最近构建健康快照（不含其他租户信息）。

验收：预览不写盘、不触发回源、不改变 `/healthz`、缓存统计与 LRU 顺序；无已保存快照时提示明确；预览错误与 `PUT` 校验结果一致。

#### P2-5 静态前端（一期）

- [x] `index.html` + `app.js` + `app.css`：登录页 → 基础设置（订阅清单 + 分流 DSL 说明，不提供开关）/ 高级清洗 / 运行状态；字段说明直接取元数据里的 `doc`。
- [x] 订阅清单支持增删改与启停；默认显示打码 URL，「显示完整链接」显式开关重新取得本人完整值后才允许编辑/提交数组；仅提交 dirty 字段，禁止提交含打码占位符的值。
- [x] 保存前可静态预览，错误按 `path` 定位到具体行；所有请求带 CSRF 头，`PUT` 带 `If-Match`。
- [x] 无内联脚本与内联样式；CSP 无 `unsafe-inline`；纯键盘可完成核心操作。

验收：纯键盘可完成「新增一条订阅并保存」；前端不出现内联脚本与内联样式；CSP 无 `unsafe-inline`；打码 URL 场景下编辑数组不会触发 400 打码回写。

#### P2-6 整合、文档与上线（一期）

- [x] 测试：会话 / CSRF / Origin / 越权 / 坏配置 422 / 并发写 409 / 审计落盘与轮转 / 保存后热生效 / 打码不回写 / reveal 仅本人 / 未纳管字段与注释保留。
- [x] 文档：`service.md` 补 `/manage` 接口、`cli.md` 说明与 CLI 的等价关系、`ARCHITECTURE.md` 文件树与 README 计数同步（新增 `src/targets/manage/` 等）；`security.md` 补 reveal 与会话策略。
- [x] 门禁：`verify:docs` / `verify:arch` / 全量测试串行通过。
- [x] 上线：`docker-compose.yml` 补 `/app/data` 持久化卷并说明 `PROFILES_DIR`；未配置 registry 的部署行为不变。

验收：`/manage` 一期全流程可用；未启用多租户的部署升级后输出与升级前逐字节一致。

#### P2-7 二批表单：常用清洗/重命名开关

- [x] 在 P2-1 元数据清单中追加常用清洗/重命名开关（如 `enableDedupe`、`enableNodeRename`、`renameTemplate`、`removeInfoNodes` 等，具体清单在 P2-1 冻结，全部限 `scope: profile`）。
- [x] 新增对应表单分区并复用同一套 patch / 静态校验 / 保存 / 审计入口；不改变 P2-3 接口契约。
- [x] 补测试（开关保存后 `/sub` 热生效、非法枚举/类型 422、未纳管字段不变）并更新文档；完成本步后将本文档状态标记为 Phase 2 已完成。

验收：常用清洗/重命名开关可在 `/manage` 编辑保存并立即生效；未纳管字段（`groups`/`routing` 等）仍零改动。

### Phase 3（部分实施，其余可选按需）

- [x] `routing` YAML 文本编辑器 + `/manage` 速查面板（预设/服务/字段/目标/示例、默认分流表、重置回退默认；局部写回保留注释与未纳管字段）；
- 整份用户层 YAML 编辑 + diff 视图（复用 Phase 2 的校验/写入入口）；
- 草稿产物预览 / 激活摘要（ingestion 离线快照重放，不强制回源）；
- `groups` / `pools` / `exemptGroups` / 进程名单的图形化编辑器；
- 版本历史 / 一键回滚 UI；
- 运维告警/指标按 profile 维度扩展（衔接 ROADMAP 其它候选）。

---

## 9. 已确认决策（实施依据）

1. `PROFILES_DIR` 默认 `./data`；registry 与 profile 配置均允许直接手改并热重载（按文件变化重新加载）。
2. 表单分批交付：一期「订阅清单」（P2-5），二期「常用清洗/重命名开关」（P2-7），三期「`routing` YAML 数组文本 + 速查提示」；表单只渲染显式纳管字段清单，未纳管字段即使 `scope: profile` 也不接受写入；`routing` 不提供开关式预设，`groups` / `pools` / 进程名单的图形化编辑留到后续 Phase 3。
3. 每 profile 并发默认 `2`、缓存上限 `16` 条；Phase 2 预览仅静态校验、不构建（不计并发配额），未来若引入真实预览构建再按并发配额计入。
4. 用户层允许编辑 `pools` / `exemptGroups`（Phase 2 表单暂不纳管，可继续经文件热重载编辑）。
5. `/manage` 仅在 registry 存在时挂载（等价于默认关闭）；不提供管理员 Web 后台，全局配置由管理员 CLI / 文件维护。
6. 不提供管理员 HTTP profile 列表 API，账号管理只走 `user` CLI。
7. 保存语义为字段级 patch（三态合并，空数组清空、标量 `null` 仅对可空/可重置字段有效）；在归一化副本上校验，写回原始文档的纳管脏字段（YAML Document 保留未纳管字段语义与注释），不是整文件替换或归一化回写。
8. 打码的订阅 URL 默认不返回完整值；编辑数组时经本人会话显式 reveal 重新取得完整值，仅提交 dirty 字段，后端拒绝含打码占位符的值且不回写。
9. Phase 2 预览为「静态校验 + 可选非变更读取已保存配置的最近缓存摘要（非草稿，不改命中统计/LRU）」；草稿产物与激活摘要预览、无网络构建留到 Phase 3。
10. `If-Match` 比对与 patch/校验/写盘/备份/审计在同一 per-profile 串行临界区内完成；profile 变更检测使用 `mtimeMs + size + ino`（或内容哈希）。

---

## 10. 落地提示（仓库门禁）

- 新增源文件（例如 `src/targets/manage/` 下的子模块 / `src/targets/user.js`）必须同步更新 [ARCHITECTURE.md](ARCHITECTURE.md) 文件树与 README 源文件数量，否则 `verify:docs` 失败；新增跨层依赖需过 `verify:arch` 分层方向检查。
- 控制面/安全相关改动必须有对应安全测试（参考 `test/security/`、`test/server/`、`test/targets/`）。
- 契约变更同步 [service.md](service.md)、[security.md](security.md)、[CONFIGURATION.md](CONFIGURATION.md)；变更记录写入 CHANGELOG。
