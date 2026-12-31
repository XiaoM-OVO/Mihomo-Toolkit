# 🏗️ Mihomo-Toolkit 架构设计文档

本文档阐述 Mihomo-Toolkit 当前代码库的**系统分层、数据流转、核心算法实现机理、配置系统契约与已知系统局限**。所有描述均以 `src/` 实际实现代码及单元测试为唯一事实标准。

---

## 一、 系统定位与架构原则

Mihomo-Toolkit 是一个面向 Mihomo (Clash.Meta) 的代理节点清洗、重命名与分流配置生成工具。系统围绕以下核心工程原则构建：

1. **计算与 I/O 分离**：
   - 核心层（`core/`、`strategy/`）专注于纯算法计算与数据转换，相同的输入必须得到确定性的输出；
   - 所有网络请求、文件读写等具有副作用的操作收敛在 `io/`、`config/` 和 `targets/`。
2. **单一事实来源 (SSOT)**：
   - 字段规范、默认值与信任级别统一在 `src/data/field-registry.js` 声明；
   - 服务定义基准统一在 `src/data/catalog/` 维护（`services/` 按类别拆分），`src/config/catalog.js` 只负责运行期投影。
3. **输入不可信与安全收敛 (Fail-Closed)**：
   - 外部订阅源与远程请求参数一律视为不可信数据，默认剥离所有可能控制宿主环境或改变网络监听面的特权字段。
4. **务实求真，技术债务透明化**：
   - 架构设计力求分层清晰，但对当前版本存在的依赖妥协与架构缺陷（如尚未下沉的基础工具库依赖）在文档中予以明确记录，不掩盖、不夸大。

---

## 二、 模块分层与依赖拓扑

系统逻辑上划分为 8 个层级，调用关系总体保持自顶向下：

```text
┌────────────────────────────────────────────────────────┐
│ 1. Targets (宿主入口层)                                │
│    • CLI (src/targets/cli.js)                          │
│    • HTTP Server (src/targets/server/)                 │
│    • /manage 自助管理面 (src/targets/manage/)          │
└───────────────────────────┬────────────────────────────┘
                            │ 驱动调用
┌───────────────────────────▼────────────────────────────┐
│ 2. Pipeline (流程编排层)                               │
│    • engine.js (总调度与生命周期)                      │
│    • ingestion.js (拉取清洗)   • envelope.js (数据包装)│
│    • nodes.js (纯节点产物)     • strategy.js (策略组)  │
│    • config.js (全量配置装配)  • report.js (审计数据)  │
└─────────────┬────────────────────────────┬─────────────┘
              │                            │
      ┌───────▼───────────┐        ┌───────▼───────────┐
      │ 3. Strategy (策略)│        │ 4. Core (算法核心)│
      │    • topology.js  │        │    • cleaner.js   │
      │    • rules.js     │        │    • dedupe.js    │
      │    • prune.js     │        │    • rename.js    │
      │    • dns.js       │        │    • sort.js      │
      │    • dashboard.js │        │    • transport.js │
      │    • kernel.js    │        │    • security/*   │
      └───────┬───────────┘        └───────┬───────────┘
              │                            │
              └─────────────┬──────────────┘
                            │
┌───────────────────────────▼────────────────────────────┐
│ 5. IO (外部世界边界 - 副作用层)                        │
│    • fetcher.js (HTTP 请求)    • cache.js (内存缓存)   │
│    • ssrf.js (网络安全过滤)    • parsers/* (协议解析)  │
│    • dns-resolver.js (DNS解析) • limits.js (配额防御)  │
└───────────────────────────┬────────────────────────────┘
                            │
┌───────────────────────────▼────────────────────────────┐
│ 6. Config (配置装载与合并)                             │
│    • index.js (配置求解器)    • catalog.js (编目投影)  │
│    • include.js (片段展开)    • mounts.js (外挂读盘)   │
│    • defaults.js (出厂默认值)                          │
└───────────────────────────┬────────────────────────────┘
                            │
┌───────────────────────────▼────────────────────────────┐
│ 7. Data (只读运行基础层 - 静态基线与字典)              │
│    • field-registry.js (字段字典与信任元数据)          │
│    • security-baselines.js (不可变安全基线与受保护域)  │
│    • cleaner-rules.js (地区、线路、清洗正则词库)       │
│    • catalog/* (服务与策略组静态声明)                  │
└───────────────────────────┬────────────────────────────┘
                            │
┌───────────────────────────▼────────────────────────────┐
│ 8. Infra (基础设施无状态基元层 - 通用纯计算)           │
│    • ip.js (IP/CIDR 分类与 FQDN 语法校验)              │
│    • sub-info.js (订阅响应头元信息解析与换算)          │
└────────────────────────────────────────────────────────┘
```

### 🛡️ 架构分层契约与零违规保证 (Architectural Invariants)
全仓模块严格满足单向 DAG 调用，经由 `scripts/verify-architecture.js` 自动化静态检验：
- `Core -> Config`:  ✅ 0 违规
- `Core -> IO`:      ✅ 0 违规
- `IO -> Core`:      ✅ 0 违规 (底层通信不反向依赖核心计算)
- `Data -> Other`:   ✅ 0 违规 (数据基线只读无外引)
- `Infra -> Other`:  ✅ 0 违规 (基础设施基元纯计算无内部依赖)

此外，`verify:arch` 还会扫描 `src/` 中的「组身份字面量」：已登记的策略组规范名只允许出现在 `data/catalog/identity.js` 与内置池名来源中，逻辑层必须通过 `groupName(GROUP_KEYS.xxx)` 取值；命中即退出非零，防止以中文组名做身份判定回潮。

---

### 📂 代码库物理文件结构映射 (Physical Layout)

