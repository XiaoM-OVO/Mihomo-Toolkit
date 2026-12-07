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

Commands:
  list <domain>        只读列出当前配置下可引用的对象（域: refs | presets | macros | pools | services；refs 可简写为 groups）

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

## `--explain` 激活摘要

`--explain` 只读输出组 / 规则 / 池的「激活 / 跳过 / 剪枝 / 为空」及原因，不落盘，不因订阅不可用而失败退出，适合排查「配了不生效 / 被剪了不知道」。

`--explain --json` 的输出契约固定为 `{ version, counts, records }`：`counts` 为状态 / 类型计数，`records` 每条含 `kind`（`group` / `rule` / `pool` / `provider`）、`id`、`status`（`active` 激活、`skipped` 跳过、`pruned` 剪枝、`empty` 为空）、`code`（原因码）与 `detail`（人话说明），组 / 池可附带 `members`。`code` 是回归基线断言用的稳定字段，`detail` 允许增补措辞但不改变语义。

## `--dry-run` 诊断模式

`--dry-run` 执行完整流水线校验配置语法、订阅连通性与 DNS 不变式，但不写入任何磁盘产物；全订阅不可用或不变式违规时退出码 1，可直接接入 CI 作为质检门禁。
