# 安全模型与信任边界

本工具遵循「最小特权」原则，将外部输入严格区分为不同信任等级进行分级管控。

## 信任分级

| 输入来源 | 信任级 | 处理原则与能力边界 |
| :--- | :--- | :--- |
| `config.yaml` / `-c` 指定的本地配置 | **可信** | 可声明 DNS 控制面、本机资源路径与策略编排偏好 |
| 用户 profile 配置（`PROFILES_DIR/profiles/<id>.yaml`，本人可经管理接口编辑） | **半可信（仅 `scope: profile`）** | 用户自助编辑的业务字段；服务端字段/未知字段/本地路径/`include`/挂载 fail-closed 拒绝，加载不展开 include 与挂载路径 |
| 机场订阅源（远程 URL / 内联 `uri`） | **不可信** | 仅提取节点数据面；控制面字段与未知属性自动剥离 |
| 服务端 `?config=<远程URL>` | **不可信** | 仅放行基础策略编排偏好；DNS 控制面、本机文件与资源类字段自动剥离 |

## 核心安全防护机制

1. **交付契约白名单**（`src/core/security/control-plane.js`）：产物顶层键采用白名单收口机制，防范订阅源携带的 `external-controller`、`secret`、`hosts` 等控制面字段污染最终产物。产物里看不到订阅原本的 `log-level` / `mode` / `dns` / `hosts` 等顶层字段即此机制在生效（剥离时日志报告 `🛡️ 交付契约：已剥离 N 个非工具自有顶层字段`）；需要额外字段时请在本地 `config.yaml` 中用对应功能开关声明（如 `enableIPv6`、`logLevel`、`dnsDirect`、`hosts`），本地配置属于可信来源，具备完整能力。
2. **控制面净化与资产闭包**（`src/pipeline/ingestion/security-gate.js` + `src/core/security/dns-sanitizer.js`）：剥离非节点控制字段的同时，自动识别并继承节点服务器专用的 Hosts 映射与专属解析策略，兼顾安全性与节点连通性。
3. **DNS 净化与不变式自检**（`src/strategy/dns.js` + `src/core/security/resolver-plan.js`）：引导层 DNS 纯 IP 化，过滤高危修饰符；交付前执行 INV 不变式自检，降低 Fake-IP 虚拟环路与解析异常风险。
4. **远程配置白名单收敛**（`src/core/security/remote-config.js`）：对 `?config=` 输入实施 fail-closed 白名单过滤，仅放行明确允许的安全字段，限制对宿主机资源的访问。
5. **SSRF 与资源配额防御**（`src/io/ssrf.js` / `src/io/pinned-agent.js` / `src/io/fetcher.js` / `src/io/limits.js`）：包含私网网段拦截、直连建连期 IP Pinning、重定向逐跳复核、响应体流式限长与单次构建节点配额限制，缓解网络探测与资源消耗风险。
6. **多租户字段归属与 profile 隔离**（`src/config/profiles/` / `src/targets/server/` / `src/pipeline/engine.js`）：`field-registry.js` 的 `scope` 维度将字段划分为 `server`（27 项，仅管理员可写）与 `profile`（92 项，用户层可编辑）；用户 profile 配置在加载期只接受 `scope: profile` 字段且不展开 `include`/挂载路径，`subscriptions` 仅允许 `http(s)` URL 或白名单内联节点 URI。token 只存 `sha256` 哈希，请求凭据解析为独立 profile 运行时；缓存键、构建健康快照、刷新冷却与并发配额按 profile 隔离，普通用户被禁止使用管理员参数化入口，`/healthz` 对非管理员只返回聚合信息。未配置 registry 时保持旧单 token 行为不变。
7. **`/manage` 自助管理面会话与脱敏**（`src/targets/manage/` / `src/targets/manage-static/`）：仅当 registry 存在时挂载，未启用时 `/manage` 返回 404；`/manage` 不接受 `?token=`，token 只能经 `POST /manage/api/login` 请求体换取 `HttpOnly` + `SameSite=Strict` 会话 Cookie（HTTPS/显式 `publicOrigin`/受信代理下加 `Secure` 与 `__Host-` 前缀，不盲信客户端伪造头），空闲 30 分钟 / 绝对 12 小时过期。写操作强制同源 `Origin`/`Referer` 与 `X-CSRF-Token`，登录失败与写接口按 IP/profile 限速；会话绑定 `ProfileRuntime` 与 `tokenHash`，轮换/吊销/停用后立即失效。保存采用字段白名单与 `scope: profile` 约束（未纳管字段 400、server 字段 403），字段级 patch 在归一化副本上离线校验后只写回纳管脏字段（YAML Document API 保留未纳管字段与注释），`If-Match` ETag 比对、patch、校验、备份、原子写盘与审计位于同一 per-profile 串行临界区。订阅 URL 默认返回 `***REDACTED***`；仅本人有效会话显式 `reveal=1` 才返回完整值并写审计，提交打码占位符一律 400 拒绝且不落盘。所有响应 `Cache-Control: no-store` + `nosniff` + 严格 CSP（无 `unsafe-inline`），前端以纯 DOM/textContent 渲染（无 `innerHTML`、无内联脚本/样式）。`PROFILES_DIR/audit.jsonl`（权限 600、大小上限与轮转）只记动作、字段名、错误码与 token 哈希前缀（登录失败），不记录 token 明文或字段取值。

> 📖 **进阶架构与威胁模型**：关于系统分层契约、安全沙箱算法及残余风险评估的完整技术推演，请参阅 [架构设计文档](ARCHITECTURE.md)。多租户设计细节见 [MULTI_TENANT.md](MULTI_TENANT.md)。