全库源码严格按照 8 层拓扑分布于 `src/` 各子目录中：

```text
src/
├── index.js                      # 🌟 全库唯一顶层门面 (Facade)，统一导出 Public API
│
├── 1. targets/                   # 🔌 Layer 1: 宿主环境终端适配器 (轻量交互层)
│   ├── cli.js                    # 命令行工具适配器 (mihomo-toolkit)
│   ├── list.js                   # `list` 子命令：只读反射可引用组 / 预设 / 宏 / 池 / 服务
│   ├── explain.js                # `--explain` 激活摘要渲染（人类可读 + JSON 契约）
│   ├── user.js                   # 多租户账号管理子命令：registry / token 生命周期、profile 配置生成与审计
│   ├── manage/                   # `/manage` 自助管理面（按职责拆分，统一入口 index.js）
│   │   ├── index.js              # `/manage` 请求入口、静态资源与路由分发
│   │   ├── constants.js          # 会话/限速/请求体上限与 CSP 常量
│   │   ├── http.js               # HTTP 响应、Cookie、请求体与客户端地址工具
│   │   ├── runtime.js            # 会话状态、同源/CSRF、限速与审计运行时
│   │   ├── auth.js               # 登录、登出与会话签发
│   │   ├── profile-view.js       # profile 读取视图、打码、字段投影与缓存摘要
│   │   ├── profile-api.js        # profile 读取/保存/预览/健康接口与并发临界区
│   │   └── routing-help.js       # routing DSL 编辑器只读速查数据
│   ├── manage-static/            # `/manage` 静态前端（零构建、无内联脚本/样式）
│   │   ├── index.html            # 登录页与基础设置 / 高级清洗 / 运行状态三页签外壳
│   │   ├── app.js                # 原生 DOM 表单逻辑：订阅清单、routing DSL 编辑与速查、清洗开关、dirty patch 与预览
│   │   └── app.css               # 响应式样式表
│   ├── server.js                 # 兼容入口：转发至 server/index.js，保持原 require / 直接执行路径
│   └── server/                   # 常驻 HTTP 订阅服务（按职责拆分，统一入口 index.js）
│       ├── index.js              # 服务启动、上下文装配与公共导出
│       ├── http-utils.js         # 响应头编码、缓存状态映射、客户端 IP / Host 白名单工具
│       ├── profile-runtime.js    # profile 运行态、registry 热重载与 token 索引
│       ├── config-state.js       # 根配置 / profile 配置热重载与日志器创建
│       ├── request-guards.js     # 请求脱敏、并发熔断、token 鉴权与参数收窄
│       ├── refresh.js            # 构建健康快照与后台防重叠刷新
│       ├── request-inputs.js     # 远程配置 / 参数订阅 / UA 变体 / Host / 刷新 / 输出模式解析
│       ├── build-delivery.js     # Profile 构建执行与交付响应组装
│       ├── health.js             # /healthz 与多租户健康聚合
│       ├── subscription-handler.js # /sub 订阅请求主流程
│       ├── request-handler.js    # HTTP 路径路由分发
│       └── lifecycle.js          # 平滑退出、信号处理与后台任务调度
│
├── 2. pipeline/                  # 🚀 Layer 2: 交付流水线编排调度层 (与交付形态 1:1 映射)
│   ├── engine.js                 # 全流程总调度引擎 (生命周期早退与 Checkpoint 截断)
│   ├── ingestion.js              # 兼容入口：转发至 ingestion/index.js
│   ├── ingestion/                # 订阅并发拉取与安全网关（按职责拆分，统一入口 index.js）
│   │   ├── index.js              # processSubscriptionSources 总编排与公共导出
│   │   ├── validation.js         # 订阅响应有效性校验
│   │   ├── security-gate.js      # 控制面审计与 DNS 资产闭包
│   │   ├── source-fetch.js       # 单订阅源拉取、L1 快照与容灾退避
│   │   ├── source-processing.js  # 单订阅源成功 / 失败路径处理
│   │   └── source-summary.js     # 来源映射、基线变化、健康度推导与汇总树
│   ├── resilience.js             # 常驻/一次性弹性上下文：退避、L1 快照与容灾决策的状态隔离
│   ├── direct-node.js            # 骨架直连兜底节点声明与生成器
│   ├── nodes.js                  # 纯净节点清洗流水线 (去重/打标/重命名)
│   ├── strategy.js               # 策略拓扑与分流规则组装
│   ├── config-schema.js          # 单一配置 schema 校验层 (groups / routing 装载后 fail-closed)
│   ├── config.js                 # 完整配置装配流水线
│   ├── report.js                 # 质量审计体检流水线 (JSON)
│   └── envelope.js               # 节点只读 Envelope 包装与旁路接入
│
├── 3. strategy/                  # 🌐 Layer 3: 策略组拓扑与内核优化层
│   ├── topology.js               # 地区折叠、动态测速与骨架策略组装配
│   ├── topology-engine.js        # 声明式策略组 DSL 评估与宏展开引擎
│   ├── matcher.js                # groups / pools 节点匹配配方计算与黑名单校验
│   ├── pools.js                  # 节点池定义合并、校验与谓词编译
│   ├── routing.js                # 分流表 (routing) 展开引擎：规则唯一来源
│   ├── target-registry.js        # 目标白名单唯一真相源：内置/池/地区/目录/服务目标登记与解析
│   ├── rules.js                  # 规则集 (Rule-Providers) 数据表与进程规则工具
│   ├── macros.js                 # 策略组引用宏符号注册与求值
│   ├── presentation.js           # 策略组展示层装饰器 (在线图标/徽标挂载)
│   ├── prune.js                  # 有向无环图 (DAG) 空组淘汰、悬空目标剪枝
│   ├── explain.js                # 激活摘要收集器：routing / topology / prune 决策的只读结构化通道
│   ├── dashboard.js              # 看板状态合成 (流量/到期/信息节点网格化)
│   ├── delivery-overlay.js       # 交付层叠加：请求 Host 直连规则 / fake-ip-filter / 降级提示
│   ├── registries.js             # 服务注册表管理模块 (委托 catalog)
│   ├── dns.js                    # Fake-IP / DoH 防泄漏 DNS 方案覆写注入
│   └── kernel.js                 # TUN 网卡、Sniffer 嗅探器及内核性能调优
│
├── 4. core/                      # 🧮 Layer 4: 节点清洗核心算法层 (Pure & Deterministic)
│   ├── cleaner.js                # 垃圾拦截、倍率线路提取、属性智能分类打标
│   ├── notice.js                 # 原生公告/续费通知/伪节点判定
│   ├── isolation.js              # 业务分类隔离判定 (家宽/高倍率/下载等)
│   ├── node-trust.js             # 节点进程内信任边界与内部 Synthetic 标记
│   ├── metadata.js               # 节点元数据提取与特征归一化
│   ├── recognizer.js             # 地区与出入口识别单一实现 (geo / metadata 共用)
│   ├── dedupe.js                 # 物理网络指纹提取与去重
│   ├── transport.js              # 统一传输层门面 (Host/SNI/Path 提取与注入)
│   ├── geo.js                    # 地区智能正则匹配与落地城市精准提取
│   ├── rename.js                 # 分级命名计划、两阶段冲突仲裁与模板解析
│   ├── sort.js                   # 节点多维智能排序与确定性排列
│   ├── fission.js                # 域名并发 DNS 解析与多 IP 独立节点裂变
│   ├── logger.js                 # 纯核心日志管道与敏感凭据脱敏
│   ├── chinese-convert.js        # 简繁中文递归转换与无依赖回退
│   ├── chinese-sync.js           # 节点名/策略组/引用/规则四路简繁同步
│   ├── security/                 # 🛡️ 核心安全沙箱与策略判定
│   │   ├── control-plane.js      # 交付契约白名单与控制面剥离
│   │   ├── remote-config.js      # 远程可信配置剥离 (Fail-Closed)
│   │   ├── dns-sanitizer.js      # 节点专属 DoH/Hosts 资产闭包与净化
│   │   ├── node-dns-policy.js    # 节点域名 → 专属解析器归属决议与冲突判定
│   │   └── resolver-plan.js      # DNS 引导方案生成与 INV 不变式验证
│   └── shared/                   # 核心共享数据与工具
│       ├── regions.js            # 核心大区与地区代码字典
│       └── icons.js              # 策略组 Emoji 与图标常量映射
│
├── 5. io/                        # 📡 Layer 5: 外部世界通信层 (唯一允许副作用的底层)
│   ├── fetcher.js                # HTTP 请求调度与 Stale 容灾兜底缓存
│   ├── cache.js                  # 内存级 LRU-TTL 缓存管理器
│   ├── generation.js             # 缓存代际时序原语 (GenerationSource / 单飞与超限抛错)
│   ├── ssrf.js                   # SSRF 深度校验、私网拦截与防探测
│   ├── pinned-agent.js           # 直连建连期 IP Pinning (undici Agent)
│   ├── dns-resolver.js           # 异步 DNS 批量解析器 (用于 Fission 裂变)
│   ├── limits.js                 # 资源超限防御 (URL、配置大小、节点总数)
│   ├── fetch-proxy.js            # 本地代理调度封装 (undici ProxyAgent)
│   └── parsers/                  # 多协议代理节点与订阅解析器
│       ├── index.js              # 解析器统一聚合门面
│       ├── registry.js           # 协议解析器注册表
│       ├── vmess.js              # VMess 协议解析器
│       ├── vless.js              # VLESS 协议解析器
│       ├── trojan.js             # Trojan 协议解析器
│       ├── shadowsocks.js        # Shadowsocks 协议解析器
│       ├── hysteria2.js          # Hysteria2 协议解析器
│       ├── tuic.js               # TUIC 协议解析器
│       ├── socks.js              # SOCKS5 协议解析器
│       ├── http.js               # HTTP 代理协议解析器
│       └── base64.js             # Base64 订阅内容解码器
│
├── 6. config/                    # ⚙️ Layer 6: 配置策略层 (装载/合并/投影)
│   ├── index.js                  # resolveConfig 合并器 (只增不减基线合并)
│   ├── catalog.js                # 服务编目投影层 (静态声明来自 data/catalog)
│   ├── defaults.js               # 出厂默认配置 (由 field-registry 派生)
│   ├── include.js                # 配置片段挂载 include (主文件优先/环路防护)
│   ├── mounts.js                 # 外挂文件载入与存在性校验
│   ├── ua-variant.js             # 客户端 UA 变体解析 (匹配表归一化/移动端识别纯函数)
│   └── profiles/                 # 多租户账号登记与 profile 配置（按职责拆分，统一门面导出）
│       ├── index.js              # 兼容门面：汇总导出原 profiles 公共 API
│       ├── contract.js           # 表单契约、字段白名单与错误模型
│       ├── patch.js              # 字段级 patch、routing YAML 与 YAML Document 局部写回
│       ├── registry.js           # registry 原子存取、token 哈希、profile 路径与 scope 校验 (fail-closed)
│       └── audit.js              # `/manage` 审计日志（JSONL、权限 600、大小上限与轮转）
│
├── 7. data/                      # 📦 Layer 7: 只读运行基础层 (静态基线与字典)
│   ├── index.js                  # 基础层统一导出
│   ├── catalog/                  # 内置服务、出厂策略组与仓库前缀 (按类别拆分)
│   │   ├── index.js              # 编目静态基线汇总导出
│   │   ├── repos.js              # 仓库 / 图标源前缀 (取自字段注册表)
│   │   ├── defaults.js           # 分类默认策略与游戏聚合组声明
│   │   ├── groups.js             # 专项服务 / 广告 / 下载 / 方向骨架组声明
│   │   └── services/             # 六类内置服务字典
│   │       ├── ai.js             # AI 助手
│   │       ├── streaming.js      # 流媒体平台
│   │       ├── social.js         # 海外社交平台
│   │       ├── game.js           # 游戏服务
│   │       ├── dev.js            # 开发者与学术
│   │       └── system.js         # 系统基础服务
│   ├── regions/                  # 全球大区、大洲与次大区识别字典 (按地理大区拆分)
│   │   ├── index.js              # 地区与大洲静态基线汇总导出
│   │   ├── continents.js         # 大洲与次大区折叠桶定义
│   │   └── zones/                # 八大地理大区国家定义字典
│   │       ├── east-asia.js      # 大中华区与东亚核心区
│   │       ├── southeast-asia.js # 东南亚大区
│   │       ├── south-asia.js     # 南亚大区
│   │       ├── americas.js       # 北美与拉美大区
│   │       ├── europe.js         # 欧洲大区
│   │       ├── middle-east.js    # 中东大区
│   │       ├── africa.js         # 非洲大区
│   │       └── oceania.js        # 大洋洲大区
│   ├── field-registry.js         # 字段注册表 SSOT (定义/默认值/信任级别)
│   ├── security-baselines.js     # 安全基线 (受保护域名/豁免组/Fake-IP 保底)
│   ├── cleaner-rules.js          # 节点清洗规则库 (地区/线路/阻断正则/权重)
│   ├── default-routing.js        # 出厂分流表与预设定义 (规则顺序唯一基线)
│   ├── default-pools.js          # 内置节点池定义与展示顺序 (隔离/低倍率)
│   ├── ua-variants.js            # 客户端 UA 变体基线 (内置匹配表/变体映射/参数契约)
│   └── name-grammar.js           # 名称语法正则库 (入口/落地/国旗/倍率唯一产地)
│
└── 8. infra/                     # 🧱 Layer 8: 基础设施层 (无状态纯计算基元)
    ├── ip.js                     # IP/CIDR/域名语法校验与分类工具 (纯函数)
    └── sub-info.js               # 订阅元信息解析与流量换算工具 (纯函数)
```

