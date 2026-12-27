# CLI 命令行手册

终端命令行入口适合本地快速转换、计划任务或 CI/CD 自动化流水线。克隆仓库后即可直接运行：

```bash
git clone https://github.com/XiaoM-OVO/Mihomo-Toolkit.git && cd Mihomo-Toolkit
npm install
```

> `./m-tk` 是仓库根目录的启动脚本（Windows 下自动匹配同目录的 `m-tk.cmd`），无需全局安装即可使用；下文所有命令均以其为入口。

## 命令行参数速查

```text
Usage: ./m-tk [options]
       ./m-tk list <domain> [--json]
       ./m-tk --explain [-c config.yaml] [--json]
       ./m-tk user <list|add|rotate|revoke|disable|enable> [id] [options]

Commands:
  list <domain>        只读列出当前配置下可引用的对象（域: refs | presets | macros | pools | services；refs 可简写为 groups）
  user <action>        多租户账号管理：维护 PROFILES_DIR/registry.yaml（list | add | rotate | revoke | disable | enable）

Options:
  -V, --version        输出版本号
  -o, --out <path>     输出文件路径 (默认: config.yaml / nodes.yaml / report.json)
  -m, --mode <mode>    交付输出模式: "config" (默认), "nodes" (纯节点), 或 "report" (审计报告)
  -c, --config <path>  指定自定义 YAML/JSON 配置文件
  -r, --report <path>  在生成配置的同时，顺手将审计报告另存为指定 JSON 文件
  --dry-run            诊断模式：完整校验配置语法、订阅连通性与 DNS 不变式，绝不落盘；全订阅不可用或不变式违规时退出码 1（可接入 CI）
  --explain            只读激活摘要：输出组 / 规则 / 池的「激活 / 跳过 / 剪枝 / 为空」及原因，不落盘；只呈现结论，不因订阅不可用失败关闭
  --json               与 --explain 配合：以 JSON 输出摘要（固定契约，可用于回归基线）
  --prod               生产环境模式 (开启严格安全锁，强制禁止敏感凭据明文打印)
  --debug              开启详细调试日志 (展示 fetch 过程及中间状态)
  -s, --silent         关闭全部日志输出
  --log-level <level>  显式日志级别: silent | error | warn | info | debug
  -h, --help           显示帮助信息

List options:
  --json               以 JSON 输出 list 结果，便于脚本消费
  -c, --config <path>  同主命令；refs / pools / services 按该配置投影

User options ( /manage 的 CLI 替代入口，直接维护账号登记表 ):
  --profiles-dir <dir>       账号数据目录（默认 PROFILES_DIR 或 ./data）；add / list / rotate / revoke / disable / enable 均支持
  --role <role>              add 时指定角色：admin | user（默认 user）
  --name <name>              add 时指定显示名（默认同 id）
  --from-config <path>       add 时从现有 config.yaml 抽取 scope: profile 字段生成用户配置（剥离服务端字段）
  --max-concurrent <n>       add 时指定该 profile 并发构建上限（默认 2）
  --max-subscriptions <n>    add 时指定该 profile 订阅数量上限（默认 20）
  --json                     user list 以 JSON 输出（不输出 token 明文与完整哈希）
```

## 常用命令范例

```bash
# 场景 1：按 config.yaml 中的订阅清单生成完整分流配置
npm run build

# 场景 2：改用其他配置文件编译
./m-tk -c my-profile.yaml -o my-config.yaml

# 场景 3：纯节点提纯模式（导出干净的节点列表）
./m-tk -c config.yaml -m nodes -o nodes.yaml

# 场景 4：生成分流配置的同时，顺手导出一份健康质检报告
./m-tk -c config.yaml -r report.json

# 场景 5：查询当前配置下可引用的组 / 预设 / 宏 / 池 / 服务
./m-tk list refs
./m-tk list services -c config.yaml

# 场景 6：排查「配了不生效 / 被剪了不知道」——只读激活摘要（不落盘）
./m-tk --explain -c config.yaml
./m-tk --explain --json -c config.yaml > explain.json

# 场景 7：结构化输出，交给脚本消费
./m-tk list pools --json -c config.yaml
```

## `list` 子命令

`list <domain>` 按域只读列出当前配置下可引用的对象，其 `--json` 输出契约固定为 `{ domain, configLoaded, count, items }`（`configLoaded` 表示是否通过 `-c` 加载了用户配置；`presets` / `macros` 是静态事实，不随配置变化）。各域字段：

