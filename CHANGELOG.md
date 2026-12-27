# 更新日志（v4 统一内核）

> 本文件记录 v4 统一内核的版本变更。v1–v3.x 单脚本时代的历史记录见 [docs/history/changelog-legacy.md](docs/history/changelog-legacy.md)。

## 与 3.x 单脚本线的关系

v4 与 3.x **不是升级关系，而是并列关系**，两者交付形态不同、互不替代：

| | 3.x 单脚本线 | v4 统一内核 |
| :--- | :--- | :--- |
| 运行位置 | Mihomo 客户端脚本沙箱 / Sub-Store | 独立 Node.js 进程（CLI 或常驻服务） |
| 输入输出 | 客户端传入订阅对象并原地返回 | 从订阅 URL 拉取，产出完整配置文件 |
| 更新方式 | 手动替换 js 文件 | `git pull` 后重启进程 |
| 版本线 | `toolkit/vX.Y.Z`、`pure/vX.Y.Z` | `v4.X.Y` |

因此**不存在配置迁移**：3.x 用户继续用 `standalone/` 下的脚本即可，不受 v4 发版影响；v4 用户按自己的节奏 `git pull`。两条线只在“节点清洗规则与分流语义”上保持同源，不共享运行时代码。

---

## 未发布（多租户 Phase 1）

> 设计见 [docs/MULTI_TENANT.md](docs/MULTI_TENANT.md)，实施明细见 [docs/history/multi-tenant-phase1.md](docs/history/multi-tenant-phase1.md)。未配置 registry 时行为与既有单 token 模式保持一致。

### 🔐 多租户服务端底座

- **字段归属 `scope` 维度**：`field-registry.js` 为全部 119 个字段派生 `scope: 'server'`（27 项）/`scope: 'profile'`（92 项），与 `trust` 独立；未知字段默认拒绝。
- **profile 配置 fail-closed**：用户层只接受 `scope: 'profile'` 字段，加载期不展开 `include`/挂载路径、拒绝 `servicesConfigFile` 与本地订阅路径；`subscriptions` 只允许 `http(s)` URL 或白名单内联节点 URI。
- **账号登记表与 token 哈希**：`PROFILES_DIR`（默认 `./data`）下 `registry.yaml` 只存 `sha256` 哈希；token 为 `mtk_` + 32 字节随机（一次性打印）；registry 与 profile 配置均支持热重载。
- **CLI `user` 子命令**：`list|add|rotate|revoke|disable|enable`，支持 `--role`、`--name`、`--from-config`、`--max-concurrent`、`--max-subscriptions`、`--profiles-dir`，`list --json` 契约稳定且不泄露 token/完整哈希。
- **运行时隔离**：每 profile 独立 `ProfileCache`（上限 16）、单飞/退避/刷新冷却与构建健康快照；缓存键升级 v3 并纳入 profile 段（`profile:v3:p:<id>:<hash>` / `profile:v3:legacy:<hash>`）。
- **鉴权与权限收窄**：registry token 哈希查表 → 停用/吊销/未知 401；`AUTH_TOKEN`/根 `authToken` 映射为隐藏 legacy admin；普通用户携带 `url/config/refresh/force/debug/mode` 参数返回 403（`os` 保留）。
- **配额与降级**：单 profile 并发超限返回 429（`Retry-After: 5`），全局并发超限 503；有效订阅上限取 `min(profile 配额, 服务端 security.maxSubscriptionUrls)`；profile 非法/缺失/超配额返回通用 503 且不影响其他 profile。
- **`/healthz` 分级**：未鉴权/普通用户仅返回聚合信息；registry admin 与 legacy admin 额外返回 `profiles` 健康快照。
- **调度与停机**：registry 模式下单调度器按 profile 扫描到期项并独立标记刷新状态；优雅停机等待刷新/构建排空。

### 🧪 测试与文档

- 新增 `test/security/profile-scope.test.js`（20 用例）、`test/server/multi-tenant-server.test.js`（7 用例）、`test/targets/user-cli.test.js`（7 用例）。
- 同步更新 `docs/service.md`、`docs/security.md`、`docs/cli.md`、`docs/CONFIGURATION.md`（字段表新增「归属」列）、`docs/ARCHITECTURE.md`、`docs/MULTI_TENANT.md` 与 `docs/history/multi-tenant-phase1.md`。

---

## v4.0.0（2026-12-07）正式版

> 首个正式版。核心架构与声明式策略 DSL 自 beta 起冻结，本次仅做发版收尾、可发现性补强与稳定性修复。

### 🚀 统一内核与交付形态

- **三层交付形态收敛**：`config`（完整 Mihomo 配置）/ `nodes`（纯净节点列表）/ `report`（结构化审计报告），由 `-m` 或 `outputMode` 切换。
- **声明式策略拓扑引擎**：`groups` + `routing` 两表驱动策略组与分流规则；内置模板（`@defaultProxy`、`@residentialGroup`、地区组等）与自定义声明同表求值，内置清单演进不再需要重抄模板。
- **资产统一**：`IconRegistry` 收敛 Emoji / 在线图标二义性，组名身份走 `data/catalog/identity` 单一事实源。
- **架构分层校验**：`npm run verify:arch` 在 CI 中强制 IO / Core / Data / Infra 依赖方向，防止反向依赖回潮。

### 🔀 声明式拓扑能力