---

## 三、 三大交付形态与流水线流转 (Delivery Pipeline)

系统根据 `outputMode` 参数在流水线的不同检查点（Checkpoint）截断并交付产物：

```text
               外部请求 (CLI / HTTP Server / SDK 调用)
                                 │
                                 ▼
                     src/pipeline/engine.js
                   (配额检查、缓存匹配、并发单飞)
                                 │
                                 ▼
                    src/pipeline/ingestion/
            (订阅并发拉取、协议解析、控制面字段安全剥离)
                                 │
                                 ▼
                      src/pipeline/nodes.js
             (清洗过滤、指纹去重、属性打标、意图重命名)
                                 │
            ┌────────────────────┼────────────────────┐
            ▼                    ▼                    ▼
   [mode == 'nodes']    [mode == 'report']    [mode == 'config']
            │                    │                    │
            ▼                    ▼                    ▼
      【Checkpoint 1】      【Checkpoint 2】     【Checkpoint 3】
     直接输出清洗后节点       生成结构化审计 JSON      组装策略拓扑与分流规则
     { proxies: [...] }     { total, valid, ... }   输出最终完整 Mihomo 配置
```

### 1. `nodes` 模式（纯节点输出）
- **交付内容**：仅输出符合 Mihomo 格式的 `{ proxies: [...] }` 代理对象列表。
- **处理链路**：完成广告词过滤、信息节点拦截、网络指纹去重、节点重命名与排序。
- **边界**：不输出任何 `proxy-groups` 或 `rules`，剥离订阅中的全部控制字段。