| 域 | 字段 |
| :--- | :--- |
| `refs` | `ref` / `name` / `type` / `kind`（`aggregate` 聚合组、`standalone` 可独立引用）/ `hidden` / `status`（`active` / `disabled`） |
| `presets` | `preset` / `label` / `kind` / `registry` |
| `macros` | `macro` / `aliases` |
| `pools` | `pool` / `status`（`active` / `inactive`）/ `activation`（`always` 恒在、`onDemand` 按需）/ `hidden` / `isolate` / `builtin` / `gate`（未启用时给出开关名）/ `match` |
| `services` | `service` / `name` / `category` / `hidden` / `refStatus`（`direct` 可独立引用、`aggregate-member` 聚合成员、`none` 仅可作 service 引用）/ `ref` / `memberOf` |

## `user` 子命令（多租户账号管理）

`user` 用于管理员维护多租户账号登记表 `PROFILES_DIR/registry.yaml`（默认 `./data/registry.yaml`，写入为原子替换）。与常驻服务共用同一数据目录；服务端在存在 registry 时自动启用多租户模式，未配置 registry 时保持旧单 token 行为不变。

```bash
# 新增 admin 账号（可基于现有 config.yaml 抽取用户层字段，自动丢弃服务端字段）
./m-tk user add me --role admin --name 管理员 --from-config ./config.yaml

# 新增普通用户，限制并发 2、最多 5 条订阅
./m-tk user add family --name 家人 --max-concurrent 2 --max-subscriptions 5

# 查看账号（--json 便于脚本消费；均不输出 token 明文与完整哈希）
./m-tk user list
./m-tk user list --profiles-dir /app/data --json

# 轮换 / 吊销 / 停用 / 启用
./m-tk user rotate family --profiles-dir /app/data
./m-tk user revoke family --profiles-dir /app/data
./m-tk user disable family --profiles-dir /app/data
./m-tk user enable family --profiles-dir /app/data
```

- **一次性 token**：`add` / `rotate` 只在终端打印一次 `mtk_` 开头的随机 token；registry 只保存 `sha256:<hex>`，服务端按哈希索引鉴权。
- **热生效**：registry 改动后无需重启服务（服务端按文件变化重新加载并重建 token→profile 索引）；旧 token 在 `rotate` / `revoke` / `disable` 后立即返回 401。
- **`--from-config`**：先按本地可信配置展开 `include` 与挂载，再仅抽取 `scope: 'profile'` 字段，`include` / `servicesConfigFile` / `authToken` / `dns*` 等服务端字段不会进入用户配置。
- **审计**：`add` / `rotate` / `revoke` / `disable` / `enable` 成功后追加 `PROFILES_DIR/audit.jsonl`（权限 600、大小上限与轮转），只记动作/账号/角色/结果，不落 token 明文或完整哈希。
- **与 `/manage` 的分工**：CLI 是账号、token 与配额的管理员入口（`/manage` 不提供管理员后台或账号列表）；`/manage` 是普通用户经本人会话、按字段级表单修改自己 profile 纳管字段的自助入口，两侧共用同一份 registry、profile 配置校验与 `scope: profile` 边界，CLI 仍可直接编辑/热重载 profile 文件。
- **`user list --json` 契约**：`{ profilesDir, registryPath, count, profiles: [{ id, name, role, disabled, hasToken, tokenHashPrefix, config, limits: { maxConcurrentBuilds, maxSubscriptions } }] }`；其中 `tokenHashPrefix` 仅前 16 个字符（含 `sha256:` 前缀），不暴露完整哈希。
- 详细权限边界与数据布局见 [MULTI_TENANT.md](MULTI_TENANT.md)，`/manage` 接口契约见 [service.md](service.md)。

## `--explain` 激活摘要

`--explain` 只读输出组 / 规则 / 池的「激活 / 跳过 / 剪枝 / 为空」及原因，不落盘，不因订阅不可用而失败退出，适合排查「配了不生效 / 被剪了不知道」。

`--explain --json` 的输出契约固定为 `{ version, counts, records }`：`counts` 为状态 / 类型计数，`records` 每条含 `kind`（`group` / `rule` / `pool` / `provider`）、`id`、`status`（`active` 激活、`skipped` 跳过、`pruned` 剪枝、`empty` 为空）、`code`（原因码）与 `detail`（人话说明），组 / 池可附带 `members`。`code` 是回归基线断言用的稳定字段，`detail` 允许增补措辞但不改变语义。

## `--dry-run` 诊断模式

`--dry-run` 执行完整流水线校验配置语法、订阅连通性与 DNS 不变式，但不写入任何磁盘产物；全订阅不可用或不变式违规时退出码 1，可直接接入 CI 作为质检门禁。