- **组成员增量**：`groups` 条目新增 `prepend` / `append`，支持在内置组上“只增不减”地挂自定义组或节点，纳入环路检测与装载期 fail-closed 校验。
- **地区级轮询与家宽派生**：新增地区级轮询负载均衡组，以及基于地区/特征的家宽派生组。
- **复合中转段识别**：支持三段式节点名称的中转段解析。
- **剪枝与兜底**：DAG 级联空组剪枝；骨架组无节点时注入 `DIRECT` 兜底保活，避免内核空组报错。

### 🖥️ 常驻服务与运维

- **SWR 缓存**：LRU + `stale-while-revalidate` 语义，单一时钟对齐快照失效与输入可用时刻，附 `X-Stale-Subs` 等交付头。
- **运行期防护**：优雅停机（连接全关 ∧ 任务排空）、DNS 裂变并发流控、配置热重载防抖与并发保护。
- **多客户端适配**：按 UA 下发移动端变体，支持 `?os=` 显式覆写。
- **可观测性**：`/healthz` 输出 SWR 命中率与订阅健康快照；日志改为 ISO 时间戳、IP 脱敏与来源摘要，便于容器采集。

### 🛡️ 安全与容错

- **SSRF 纵深防御**：直连拉取在建连阶段固定已校验 IP（`pinned-agent`），消除 DNS Rebinding TOCTOU 窗口；DNS 预检解析并发合并（single-flight）并加超时保护。
- **交付契约白名单**：订阅自带 `script` / `external-controller` / `tunnels` / `hosts` 等控制面字段不进入产物，剥离结果可审计。
- **DNS 净化 INV 不变式**：`*.` 判定对齐内核单层通配语义、裸域 fail-closed、跨租户解析折叠守卫。
- **Host 注入防护**：`allowedHosts` 白名单；监听非回环地址且未鉴权时，Host 不参与 `subDomain` 推导（fail-closed）。

### 🧰 CLI 与可发现性

- **`list` 子命令**：`refs` / `presets` / `macros` / `pools` / `services`，区分聚合组与可独立引用组，支持 `--json`。
- **`--explain` 诊断**：一次输出组 / 规则 / 池的激活、跳过、剪枝与为空原因，稳定原因码可直接作回归基线。
- **`--dry-run`**：只读诊断，绝不写盘；上游全挂或 DNS 不变式违规时失败关闭。
- **报错内联选项**：未知宏、未知池、未启用池均直接给出可用清单与开关。
- **参数收窄**：移除 `-u/--url` 单订阅入口与 `--validate` / `-q`，语义统一到配置文件；新增仓库根目录 `./m-tk` 短命令。

### 🧩 单文件脚本资产（standalone）

- `standalone/src/mihomo-toolkit.js`（v3.8.0）：Mihomo 客户端扩展脚本，回移地区轮询与家宽派生、DNS 拓扑重构与 TUN 劫持补齐。
- `standalone/src/pure-nodes.js`（v1.3.1）：零依赖纯净节点清洗。
- `standalone/substore/sub-info.js`：Sub-Store 流量/到期信息节点脚本。
- 三份脚本不参与 `src/` 分层校验，由 `npm run verify:standalone` + golden 基线保证语法与行为边界。

### 🐛 自 beta.1 以来的关键修复

- **节点清洗**：收敛单字地区误判与短别名误匹配；去重改为“真实节点优先”；新增未知地区准入控制；地区字典扩充至 63 个。
- **DNS**：空节点产物不再引用缺失规则集；IPv4 映射 CIDR 前缀换算修正；IPv6 判定收敛并补回纯 IPv6 节点剔除。
- **策略装配**：阻断“剥装饰后组名与节点名同名”的歧义配置；看板组单出到期节点不再沉入异常区；移除看板组冗余 `DIRECT` 占位。
- **IO / 安全**：Unicode 凭据编码修正；代理不可用时的重试语义修正；远程配置图标字段边界加固。
- **CLI / 报告**：统一零订阅语义；`-r` 审计报告结构与 `-m report` 对齐；诊断模式退出码语义明确。
- **依赖**：`minimatch` 经 override 至 `^11.0.5`，`eslint` 升至 10.16.0，`npm audit --omit=dev` 归零。

### ⚠️ 已知限制

- **不提供 Cloudflare Worker 产物**：3.x 的 `worker.js` 打包链路未移植，v4 以 CLI / HTTP 服务 / 单文件脚本三种形态交付。
- **后台重建在单线程执行**：3000 节点语料冷构建约 0.5–0.9s；压测把 `cacheTtl` 压到 0 制造持续 stale 时，前台 p95 约 700ms。常规 300s TTL 下仅影响刷新窗口，已登记为后续优化项。
- **查询串鉴权仍可用**：`?token=` 会进入反代访问日志与浏览器历史，生产环境建议统一用 `Authorization: Bearer`，并把服务放在 HTTPS 反代之后。
- **部分订阅失效的交付策略**：返回“可用部分 + 降级标记”，不承诺全量回退到上次产物（除 stale 兜底路径外）。

---

## v4.0.0-beta.1（2026-11-05）

首个公开测试版，范围覆盖 `v4.0.0-alpha.1` 之后 53 个提交：声明式策略 DSL 收口、服务端 SWR 缓存与优雅停机、SSRF 建连期 IP 固定、`list` / `--explain` / `--dry-run` 可发现性三件套、单文件脚本 golden 基线。

## v4.0.0-alpha.1（2026-10-23）

统一内核首个可运行版本：分层架构（`src/{core,io,strategy,pipeline,targets}`）、三交付模式、节点清洗与去重、基础策略组装配与分流规则生成。