### 2. `report` 模式（清洗报告）
- **交付内容**：交付结构化的节点质量体检数据（JSON 格式）。
- **包含指标**：输入总数、有效保留数、重复剔除数、广告过滤数、未知地区数、裂变节点数等统计维度。

### 3. `config` 模式（完整配置交付 - 默认）
- **交付内容**：输出可直接供 Mihomo 内核启动运行的完整 YAML 配置文档。
- **处理链路**：在纯节点清洗的基础上，进一步执行：
  1. 订阅状态虚拟看板节点合成（流量、到期时间统计）；
  2. 预设策略组拓扑装配与节点分桶（AI、流媒体、各大区与测速组）；
  3. 路由分流规则（`rules`）与规则提供者（`rule-providers`）生成；
  4. 级联空组剪枝与孤儿规则清理；
  5. DNS 安全净化、防死锁引导与 Fake-IP 过滤注入；
  6. 输出前交付契约白名单收口（严格限制输出顶层键）。

---

## 四、 核心机制实现机理

### 1. 物理网络指纹去重 (`src/core/dedupe.js` & `transport.js`)
为了避免订阅中同服务器换名（如“香港专线01”、“香港VIP01”）导致的重复节点，系统通过提取物理连接关键特征计算哈希指纹：
- **指纹维度**：`Server`、`Port`、`Type`、`Network`、`SNI`、`Host`、`Path`、以及各协议专属鉴权凭证（如 Reality 的 `public-key`、`short-id`，Hysteria2 的 `ports`、`obfs` 等）。
- **处理机制**：同指纹节点只保留首个出现的条目，剔除项计入去重统计。

