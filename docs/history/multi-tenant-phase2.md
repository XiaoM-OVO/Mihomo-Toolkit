# 多租户 Phase 2 实施记录（`/manage` 自助配置管理面）

> 对应设计：[MULTI_TENANT.md](../MULTI_TENANT.md)。本记录覆盖 P2-1 → P2-7：字段白名单表单、`/manage` 会话鉴权与静态前端、字段级 patch 保存、静态预览与健康快照、常用清洗开关、文档与部署。Phase 3（整份 YAML 编辑 / diff / 草稿产物预览 / 版本回滚 UI）未实施。

## 范围与结论

- `/manage` 仅在 `PROFILES_DIR/registry.yaml` 存在时挂载；未配置 registry 时访问 `/manage` 与 `/manage/api/*` 返回 404，其余服务行为与 Phase 1 保持一致。
- 表单只渲染显式纳管字段清单 `PROFILE_FORM_FIELDS`（必须绑定 `scope: profile`，不自动铺开全部 92 个用户层字段）；未纳管字段即使属于 `scope: profile` 也拒绝写入。
- 保存为字段级 patch（三态：缺省保留、出现覆盖、空数组清空、可重置标量 `null` 删键回退默认）；在归一化副本上做静态校验，写回原 YAML 文档的纳管脏字段（YAML Document API，保留注释与未纳管字段语义，不把归一化默认值写入文件）。
- 订阅 URL 默认打码（`***REDACTED***`），仅本人有效会话 `GET /manage/api/profile?reveal=1` 返回完整值并写审计；后端拒绝含打码占位符的提交。

## 关键实现

### 契约与字段元数据

- `src/config/profiles.js`：
  - `PROFILE_FORM_FIELDS`：一期 `subscriptions`（`redact: ['url','uri']`）；二期 `enableDedupe`、`enableNodeSort`、`removeInfoNodes`、`enableNodeRename`、`renameTemplate`、`strictRegionMatch`。
  - 分流预设开关（曾以绑定 `routing` 的 `routingPresets` 合成字段上线）已移除：`routing` 只按 DSL 表生效，布尔开关无法无损表达 `service` / `rule` / `direction` / `to`，默认表还用 `service: ad-block` / `service: telegram` 做部分启用，开关会造成「显示关闭但规则生效」的错位。`routing` 保持未纳管字段原样，直接编辑 profile 文件热重载，完整分流表编辑留到 Phase 3。
  - `applyProfilePatch` / `patchProfileConfigDocument`：三态 patch、归一化前语义校验、YAML Document 局部更新、语义无变化时不重写原文；错误契约 `{ ok: false, errors: [{ path, code, message }] }`。
  - `getFileSignature`（`mtimeMs:size:ino`）、`getAuditLogPath` / `appendAuditLog`（权限 600、大小上限、轮转）。
- `src/pipeline/config-schema.js`：`validateProfileDraft` 对归一化副本复用 `assertProfileConfigSafe` + profile 加载归约与 schema 校验（不触网、不做 DNS），校验订阅配额与 URL 字面量。

### `/manage` 后端（`src/targets/manage.js`）

- 静态资源：`/manage`、`/manage/`、`/manage/static/app.js`、`/manage/static/app.css`（零构建、无内联脚本/样式）；全站响应 `Cache-Control: no-store`、`X-Content-Type-Options: nosniff` 与严格 CSP（`default-src 'self'`、`object-src 'none'`、`base-uri 'none'`、`frame-ancestors 'none'`、`form-action 'self'`、禁止 `unsafe-inline`）。
- 会话与鉴权：`POST /manage/api/login`（token 仅放请求体）生成内存会话，下发 `HttpOnly; SameSite=Strict` Cookie；HTTPS / 显式 `publicOrigin` / 可信代理下使用 `Secure` 与 `__Host-mtk_session`，本地 loopback HTTP 使用 `mtk_session`；空闲 30 分钟 / 绝对 12 小时过期；`GET /manage/api/session` 恢复 CSRF token 与过期时间；`POST /manage/api/logout` 销毁会话。
- 写操作防护：`POST`/`PUT` 强制同源 `Origin`/`Referer` 校验与 `X-CSRF-Token` 头；登录失败按 IP 限速（5 次/分钟，超限 429 + `Retry-After`）；写接口（`PUT` / `preview`）按 profile+IP 限速（30 次/分钟）；`/manage` 一律拒绝 `?token=` 查询串。
- 会话绑定 `ProfileRuntime` 与 `tokenHash`：registry/配置热重载后 token 轮换、吊销、停用立即令旧会话 401；`server.js` 在路由 `/manage` 前触发 registry 变更检测，并将 profile 变更检测升级为 `mtimeMs:size:ino` 签名。
- `GET /manage/api/profile`：返回纳管字段元数据（`doc`/类型/默认值/phase/redact）、当前用户层配置与 `etag`；订阅 URL 默认打码，`reveal=1` 返回完整值并写 `profile_reveal` 审计（不记录取值）。
- `PUT /manage/api/profile`：必须携带 `If-Match`（缺失 428、过期 409 响应含当前 `ETag`）；`etag` 比对、patch、归一化校验、旧文件备份、原子写入、备份轮转（保留 5 版）与 `audit.jsonl` 追加均在同一个 per-profile 串行临界区内完成；写入后同步更新 `runtime.configState` 使 `/sub` 立即可见；错误按契约分流（未知/未纳管/打码值 400、server 字段 403、配置校验失败 422、过大 413）。
- `POST /manage/api/profile/preview`：与保存共用同一套解析/patch/静态校验，不落盘、不触网、不触发构建；可选通过 `ProfileCache.peek` 非变更读取当前已保存配置的缓存摘要（不累加命中计数、不刷新 LRU，明确标注非草稿构建），无快照时提示保存后访问 `/sub`。
- `GET /manage/api/profile/health`：仅返回本人 profile 的构建健康与缓存统计，不含其他租户信息。
- 审计事件：`login` / `login_failed` / `logout` / `session_denied` / `profile_reveal` / `profile_save`（结果含 `ok` / `conflict` / `rejected`）；CLI `user` 生命周期的 `add` / `rotate` / `revoke` / `disable` / `enable` 也追加审计（`user_add` / `user_token_rotate` / `user_token_revoke` / `user_disable` / `user_enable`），只记动作、字段名/角色与脱敏信息，不落 token 明文或字段取值。

