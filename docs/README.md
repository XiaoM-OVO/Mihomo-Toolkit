# 文档索引

## 仍然生效的契约（根目录，路径保持稳定）

| 文档 | 内容 |
| :--- | :--- |
| [README.md](../README.md) | 项目概览、架构分层、快速开始 |
| [CONFIGURATION.md](../CONFIGURATION.md) | 用户配置契约（字段、语义、默认值） |
| [DEFAULTS.md](../DEFAULTS.md) | 默认产物基线（规模、59 条展开顺序、变更规则） |
| [ARCHITECTURE.md](../ARCHITECTURE.md) | 分层架构与依赖规则 |
| [NAMING_GRAMMAR.md](../NAMING_GRAMMAR.md) | 节点命名结构形态、识别顺序、裁决规则与已知边界 |
| [ROADMAP.md](../ROADMAP.md) | 当前状态、里程碑与候选改进 |
| [CHANGELOG.md](../CHANGELOG.md) | v4 版本变更记录与两条版本线定位 |

## 记录与明细（docs/）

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

## 约定

- 根目录只放**仍然生效的契约**；过程记录、被否决的方案、一次性的外部评审建议一律放 `docs/`。
- 新增文档前先判断属于「契约」还是「记录」：契约进根目录，记录进 `docs/`，不要让记录回流。
- `ROADMAP.md` 只保留前瞻与规格；实施记录写完后移入 `docs/history/`，主线只留链接。