### 2. 分级命名计划与重名仲裁 (`src/core/rename.js`)
节点重命名避免原地并发修改，采用两阶段处理：
1. **意图计算 (`buildRenamePlan`)**：
   根据模板（如 `{regionIcon} {region} {indexPrefix}{index} [{multi}]`）和节点属性生成意图名称，并划分 4 级优先级：
   - **Tier 1**：保留原名节点（`keepName`）、特殊规则节点；
   - **Tier 2**：信息/公告及虚拟看板节点；
   - **Tier 3**：未识别出地区的原名节点；
   - **Tier 4**：常规按模板渲染节点。
2. **两阶段仲裁 (`applyRenamePlan`)**：
   高优先级节点先认领目标名；发生同名冲突时，按序号递增分配后缀（如 ` #2`、` #3`），确保不会抢占后续同名合规节点的原生位置。

### 3. 预设策略拓扑与 DAG 剪枝 (`src/strategy/topology.js` & `prune.js`)
- **策略组生成现状**：
  当前版本的策略组结构（主力组、各大区测速组、AI 组、流媒体组、下载隔离组等）基于业务预设代码生成，支持通过分类标签将节点注入对应预设组。
- **空组剪枝机制 (`prune.js`)**：
  在多层策略组引用场景下（如 `DIRECT` ➔ `ChatGPT` ➔ `美国节点`），当节点池缺少某些地区导致策略组为空时：
  1. 从物理节点与控制拦截终点（如 `REJECT`、`GLOBAL` 等生产性汇点，纯 `DIRECT` 不算生产性汇点）作为有效出口自底向上反向标记可达性；
  2. 剔除无法到达有效出口的空策略组；
  3. 通过深度优先遍历检测并剪断环路引用（避免内核启动死锁）；
  4. 遍历分流规则，若规则目标（策略组 / 物理节点 / 内置目标）已不存在，对应规则级联注销并汇总告警；若规则提供者无规则引用，作为孤儿一同清理。
     - 这条「目标必须存在」是全局兜底：隔离组（家宽 / 高倍率 / 实验）由开关门控，开关关闭或桶为空时组不生成，指向它的条目自动跳过，不会留下内核侧的 `proxy not found`。

### 4. 外部输入安全净化 (`src/core/security/`)
外部订阅本质上属于不可信数据，系统在多个节点设立防护防线：
- **控制面字段剥离 (`control-plane.js`)**：
  严格剥离订阅自带的特权控制键（如 `external-controller`、`secret`、`allow-lan`、`tun` 等），防止订阅接管本地运行环境。
- **远程配置降级 (`remote-config.js`)**：
  服务端接收到 `?config=<URL>` 时，基于 `field-registry.js` 中的 `trust: 'any'` 白名单进行收敛过滤，剥离本地读写字段（`include`、`output`）及特权 DNS 控制面字段；内联订阅内容（`subscriptions[].uri`）只放行解析器注册表中真实存在的节点协议 scheme，图标类字段只放行 `https` 公网地址（图标由**客户端**加载，指向内网即客户端侧探测通道）。
- **节点资产闭包 (`pipeline/ingestion/`)**：
  订阅自带的 `hosts` / `nameserver-policy` / `fake-ip-filter` 只继承「指向自身节点域名」的条目，且只允许向下（子域）与比 TLD 更窄的向上通配（`+.example.com`）；单 label 泛域名（`+.com`）在任何路径上都会被拒绝。
- **节点解析器归属决议**：各订阅的 `proxy-server-nameserver` 先登记为「节点域名 → 该订阅专属解析器」候选（订阅身份用 URL SHA256 短哈希，不用显示 tag），全部收集完成后再做一次全局决议；同域名同解析器集合去重合并，只要出现不同集合就整体退出映射、回退默认 DNS，不做 union、不按遍历顺序择一，输出域名排序保证订阅顺序无关。同源、同解析器集合、且后缀下无冲突域名的多个节点域名会折叠为一条 `.suffix` 通配键（覆盖任意层级子域、不含裸域），优先取最具体的后缀；跨订阅、后缀下存在冲突域名、仅单域名、或后缀属于多租户公共托管域（`github.io` / `workers.dev` 等，见 data 层 `MULTI_TENANT_SUFFIXES`）时保留逐域名精确键——折叠落在平台级后缀上会把同平台未申报解析器的其他租户节点域名一并捕获给本订阅的解析器。
- **节点域名映射的原生实现 (`strategy/dns.js`)**：映射结果写入内核原生 `dns.proxy-server-nameserver-policy`（v1.19.21 起），`respect-rules` 保持 `true`，通用 `proxy-server-nameserver` 保持出厂纯 IP 默认值（满足 v1.19.13 起的非空硬校验），因此不同订阅的解析器不会互相解析对方的节点域名。节点域名由内核直连解析，不依赖代理规则，无需 `#RULES` 之类的出口标记；`system` / `dhcp://` 等特殊条目只影响各自解析链，不再阻断映射。
- **DNS 安全配置沙箱 (`dns-sanitizer.js`)**：
  强制引导 DNS 采用纯 IP 地址以避免解析死锁；剥离 DoH 中的危险修饰符；默认强制 DNS 监听本地回环地址（`127.0.0.1`）。

已知边界（不是缺陷，但需要知道）：
- **节点字段不做地理/私网校验**：`proxies[].server` 可以是 `127.0.0.1` 或内网地址（局域网代理是合法用法）。本工具只**生成**配置，不主动连接节点；真正发起连接的是内核，因此这属于「订阅使用者自己的选择」，不是服务端 SSRF。
- **`res.type === 'opaqueredirect'` 在 Node 下不出现**：重定向判定只看状态码（浏览器 no-cors 才产生 opaqueredirect）。

