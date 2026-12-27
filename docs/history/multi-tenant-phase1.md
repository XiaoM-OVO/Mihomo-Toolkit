# 多租户 Phase 1 实施记录（服务端底座）

> 对应设计：[MULTI_TENANT.md](../MULTI_TENANT.md)。本记录只覆盖 Phase 1（服务端隔离底座 + CLI 账号管理）；Phase 2 `/manage` 自助编辑接口与页面已在后续实施（见 [multi-tenant-phase2.md](multi-tenant-phase2.md)）。

## 范围与结论

Phase 1 交付了「多 token → 多 profile」的服务端基础能力，同时保证**未配置 registry 时保持原有单 token 行为与 golden 基线不变**：

- 字段注册表新增独立于 `trust` 的 `scope` 维度：`scope: 'server'` 27 项 / `scope: 'profile'` 92 项（合计 119 字段），未知字段默认拒绝。
- `PROFILES_DIR`（默认 `./data`）下新增 `registry.yaml` 账号登记表与 `profiles/<id>.yaml` 用户层配置；token 只保存 `sha256:<hex>`。
- 新增 CLI `user` 子命令维护账号与一次性 token；常驻服务按 registry 热加载，profile 配置热重载。
- 每个 profile 独立缓存（上限 16 条）、刷新冷却/退避/单飞状态、构建健康快照、并发与订阅配额；缓存键纳入 profile 命名空间。
- `/healthz` 按凭据分级；普通用户被禁止使用管理员参数化入口；profile 配置非法/超配额 fail-closed 返回 503。

## 关键实现

### 字段归属与 profile 加载（fail-closed）

- `src/data/field-registry.js`：派生 `SERVER_SCOPE_FIELDS` / `PROFILE_SCOPE_FIELDS`，`scope` 与 `trust` 相互独立（如 `routing` / `groups` 为 `trust: 'local'` 且 `scope: 'profile'`；`include` 为 `trust: 'local'` 且 `scope: 'server'`）。
- `scope: 'server'` 27 项：`logLevel`、`include`、`servicesConfigFile`、`output`、`redactLevel`、`security`、`authToken`、`maxConcurrentBuilds`、`refreshCooldown`、`autoRefreshInterval`、`enableWarmup`、`enableUrlParams`、`fetchProxyPort`、`fetchProxyStrategy`、`hosts`、`nameserverPolicy`、`trustedHostDomains`、`allowInternalHosts`、`allowedHosts`、`trustedProxies` 以及全部 7 个 `dns*` 字段（`dnsListen`、`dnsAllowNonLoopback`、`dnsDefault`、`dnsDirect`、`dnsProxy`、`dnsServer`、`dnsNodePolicyFold`）。
- `src/config/profiles.js`：`assertProfileConfigSafe` 拒绝未知字段、任意 `scope: 'server'` 字段与超配额；`subscriptions` 仅接受 `http(s)://` URL 或白名单内联节点 URI（`INLINE_URI_SCHEMES` 单一来源在 `src/data/security-baselines.js`），拒绝 `file://`、本地路径与 `..` 路径；空 profile 配置解析为空对象。
- `src/pipeline/engine.js` / `src/config/index.js`：`profileMode` 加载分支执行 `assertProfileConfigSafe` 并跳过 `absolutizeMountPaths` 与 `expandIncludes`，不展开 `include` / 挂载 / `servicesConfigFile`。
- `src/config/profiles.js` 路径约束：profile id `^[a-z0-9_-]{1,32}$`；配置只能指向 `PROFILES_DIR/profiles/<id>.yaml`；`realpath` 校验拒绝目录逃逸与符号链接逃逸；写入使用同目录临时文件 + 原子 rename。

### 账号登记表与 CLI

- `registry.yaml` 只保存 `id / name / role(admin|user) / tokenHash / config / disabled / limits{maxConcurrentBuilds, maxSubscriptions}`；不保存 token 明文或绝对路径。解析时校验重复 id / 重复哈希、哈希格式、未知字段、正整数配额，损坏时 fail-closed。
- token 形态：`mtk_` + 32 字节随机（base64url，43 字符）；`hashToken` 生成 `sha256:<64 hex>`；明文只在 `add` / `rotate` 输出一次。
- `src/targets/user.js` + `src/targets/cli.js`：`user list|add|rotate|revoke|disable|enable`；参数 `--role`、`--name`、`--from-config`、`--max-concurrent`、`--max-subscriptions`、`--profiles-dir`，`list --json` 不输出明文与完整哈希；`--from-config` 展开本地可信配置后仅抽取 `scope: 'profile'` 字段。
- 默认模板由 `createProfileTemplate()` 生成，剔除 `example.com` 占位订阅，仅包含 profile 字段。

