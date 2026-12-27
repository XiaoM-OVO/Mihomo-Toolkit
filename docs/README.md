# 文档索引

根目录只保留 [README.md](../README.md)（项目入口）与 [CHANGELOG.md](../CHANGELOG.md)（变更记录），其余文档全部收敛在本目录。

## 契约与手册

| 文档 | 内容 |
| :--- | :--- |
| [CONFIGURATION.md](CONFIGURATION.md) | 用户配置契约（15 大分类、100+ 字段、语义、默认值） |
| [DEFAULTS.md](DEFAULTS.md) | 默认产物基线（规模、59 条展开顺序、变更规则） |
| [ARCHITECTURE.md](ARCHITECTURE.md) | 分层架构与依赖规则 |
| [NAMING_GRAMMAR.md](NAMING_GRAMMAR.md) | 节点命名结构形态、识别顺序、裁决规则与已知边界 |
| [ROADMAP.md](ROADMAP.md) | 当前状态、里程碑与候选改进 |
| [cli.md](cli.md) | CLI 命令行手册：全部参数、常用范例、`list` / `--explain` JSON 输出契约、`--dry-run` 诊断模式、`user` 账号管理 |
| [service.md](service.md) | HTTP 订阅服务手册：Docker / Node.js 部署、鉴权与安全姿态、多租户隔离、接入选型、资源配额、缓存容灾 |
| [security.md](security.md) | 安全模型手册：信任分级与七大核心防护机制 |
| [faq.md](faq.md) | 常见问题：两线关系、保留原名、容灾 403/502、顶层字段剥离、鉴权 403、客户端接入 |

## 多租户与自助配置（Phase 1 与 Phase 2 均已落地）

| 文档 | 内容 |
| :--- | :--- |
| [MULTI_TENANT.md](MULTI_TENANT.md) | 多租户与自助配置设计：多 token→多 profile、字段 scope 分层、`/manage` 会话/保存/预览与备份审计契约（Phase 1 / 2 已实施；Phase 3 可选） |

## 记录与明细（history/）

| 文档 | 内容 |
| :--- | :--- |
| [history/milestones-v2-alpha-beta.md](history/milestones-v2-alpha-beta.md) | M1 / M2 完成记录（v2.0-Alpha / Beta），逐条验收明细 |
| [history/m3-early-completions.md](history/m3-early-completions.md) | M3 前期完成条目（Phase A / B 批次 1–4），含已作废写法 |
| [history/m3-spec.md](history/m3-spec.md) | M3.B 已闭环规格（10.1–10.9）与默认值审查结论 |
| [history/m3b-implementation.md](history/m3b-implementation.md) | M3.B 实施记录（10.10–10.19），含否决方案与选型依据 |
| [history/implementation-convergence.md](history/implementation-convergence.md) | 实现路径收敛记录（6 项已闭环） |
| [history/v4-boundary.md](history/v4-boundary.md) | v4 统一内核的取代边界与命名谱系 |
| [history/debt-resolved.md](history/debt-resolved.md) | 47 项技术债务与坏味道治理归档（全部闭环） |
| [history/changelog-legacy.md](history/changelog-legacy.md) | v1 – v3.x 逐次更新记录归档（不再维护） |
| [history/multi-tenant-phase1.md](history/multi-tenant-phase1.md) | 多租户 Phase 1 实施记录（scope 分层、registry/CLI、运行时隔离、配额与测试） |
| [history/multi-tenant-phase2.md](history/multi-tenant-phase2.md) | 多租户 Phase 2 实施记录（`/manage` 会话与自助表单、预览、审计备份与测试） |

## 约定

- 仍然生效的契约与使用手册放 `docs/`；过程记录、被否决的方案、一次性的外部评审建议放 `docs/history/`，不要让记录回流。
- `ROADMAP.md` 只保留前瞻与规格；实施记录写完后移入 `docs/history/`，主线只留链接。