### 5. 内存 SWR 缓存与请求合并 (`src/pipeline/engine.js` & `src/io/cache.js`)
为了减轻高频请求对订阅上游的压力：

**请求命中顺序（两层缓存）**：

```text
请求 → L2 产物快照（键为内容输入，不含请求 Host）
       ├─ Fresh  → 叠加交付视图 → 返回
       ├─ Stale  → 叠加交付视图返回旧产物 + 后台 revalidate
       └─ Miss
            → L1 原始订阅快照（键为订阅 URL，跨请求共享）
                 ├─ 新鲜期 → 组装内容 → 写 L2 → 叠加交付视图 → 返回
                 └─ 过期   → 回源拉取 → 写 L1 → 清洗/组装 → 写 L2 → 叠加交付视图 → 返回
```

**内容层 / 交付层分离**：
- **内容层**（构建 + L2 缓存）：订阅内容、节点清洗、策略组、DNS 拓扑等与请求无关的输入，按内容配置生成缓存键；同一份内容对所有 Host 只构建一次。
- **交付层**（`src/strategy/delivery-overlay.js`，每请求执行）：把请求 `Host` 派生的订阅服务域名直连规则 / fake-ip-filter 叠加到内容产物副本上；命中旧缓存但后端当前回源异常时，再叠加降级提示节点。叠加只修改克隆副本，绝不写回缓存。
- **收益**：定时刷新（无请求 Host）与客户端请求收敛到同一个 L2 键，不再是两套缓存；客户端命中旧条目时也能通过响应头与交付视图看到当前降级状态。

**SWR 状态流转**：

```text
Fresh ──(age > cacheTtl)──> Stale ──(后台重建成功)──> Fresh
  └─ 含失败/终态订阅的产物记为 Degraded：新鲜期 ≤ 60s，到期转 Stale 触发重试
```

- **SWR 状态流转**：
  - **Fresh**：在缓存有效期内，直接返回内存快照；
  - **Degraded**：本次结果含失败/终态失效订阅但仍有可用节点时照常发布，并标记 `degraded`；其 Fresh 窗口强制收紧到 60s，避免部分失败结果被长时间冻结，到期后转入 Stale 并触发后台重试；
  - **Stale**：超出新鲜期但在陈旧容忍期内，立即下发旧快照，后台异步触发重新构建；
  - **Miss**：无缓存，同步执行构建。
- **两层缓存（原始快照与产物快照）**：
  - **L1 原始订阅快照**（`io/fetcher.js` 的 `subStaleCache`）：键为订阅 URL，保存最近一次成功拉取的原始内容，与客户端 Host / `subDomain` 无关，因此在任意缓存键之间共享。新鲜期复用 `cacheTtl`，`forceRefresh` 与 `noCache` 均绕过；命中后不回写时间戳，避免新鲜期被无限续期。
  - **L2 产物快照**（`io/cache.js` 的 `profileCache`）：键为 `getCacheKey(...)`（只含内容输入，**不含**请求 Host / `subDomain`），保存组装后的、Host 无关的完整配置。
  - **启动预热**只跑 `fetchOnly`：仅拉取并写入 L1，跳过节点清洗、策略组组装与 L2 发布（预热阶段没有真实请求，不生成交付视图）。
  - 请求侧先查 L2；L2 Miss 时若 L1 仍在新鲜期则免回源，直接组装内容并写入 L2；最后统一在渲染期叠加本次请求的交付视图。
  - **交付视图不缓存**：Host 直连规则 / fake-ip-filter / 降级提示都在 `renderDelivery` 中按请求计算，因此同一份 L2 产物可服务任意 Host。
- **多订阅健康判定与发布门控**：
  - 仅当 `usableSubCount > 0`（至少一条订阅 ok/stale）时写入 Profile 缓存；
  - 仅当「可用订阅为 0 且所有已评估订阅均终态失效（401 / 到期 / 流量耗尽）」时淘汰旧 Profile 快照，单条订阅失效不再拖垮多订阅缓存；
  - **单一时钟**：Profile 快照的失效时刻取 `cacheStaleMaxAge` 与「所有 stale 输入 LKG 到期时刻（lastSuccessAt + fetchStaleTtl）」的最小值；输入到期后快照立即转为 Miss 并触发重建，避免快照比输入活得更久。
- **单订阅失败退避（两级）**：
  - **瞬时失败**（超时 / 连接重置 / 5xx / DNS 抖动）：按 30s → 60s → 2m → 4m → 8m（上限 10m）独立退避；退避期内优先复用其旧缓存，无旧缓存则快速失败，不再拖慢整轮构建。
  - **终态失效**（401 / 到期 / 流量耗尽 / 旧缓存失效）：不参与分钟级重试，直接进入 6h → 12h → 24h（封顶，叠加 ±20% 抖动）长冷却；冷却期内不发起回源，`?refresh=1` 仍可绕过以主动探测恢复，成功后清除状态。
  - SWR 后台 revalidate 与启动预热、定时刷新同属后台刷新，同样遵守两级退避；仅用户显式强制刷新（`?refresh=1`）绕过退避。
  - **弹性策略上下文（Resilience Context）隔离**：流水线通过 `ResilienceContext` 抽象解耦常驻服务与一次性运行。常驻服务（`ResidentResilienceContext`）持久维护进程级内存状态，参与两级退避、L1 快照复用、容灾旧缓存兜底与 SWR 状态机；一次性进程（`StatelessResilienceContext` / CLI）纯无状态，不读取、不写入退避表与快照缓存，不触发 SWR 后台刷新，失败只报告真实原因（如「拉取失败（DNS 解析失败）」），不展示只对常驻进程有意义的退避倒计时与容灾决策日志。SDK 调用方可通过顶层门面导出的 `createStatelessResilienceContext()` 显式选择一次性语义；不传 `resilience` 即默认常驻态。
