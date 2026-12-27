<div align="center">

# 🛠️ Mihomo-Toolkit

**一套为 Mihomo 内核生态设计的自动化节点清洗与动态策略组构建工具**

[![License](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Mihomo](https://img.shields.io/badge/Core-Mihomo-orange)](https://github.com/MetaCubeX/mihomo)
[![Version](https://img.shields.io/badge/Version-v4.0.0-blue)](https://github.com/XiaoM-OVO/Mihomo-Toolkit/releases)
[![CI](https://github.com/XiaoM-OVO/Mihomo-Toolkit/actions/workflows/ci.yml/badge.svg)](https://github.com/XiaoM-OVO/Mihomo-Toolkit/actions/workflows/ci.yml)

> 📦 **内核要求**：Mihomo **≥ v1.19.21**（节点域名专属 DNS 映射依赖 `dns.proxy-server-nameserver-policy`，推荐最新稳定版）。

</div>

---

## ✨ 核心特性

- 🧹 **节点特征清洗**：基于底层物理网络特征指纹（Fingerprint）去重，剔除引流广告，提取倍率、线路与落地城市，多订阅来源打标。
- 🌍 **动态大区折叠**：热门地区自动独立建组测速，小众冷门节点动态折叠归入大洲组，避免数十个单节点策略组刷屏。
- 🔀 **开箱即用分流**：内置 AI 助手、流媒体、游戏平台、社交与学术等丰富分流规则。
- 🗡️ **DAG 级联空组剪枝**：基于有向无环图深度遍历，节点为空的策略组自动级联淘汰，关联分流规则自动级联注销，防范内核空策略组报错与黑洞路由风险。
- 📊 **彩色状态看板**：提取订阅头流量与到期时间，合成双列网格虚拟信息节点，面板内直观展示剩余流量、到期预警与重置倒计时。
- 🛡️ **安全与容灾防护**：SSRF 纵深拦截、交付契约白名单、DNS 净化沙箱与 INV 不变式自检；内置 Stale 容灾兜底缓存（网络抖动时平滑复用上次成功数据）。
- 🔤 **简繁中文四路同步**：繁体节点名全链路自动识别，节点名、策略组名、组内引用、路由规则四路简繁严格统一。

---

## 🎯 三大交付形态

通过 `-m, --mode` 参数或配置项 `outputMode` 自由切换：

| 交付模式 (`-m`) | 输出交付物 | 核心契约与行为 | 典型场景 |
| :--- | :--- | :--- | :--- |
| **`config`**<br>*(默认全量交付)* | **完整即用型 Mihomo 配置** | 全链路流水线：洗节点 ➔ 状态看板 ➔ 策略组拓扑 ➔ 分流规则 ➔ 内核优化。自动执行节点专属 DNS 资产依赖保活，宿主控制面保持纯净。 | 直接提供给内核、软路由或客户端使用。 |
| **`nodes`** | **纯净清洗节点列表** | 契约明确规范：**仅交付清洗后的 `{ proxies: [...] }` 列表**，不输出任何策略组或外围规则。 | 节点池二次加工、作为其他工具的节点源。 |
| **`report`** | **健康审计与统计报告 (JSON)** | 输出结构化审计统计（总数、有效保留数、去重数、广告拦截数、未知地区数）与健康元数据。 | CI/CD 自动化质检、订阅节点健康度监控。 |

---

## 🚀 快速开始

### 1. 终端命令行 (CLI)

```bash
git clone https://github.com/XiaoM-OVO/Mihomo-Toolkit.git && cd Mihomo-Toolkit
npm install
```

```bash
# 按 config.yaml 中的订阅清单生成完整分流配置
npm run build

# 纯节点提纯模式（导出干净的节点列表）
./m-tk -c config.yaml -m nodes -o nodes.yaml

# 排查「配了不生效 / 被剪了不知道」——只读激活摘要（不落盘）
./m-tk --explain -c config.yaml
```

> 📖 全部参数、`list` 子命令与 `--explain` / `--json` 输出契约见 **[CLI 命令行手册](docs/cli.md)**。

### 2. 常驻 HTTP 订阅服务

```bash
cp config.example.yaml config.yaml
docker compose up -d          # 一键启动，客户端订阅 http://127.0.0.1:3000/sub
```

> 📖 部署方式（Docker / Node.js）、鉴权与安全姿态、资源配额、缓存容灾见 **[订阅服务手册](docs/service.md)**。

### 3. 客户端无缝集成

**Clash Verge Rev** 按设备条件二选一（两者输出规格一致）：

1. **本地订阅方式（推荐）**：启动 `npm start` 常驻服务，订阅链接填 `http://127.0.0.1:3000/sub`，当做普通远程订阅使用。
2. **计划任务直写配置**：`config.yaml` 的 `output` 指向 Verge 的 profiles 目录，系统计划任务定时执行 `npm run build` 自动写入。

### 4. 自包含单文件脚本（免部署）

无需 Node.js 环境与 `npm install`：打开脚本链接复制全文（或使用 raw 链接），粘贴进客户端的「覆写 / 扩展脚本 / 节点操作」入口即可生效。三个脚本都是零依赖、独立自包含的 3.x 快照，与 `src/` 流水线并行维护、互不依赖。

| 脚本 | 适用场景 | 核心职责 |
| :--- | :--- | :--- |
| [standalone/src/mihomo-toolkit.js](standalone/src/mihomo-toolkit.js) | Mihomo 系客户端（Clash Verge Rev / FlClash 等）的扩展脚本 | 清洗、智能分流、策略组拓扑与图标组装的完整一体化交付 |
| [standalone/src/pure-nodes.js](standalone/src/pure-nodes.js) | Sub-Store / Surge / Loon / 浏览器等任意 JS 运行环境 | 纯节点处理：过滤、物理去重、重命名与多维排序 |
| [standalone/substore/sub-info.js](standalone/substore/sub-info.js) | Sub-Store「节点操作 → 脚本操作」 | 订阅流量与到期信息节点的提取、计算与置顶 |

> 定位说明与各脚本的完整配置项，请参阅 [谱系与取代边界](docs/history/v4-boundary.md)；这些脚本不参与 `src/` 的分层校验与单元测试，由 `npm run verify:standalone` 保证「语法可解析、无相对路径依赖」两条底线，属于冻结维护的独立资产。

---

## ⚙️ 配置速览

系统采用**完全扁平化设计**，核心参数均在根级声明。完整带注释模板见 [`config.example.yaml`](config.example.yaml)，15 大分类、100+ 参数的逐项语义见 **[📘 配置全景字典 (CONFIGURATION.md)](docs/CONFIGURATION.md)**。

```yaml
# 订阅清单（支持多订阅并发聚合）
subscriptions:
  - url: "https://example.com/sub1"
    tag: "订阅A"
  - url: "https://example.com/sub2"
    tag: "订阅B"

# 交付形态与输出
outputMode: "config"            # config (完整配置) | nodes (纯节点) | report (审计报告)
output: "./dist/config.yaml"

# 节点清洗与重命名
enableDedupe: true               # 底层物理指纹去重
enableNodeRename: false          # 节点重命名开关（false=原样保留名字，地区识别照常）
removeInfoNodes: true            # 剔除订阅原生流量假节点

# 分流表：顺序即优先级，表里没有的分类不会建组
routing:
  - preset: ai                   # 独立 ChatGPT / Claude / Gemini 策略组
  - preset: streaming            # 独立 Netflix / YouTube / Disney+ 策略组
  - preset: game                 # 独立游戏平台策略组
  - preset: domestic
  - preset: final

# 内核优化
overwriteDns: true               # 注入 Fake-IP / DoH 防泄漏 DNS
overwriteTun: true               # 注入 TUN 虚拟网卡配置
```

> 示例中的未注释项是**推荐取值**，不等于字段默认值；字段默认值以 [CONFIGURATION.md](docs/CONFIGURATION.md) 与 `src/data/field-registry.js` 为准。

---

## 🔐 安全模型

本工具遵循「最小特权」原则，将本地配置（可信）与订阅源、远程 `?config=`（不可信）分级管控：交付契约白名单、控制面净化与资产闭包、DNS 净化与 INV 不变式自检、SSRF 纵深拦截、多租户隔离与 `/manage` 会话脱敏。完整信任分级与防护机制见 **[安全模型手册](docs/security.md)**，威胁模型推演见 [ARCHITECTURE.md](docs/ARCHITECTURE.md)。

---

## 🏗️ 架构与演进

采用洋葱分层（自顶向下）：`src/targets/` → `src/pipeline/` → `src/strategy/` → `src/core/` → `src/io/` → `src/config/` → `src/data/` → `src/infra/`。高频纯计算与底层 I/O 副作用严格隔离，全仓 115 个源文件的物理映射、调用拓扑与算法机理见 [ARCHITECTURE.md](docs/ARCHITECTURE.md)；里程碑与后续规划见 [ROADMAP.md](docs/ROADMAP.md)，历史决策与实施记录见 [docs/ 索引](docs/README.md)。

```mermaid
flowchart LR
    sub["订阅源<br/>远程 · 本地 · 内联 URI"] --> fetch["拉取与容灾<br/>重试 · Stale 兜底"]
    fetch --> clean["节点清洗<br/>指纹去重 · 广告拦截"]
    clean --> dash["看板合成<br/>流量 · 到期预警"]
    clean --> topo["策略编排<br/>动态大区 · DAG 剪枝"]
    dash --> out{"交付形态"}
    topo --> out
    out --> c["config"]
    out --> n["nodes"]
    out --> r["report"]
```

---

## 📚 文档索引

| 文档 | 内容 |
| :--- | :--- |
| [CONFIGURATION.md](docs/CONFIGURATION.md) | 配置全景字典：15 大分类、100+ 参数逐项语义与默认值 |
| [docs/cli.md](docs/cli.md) | CLI 命令行手册：全部参数、`list` 子命令、JSON 输出契约 |
| [docs/service.md](docs/service.md) | HTTP 订阅服务手册：部署、鉴权、安全姿态、配额、缓存、多租户 |
| [docs/MULTI_TENANT.md](docs/MULTI_TENANT.md) | 多租户与自助配置：profile 隔离、字段 scope、账号登记表与分阶段落地 |
| [docs/security.md](docs/security.md) | 安全模型手册：信任分级与五大防护机制 |
| [docs/faq.md](docs/faq.md) | 常见问题：改名、容灾 403/502、顶层字段剥离、鉴权 403、客户端接入 |
| [ARCHITECTURE.md](docs/ARCHITECTURE.md) | 分层架构、调用拓扑、缓存状态机与威胁模型 |
| [DEFAULTS.md](docs/DEFAULTS.md) | 默认产物基线（规模、展开顺序、变更规则） |
| [NAMING_GRAMMAR.md](docs/NAMING_GRAMMAR.md) | 节点命名结构形态、识别顺序、裁决规则与已知边界 |
| [CHANGELOG.md](CHANGELOG.md) / [ROADMAP.md](docs/ROADMAP.md) | 变更记录 / 后续规划 |
| [docs/README.md](docs/README.md) | 历史决策与实施记录索引 |

---

## 📜 鸣谢与声明

### 🙏 鸣谢

- 基础内核：[Mihomo](https://github.com/MetaCubeX/mihomo)
- 规则集：[meta-rules-dat](https://github.com/MetaCubeX/meta-rules-dat) & [anti-AD](https://github.com/privacy-protection-tools/anti-AD)
- 图标库：[Orz-3/mini](https://github.com/Orz-3/mini) & [Koolson/Qure](https://github.com/Koolson/Qure) & [lige47/lige_icon](https://github.com/lige47/lige_icon)
- 简繁转换：[opencc-js](https://github.com/nk2028/opencc-js)
- **AI 辅助**：架构设计与实现过程中使用 AI 编程助手参与编码、审查与文档整理。

### ⚠️ 免责声明

1. 本项目提供的代码、脚本与配置仅供**个人进行计算机网络调试、路由规则学习与研究网络连通性架构**使用。
2. 请严格遵守您所在国家及地区的法律法规，**严禁将本项目用于任何非法或违反当地法律的用途**。
3. 因使用本项目所产生的任何直接或间接后果，**均由使用者本人自行承担**。作者及贡献者不承担任何技术或法律连带责任。
4. 本项目仅为代码工具，**不提供任何形式的代理服务**，也不涉及任何网络节点的售卖、分发与推广。

### 📄 开源协议

本项目基于 [MIT License](LICENSE) 许可协议开源。
