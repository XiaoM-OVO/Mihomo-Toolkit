# 多租户与自助配置（设计文档）

> **状态**：**Phase 1 已实施**（记录见 [history/multi-tenant-phase1.md](history/multi-tenant-phase1.md)）；**Phase 2 待开发**（`/manage` 管理面当前未挂载）；Phase 3 可选。  
> 本文定义目标、边界与接口契约；实施记录移入 `docs/history/`。  
> 相关契约：[service.md](service.md)、[security.md](security.md)、[CONFIGURATION.md](CONFIGURATION.md)、[ARCHITECTURE.md](ARCHITECTURE.md)。

---

## 1. 背景与目标

当前常驻服务是**单 token 单配置**：`config.yaml` 通过 `CONFIG_PATH` 指定，`authToken`（或 `AUTH_TOKEN`）只有一个，配置只能由管理员改文件。多人共用一台 VPS 时，其他用户增删订阅、开关分流都得提需求让管理员改。

目标：

1. **多 token → 多 profile**：每个用户一条独立凭据，对应一份独立配置；请求之间配置、缓存、健康状态、并发配额互不串扰。
2. **用户自助改自己的配置**：无需管理员审批，管理员只负责开/停账号、发/吊销 token、配额与全局默认。
3. **保留只读预览**：保存前先预览校验结果 / 激活摘要，保存后立即可用。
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

- `routing` / `groups` / `customRuleProviders` 的 `trust: 'local'`（远程配置必须剥离），但**允许 profile 所有者经管理接口编辑**（`scope: 'profile'`）；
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
2. 服务端按 §4 查 token → 为该 profile 建会话：随机 32 字节 sessionId → 内存 `sessions`；下发 `Set-Cookie: mtk_session=<id>; HttpOnly; SameSite=Strict; Path=/`（反代 HTTPS 时加 `Secure`；可用 `__Host-` 前缀）。
3. 会话空闲 30 分钟 / 绝对 12 小时过期；重登或轮换 token、禁用账号立即吊销；重启进程会话清空（需重新登录，可接受）。
4. 写接口要求：`POST`/`PUT` 方法 + 会话 + **CSRF token**（登录响应下发，写请求走 `X-CSRF-Token` 头校验）+ `Origin`/`Referer` 同源校验；响应统一 `Cache-Control: no-store`、`X-Content-Type-Options: nosniff`、严格 CSP（`default-src 'self'`、禁止内联脚本）。
5. 登录失败按 IP 限速（如 5 次/分钟）并写审计日志（token 只记哈希前缀/脱敏）。
6. `/manage` 管理接口**不接受 `?token=`**；现有 `/sub?token=` 仅为客户端兼容保留，继续建议反代屏蔽查询串日志。

### 5.2 API 契约（草案）

| 方法与路径 | 作用 | 权限 |
| :--- | :--- | :--- |
| `POST /manage/api/login` | token 换会话 | 公开（限速） |
| `POST /manage/api/logout` | 销毁会话 | 会话 |
| `GET /manage/api/profile` | 返回可编辑字段元数据（来自 field-registry，仅 `scope: profile`）+ 当前用户层配置；订阅 URL 默认打码，提供「显示完整链接」显式开关 | 会话（本人） |
| `PUT /manage/api/profile` | 保存结构化字段；校验失败 422 不落盘；成功后原子写 + 备份 + 审计 | 会话（本人） |
| `POST /manage/api/profile/preview` | 不落盘预检：静态校验 + 激活摘要（复用 `--explain` 记录：active / skipped / pruned / empty） | 会话（本人） |
| `GET /manage/api/profile/health` | 本人 profile 最近构建健康快照 | 会话（本人） |
| （Phase 3）`PUT /manage/api/profile/yaml` | 整份用户层 YAML 编辑（同一校验管线 + diff） | 会话（本人） |
| （可选）`GET /manage/api/profile/history` / `POST .../rollback` | 版本列表与回滚 | 会话（本人） |

错误契约：`{ ok: false, errors: [{ path: 'routing[2].to', code: 'unknown-target', message: '...' }] }`，`path` 与 CLI/配置校验消息口径一致，便于表单定位。

### 5.3 保存门禁（不依赖网络、确定性、fail-closed）

`PUT`/`preview` 执行同一条离线校验管线：

1. 结构校验：只接受 `scope: 'profile'` 字段（未知字段 400、server 字段 403），值类型/枚举/数组上限；文件大小上限（如 512 KB）。
2. 归一化：复用配置归一化（时长字段、groups/routing 声明校验、宏/池引用存在性、include 类字段拒绝），即 `validateConfigSchema` 及配置装载期校验。
3. 配额检查：`subscriptions` 数量 ≤ 该 profile 的 `maxSubscriptions`；订阅 URL 通过 `isAllowedUrlAsync` 的**同步/字面量部分**预检（保存不做 DNS 外网请求，真正拉取仍在 `/sub` 或预览构建时执行）。
4. 全部通过才写盘：临时文件 → fsync → rename → 备份轮转（保留 5 版）→ 追加 `audit.jsonl`（记录：时间、profileId、动作、变更字段名列表、结果、来源 IP；**不记录字段取值**）。
5. 快照版本：读取时返回 `etag`（配置文件 mtime+size 或内容哈希）；`PUT` 携带 `If-Match`，不匹配返回 409，防止两个标签页互相覆盖。
6. **预览构建**（区别于保存门禁）：可选用当前已有 SWR 快照无网络构建并返回 `--explain` 摘要与产物规模；若无可用快照则只给静态校验结果并提示。预览受预览限流约束，不触发强制回源。