- **Single-Flight 并发合并**：
  并发发起的相同缓存键请求会共享同一个构建 Promise，避免瞬时并发导致重复拉取上游。
- **监控可见性**：
  `/healthz` 的 `subscriptions` 聚合输出 `degraded` / `usableSubCount` / `failedSubCount` / `staleSubCount`，不暴露逐条订阅 URL 与上游错误细节。
  订阅响应头额外透出 `X-Degraded`（`1` 表示仍有可用节点但存在失败订阅）、`X-Failed-Subs` / `X-Stale-Subs`（URL 编码的订阅标签，逗号分隔）；这些状态按请求实时计算，即使命中的是早先构建的健康缓存也能反映当前回源状况。

---

## 五、 配置系统与外挂机制

配置系统支持单文件 `config.yaml` 或基于 `include` 的多片段挂载：

```yaml
# 主配置示例
logLevel: "info"
outputMode: "config"

# 通用片段挂载 (共用同一份 Schema)
include:
  - "./fragments/subscriptions.yaml"
  - "./fragments/rules.yaml"
```

1. **展开时机**：
   在 CLI 或 Server 读取配置的最前置阶段完成 `include` 递归展开，确保片段中包含的基础参数（如 `subscriptions`、`logLevel`）能够尽早生效。
2. **合并规则**：
   - 基础标量：主文件优先覆盖片段，靠后片段优先覆盖靠前片段；
   - 数组类型：并集去重（保持出现顺序）；
   - 相对路径：一律以**引用该片段的文件所在目录**为基准，避免跨目录执行失效。
3. **安全限制**：
   `include` 在远程 `?config=` 模式下被强制剥离，禁止远程请求读取本地文件系统。

---

## 六、 当前系统局限性与设计边界 (Known Limitations)

为了保持技术评估的客观性，以下为系统当前版本明确存在的局限与待攻坚点：

1. **SSRF 的 DNS Rebinding (TOCTOU) 风险（直连已闭环，代理模式保留）**：
   直连模式已通过 `src/io/pinned-agent.js` 在 undici 建连阶段（`connect.lookup`）完成同一次解析内的地址校验并固定已校验 IP，消除请求前校验与建连解析之间的窗口；代理模式因目标域名由代理侧解析，本机无法固定 IP，残余风险需由代理侧 ACL 兜底（见 `src/io/ssrf.js` 文件头）。
2. **宿主适配层较为简陋**：
   当前 `targets/` 仅提供了最基础的 CLI 与轻量 HTTP 服务端，对于更广泛的集成场景（如 Serverless / 边缘 Worker / 复杂进程守护）尚未形成标准化的适配接口。

> [!NOTE]
> 原“策略组拓扑与装配逻辑双硬编码耦合”已在 Milestone 3 落地（引入 `groups` 声明式 DSL 引擎与 `data/catalog` SSOT + `catalog.js` 投影驱动）；安全进阶防御项（直连建连期 IP Pinning）亦已闭环。组身份已在 `data/catalog/identity.js` 完成内部键化，未排期的候选改进（schema 收敛等）按长期演进处理。

---

## 七、 日志与终端输出文案规范 (Log Semantics)

日志级别由 logger 标签（`[IO:WARN]` 等）承担，emoji 只表达「事件域」，不重复表达级别。面向用户与运维的日志、诊断摘要统一遵循本规范，新增文案须先对照本表取值，禁止为同一语义另造图标或另造说法。

> 代码侧的状态词、图标与固定句式统一由 `src/core/log-copy.js` 提供；新增或修改日志措辞时，必须同步该词表与本节的图标表、术语表。

### 1. 图标语义表（一义一图）

| 图标 | 唯一语义 | 典型场景 |
|---|---|---|
| 🚀 | 启动 / 开始 | 版本横幅、服务就绪、流水线开始 |
| ✅ | 成功 / 通过 | 诊断通过、节点清洗完成 |
| 🎉 | 产物交付完成 | 配置文件、审计报告落盘 |
| ✨ | 后台任务完成（无产物） | 订阅快照预热完成 |
| ❌ | 失败 | 构建异常、失败订阅源 |
| ⚠️ | 降级 / 异常已处理 | 缓存兜底、命中降级缓存、破环告警 |
| 🚨 | 高危安全告警 | 非回环监听且未配置 authToken |
| 🛑 | 终态 / 拒绝 / 停止 | 订阅终态失效、拒绝未授权访问、停机 |
| ⏸️ | 已禁用 | 订阅配置禁用，跳过回源 |
| ⏭️ | 跳过（未参与） | 空池导致规则按设计跳过 |
| ⏳ | 等待 / 退避 / 共享 | 失败退避、SWR 退避、单飞共享、刷新冷却 |
| 🔄 | 重试 / 回源 / 刷新 | 强制刷新、回源重试、后台异步更新 |
| 🔥 | 预热 | 服务启动预热 |
| ⚡ | 复用（缓存与快照） | 命中 L2 缓存、复用 L1 快照 |
| 📡 | 订阅源汇总 | 来源解析汇总树 |
| 📦 | 分组 / 池成员汇入 | 策略组与节点池分桶 |
| 🗑️ | 丢弃 / 剔除 | 阻断、说明过滤、去重、孤儿清理、空组剪枝 |
| ✂️ | 拓扑破环 | 剪断循环依赖边 |
| 🛡️ | 安全与交付契约 | 越权剥离、兜底拒绝、DNS 净化、控制面重置 |
| 📊 | 看板 / 统计 | 状态看板、清洗统计概览 |
| 📐 | 装配汇总 | 拓扑装配完成树 |
| 🌏 | 地区拓扑 | 区域组数量 |
| 🎯 | 分流服务 | 规则组与规则数量 |
| 📌 | 单节点 / URI | URI 摄入与节点识别 |
| 📄 | 本地文件读取 | 订阅文件、配置文件 |
| 🌐 | 网络 / 客户端 | 远程拉取、TUN 接管、订阅请求、客户端信息 |
| 📤 | 响应交付完成 | HTTP 订阅请求完成（状态码 · 耗时 · X-Cache） |
| 🔌 | 本地代理 | 拉取代理就绪 |
| 🔍 | 客户端诊断 | 客户端 IP / UA（debug） |
| 🔤 | 简繁转换 | 简繁输出模式 |
| 💾 | 落盘 | 审计报告另存 |
| 🧪 | 诊断模式 | `--dry-run` / `--explain` |
| 🧬 | 裂变增殖 | IP 裂变统计 |
| 👋 | 关闭完成 | 服务安全关闭 |
| ⏰ | 定时任务 | 后台轮询与定时触达 |
| 🫙 | 为空 | 空节点池 |
| ❓ | 未识别 | 未识别地区、未知字段 |
| ↩️ | 排除 | 已失效订阅不计入流量聚合 |