### 运行时隔离与鉴权

- `resolvePipelineRuntime` / `createIsolatedPipelineRuntime({ profileId, maxEntries: 16 })`：每个 profile 独立 `ProfileCache`、单飞表、重试退避与刷新冷却；未配置 registry 时沿用全局单例 `LEGACY_PIPELINE_RUNTIME`，隐藏 legacy admin 复用该路径。
- 缓存键升级为 v3 并包含 profile 段：registry 模式 `profile:v3:p:<profileId>:<hash>`；legacy / 无 registry `profile:v3:legacy:<hash>`。现有 `test/server/cache-key.test.js` 已同步断言。
- 鉴权顺序（registry 模式）：重载 registry 与根配置 → token 哈希查表命中未停用 profile → 否则常量时间比较 `AUTH_TOKEN || 根 authToken` 命中的隐藏 legacy admin → 其余 401（含已停用、已吊销、未知 token）。
- 参数收窄：registry 模式非 admin profile 请求携带 `url` / `config` / `refresh` / `force` / `debug` / `mode` 时返回 403；`os` 仍允许；registry admin 与隐藏 legacy admin 放行。
- 热重载：registry 增删改与 profile 配置变更无需重启即可生效；轮换/吊销/停用后旧 token 立即 401。
- 并发与配额：单 profile 并发上限 `limits.maxConcurrentBuilds`（默认 2）超限返回 429 + `Retry-After: 5`；全局 `maxConcurrentBuilds`（默认 8）超限维持 503 + `Retry-After: 5`；有效订阅上限取 `min(profile.limits.maxSubscriptions, 根 security.maxSubscriptionUrls)`，在 profile 配置加载/热重载、远程配置与参数 URL 处统一执行。
- profile 加载失败（坏 YAML、缺失文件、服务端字段、未知字段、超配额）时 `/sub` 返回 503 通用文案 + `Retry-After: 5`，不泄露本地路径，不影响其他 profile；修复文件后热重载恢复。启动即非法的状态记录在 `configState.loadError`；运行期合法配置热更新到非法时保留上一份有效配置（与既有热重载语义一致）。
- `/healthz`：在 registry 模式下，未鉴权 / 普通用户 / 无效 token 只返回聚合字段（`status/service/version/uptime/activeBuilds/maxConcurrentBuilds/cache`），不返回 profile 列表与订阅计数；registry admin 或隐藏 legacy admin 额外返回 `profiles` 健康快照。
- 调度：无 registry 时保留原有预热 + cron 路径；registry 模式下由单个扫描器遍历 legacy profile 与启用 profile，按 profile 独立标记刷新状态；优雅停机等待进行中的构建与刷新排空。

## 测试与门禁

新增测试：

- `test/security/profile-scope.test.js`（20 用例）：scope 派生/白名单、`assertProfileConfigSafe` fail-closed、订阅 URL/内联协议约束、配额、模板与配置解析、路径与符号链接逃逸、token 格式/哈希、registry 原子存取与结构校验。
- `test/server/multi-tenant-server.test.js`（7 用例）：双 profile 输出/缓存/`/healthz` 隔离、禁用与未知 token 401、legacy admin 映射、registry 与 profile 配置热重载、坏配置/服务端字段/超配额 503 且不波及其他 profile、非 admin 参数 403 与 admin/legacy admin 放行、单 profile 429 与全局 503、`min(profile, server)` 订阅配额。
- `test/targets/user-cli.test.js`（7 用例）：`user list/add/rotate/revoke/disable/enable`、`--from-config` 抽取、`--profiles-dir` 与 `PROFILES_DIR` 优先级、一次性 token 只落哈希、异常输入 fail-closed。

## 尚未实施（后续阶段）

- Phase 2：`/manage` 登录会话与 Cookie、CSRF/Origin 校验、登录限速、`GET/PUT /manage/api/profile`、`preview` / `health` 接口、结构化表单、保存校验管线、etag 并发保护、备份历史与 `audit.jsonl`。
- Phase 3（可选）：整份用户层 YAML 编辑与 diff、版本历史/回滚 UI、按 profile 的运维告警/指标。