### 5.4 表单范围（Phase 2）

- 由 `field-registry` 的 `group / key / type / doc` 自动生成分区表单；仅渲染 `scope: profile` 字段。
- 复杂字段（`subscriptions`、`groups`、`routing`、`customServices`、`customRuleProviders`、进程名单、`specialNodeRules`）用专用重复项编辑器或以字段级 JSON 文本域承载，后端同一套校验。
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

- [x] token 只存哈希；全链路日志/错误/审计不落明文；CLI 管理不接受 query token（registry/CLI 已在 Phase 1 落地；HTTP 管理面在 Phase 2 复核）。
- [ ] 会话 Cookie `HttpOnly` + `SameSite=Strict`（HTTPS 下 `Secure`）；写操作 CSRF + Origin 校验；登录限速。（Phase 2）
- [ ] 严格 CSP、输出转义、JSON API 不反射未转义输入；响应 `no-store` / `nosniff`。（Phase 2）
- [x] 字段写入白名单（`scope` 派生，默认拒绝）；`include` / `servicesConfigFile` / 挂载 / 本地订阅路径在用户层加载器内硬拒绝。
- [x] profile id 与路径正则约束 + `realpath` 目录逃逸校验；写入原子 rename、不跟随符号链接。
- [x] 每 profile 并发生成配额 + 全局上限；写操作限流（Phase 2 补齐 `/manage` 写限流）。
- [x] 跨租户不可见：缓存键带 profileId、`buildHealth`/刷新冷却按 profile 隔离、`/healthz` 无无凭据明细（日志 profile 标签在 Phase 2 复核细化）。
- [x] 订阅 URL 仍走 SSRF 预检；错误回显不泄露上游细节与本地路径（profile 失效统一 503 通用文案）。
- [ ] 审计覆盖 save/preview?/login 失败/token 轮换与吊销；审计文件权限 600。（Phase 2；Phase 1 的 token 生命周期由 CLI 维护，尚不写 `audit.jsonl`）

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

范围：`/manage` 会话与 CSRF、`GET/PUT /manage/api/profile`、预览接口、保存校验管线、原子写 + 备份 + 审计 + etag 并发保护、结构化表单（自动从 field-registry 生成）。

验收：

- 普通用户登录后能自助增删订阅、改分流开关、改组/命名模板并立即在 `/sub` 生效，全程无需管理员；
- 保存非法配置返回 422 且原文件与生效配置零变化（含未知字段、server 字段、坏宏/池、超配额）；
- 保存期间并发请求不会读到半截文件（原子替换 + 0 字节防护）；
- 跨租户越权（改别人 profile、伪造 CSRF、用 `?token=` 访问管理接口）全部拒绝并留痕；
- 预览不写盘不强制回源，返回激活摘要（`--explain` 同源记录）。

### Phase 3（可选，按需）

- 整份用户层 YAML 编辑 + diff 视图（复用同一校验管线）；
- 版本历史 / 一键回滚 UI；
- 运维告警/指标按 profile 维度扩展（衔接 ROADMAP 其它候选）。

---

## 9. 已确认决策（实施依据）

1. `PROFILES_DIR` 默认 `./data`；registry 与 profile 配置均允许直接手改并热重载（按文件变化重新加载）。
2. Phase 2 表单覆盖范围：订阅清单 + 分流预设开关 + 常用清洗/重命名开关；`groups` 与完整 `routing` 表编辑留到 Phase 3。
3. 每 profile 并发默认 `2`、缓存上限 `16` 条；预览构建计入并发配额。
4. 用户层允许编辑 `pools` / `exemptGroups`。
5. `/manage` 仅在 registry 存在时挂载（等价于默认关闭）；不提供管理员 Web 后台，全局配置由管理员 CLI / 文件维护。
6. 不提供管理员 HTTP profile 列表 API，账号管理只走 `user` CLI。

---

## 10. 落地提示（仓库门禁）

- 新增源文件（例如 `src/targets/manage.js` / `src/targets/user.js`）必须同步更新 [ARCHITECTURE.md](ARCHITECTURE.md) 文件树与 README 源文件数量，否则 `verify:docs` 失败；新增跨层依赖需过 `verify:arch` 分层方向检查。
- 控制面/安全相关改动必须有对应安全测试（参考 `test/security/`、`test/server/`、`test/targets/`）。
- 契约变更同步 [service.md](service.md)、[security.md](security.md)、[CONFIGURATION.md](CONFIGURATION.md)；变更记录写入 CHANGELOG。