### 2. 术语表（一个概念只留一个词）

| 概念 | 唯一用词 | 禁止写法 |
|---|---|---|
| 真实发起上游请求 | 回源 | 重新拉取、再次拉取 |
| 缓存分层（两层） | L1 原始订阅快照 / L2 组装产物快照 | 原始缓存、产物缓存 |
| 命中 L1 原始订阅快照 | 复用快照 | 快照复用、命中快照、免回源 |
| 命中 L2 组装产物 | 命中缓存 | 命中内存缓存、命中文档缓存 |
| 回源失败后回退旧数据 | 缓存兜底 | 容灾兜底、降级缓存（并列使用） |
| 当前响应非最新数据 | 降级 | 陈旧、兜底（与缓存兜底混用） |
| 失败后暂停回源 | 退避 | 暂缓拉取、跳过拉取 |
| 退避期内主动不发起请求 | 退避跳过 | 拉取失败、拉取异常（用于退避跳过时） |
| 终态订阅的长周期冷却 | 长冷却 | 终态退避、长时间退避 |
| 订阅级旧快照（回源失败回退或退避复用） | 缓存兜底 | 容灾缓存、上次成功数据 |
| L2 组装产物在 SWR 窗口内 | 命中陈旧缓存（须标注 L2 组装产物） | 陈旧缓存兜底、缓存兜底（用于 L2 时） |
| 本地文件作为数据来源 | 本地文件 | 本地缓存、本地订阅 |
| 不可恢复的订阅状态 | 终态失效 | 失效、失败（混用） |
| 配置层面关闭 | 已禁用 | 已停用（该词仅指过期截断） |

### 3. 句式与标点

- 结构统一为 `<图标> <对象>：<结果>（细节）`，树形层级使用 `├──` / `└──`。
- 中文文案统一使用全角冒号 `：` 与全角括号 `（）`；并列细节统一用 ` · ` 分隔，禁止 `|` 与 `,` 混用。
- 方括号只用于对象标识（订阅 tag、节点名、组名、缓存键、动作类别）；模块名不再写进文案，由 logger tag 承担。
- 订阅汇总树每行必须显式标注 `来源：回源 / 复用快照 / 缓存兜底 / 退避跳过 / 本地文件 / URI 节点 / 直连节点`，图标与来源一致；L1 订阅快照、L2 组装产物、订阅级容灾快照三个概念不得合并表述。
- 请求访问日志成对出现：`🌐 收到订阅请求 #NNNN：<方法> <路径>` 与 `📤 请求完成 #NNNN：<状态码> · <耗时> · X-Cache=<值>`；序号仅用于并发请求配对，不参与任何业务或缓存逻辑。鉴权通过后才输出请求行，未授权请求只保留一条 `🛑 拒绝未授权访问` 日志；失败请求的结束行降为 `debug`，避免与已记录的错误原因重复。

### 4. 级别规则

- emoji 不承担级别，`debug` 禁止使用 ⚠️ / ❌ / 🛑 / 🚨。
- 同一事件只输出一次；`warn` 仅用于「已自动处理但用户需知晓」的降级与告警。
- 阶段结论跨入口保持同名：多订阅与直连节点共用「订阅源解析完成」标题。
- 一次性构建（CLI `StatelessResilienceContext`）不得出现「退避 / 剩余 / 第 N 次失败」明细：退避状态只对存在后续请求的常驻进程有意义，一次性进程无法兑现，展示即为失真；同理不得输出「兜底被拒绝」等容灾旧缓存决策日志（一次性进程没有旧缓存可兜底）。
- 安全审计类日志（控制面沙箱、DNS 净化沙箱、交付契约、远程配置）按「来源 + 同一组审计结果」独立计数：首次 `warn` 使用「首次发现并已实际剥离」，之后降为 `debug` 的「重复检测（第 N 次 · 相同 M 项，本次仍已实际剥离）」；去重只影响日志级别，不得跳过真实检查与字段剥离。不同订阅之间不得共享去重条目。
- 节点解析器冲突日志按域名计数：首次 `warn` 明确「本次不写入该域名映射（回退默认 DNS）」，重复降为 `debug` 并保留次数；只输出域名与订阅数量，不得输出订阅 URL、解析器地址或 token。去重同样只影响日志级别，冲突域名每次构建都不写入映射。