### 缓存与运行时协作

- `src/io/cache.js`：`ProfileCache.peek` 提供不改变命中统计与 LRU 顺序的只读查询。
- `src/targets/server.js`：context 增加 `sessions` 与 `manageRuntime`；`/manage` 路由位于 `/healthz`、`/sub` 之前并在 registry 启用时刷新 registry；`loadInitialProfileConfigState` / `getOrReloadProfileConfig` 使用文件签名检测变更。

### 静态前端（`src/targets/manage-static/`）

- `index.html` + `app.js` + `app.css`：登录页 +「基础设置 / 高级清洗 / 运行状态」三页签；纯 DOM API 与 `textContent` 渲染（无 `innerHTML`、无内联脚本/样式，纯键盘可操作）。
- 基础设置：订阅清单增删改/启停（默认显示打码 URL，需显式打开「显示完整链接」重新读取后才允许提交订阅数组）与分流 DSL 说明（不提供开关式预设，`routing` 走配置文件热重载）；高级清洗：二期开关与重置；运行状态：本人健康快照与缓存统计；保存前可静态预览并按 `path` 展示错误；保存只提交 dirty 字段，自动携带 `X-CSRF-Token` 与 `If-Match`，遇 409 提示重新加载。

## 测试与门禁

- `test/security/profile-edit.test.js`：纳管字段白名单、三态 patch（`null`/空数组/未纳管/server/未知字段）、YAML 注释与未纳管字段保留、归一化校验（订阅配额、URL 字面量、坏 YAML）、打码占位符拒绝。
- `test/server/manage.test.js`（8 用例）：未启用 registry 时 404；CSP/no-store/静态资源与 HEAD；登录 Cookie 属性、CSRF/Origin、会话恢复与登出、登录失败限速与审计脱敏；registry 热重载使轮换/吊销/停用会话立即失效；空闲/绝对过期与 HTTPS 公开来源 Cookie；GET 打码/reveal、PUT 428/409/403/400/422/200、注释与未纳管字段保留、备份保留 5 版与并发双写 409；保存后 `/sub` 即时生效、预览不写盘且缓存 peek 不改统计、健康隔离；二期清洗/重命名开关保存、null 删键回退默认、无变更不重写与未纳管字段保留；写限速与审计轮转。
- `test/targets/user-cli.test.js`：CLI `user` 生命周期（含新增审计校验）。
- 文档与部署同步：`README.md` 源文件计数、`docs/ARCHITECTURE.md` 文件树、`docs/service.md`、`docs/security.md`、`docs/cli.md`、`docker-compose.yml`（`/app/data` 持久化卷 + `PROFILES_DIR=/app/data`）。

## 未实施（后续阶段）

- Phase 3（可选）：整份用户层 YAML 编辑与 diff 视图、草稿产物/激活摘要预览、`groups`/`pools`/`exemptGroups`/进程名单图形化编辑器、版本历史/回滚 UI、按 profile 的运维告警/指标。

## 后续更新（Phase 3 部分）

- `/manage` 已补充 `routing` YAML 数组文本编辑器（`routing-yaml`）及服务/字段/目标/示例速查面板：不写顶层 `routing:`，保存/预览复用同一校验管线并按 `routing[i]` / `routing[i].field` 定位错误；YAML Document 局部替换保留条目内注释与未纳管字段，空值/null 删除键回退默认分流表。`routingPresets` 合成字段仍按未知字段 400 拒绝。`groups`、`pools`/`exemptGroups`、进程名单及整份 raw YAML 编辑仍留待后续。
