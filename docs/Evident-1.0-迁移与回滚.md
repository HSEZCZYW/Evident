# Evident 1.0 迁移与回滚

本文对应本地开发版 **1.0.0（未发布）**，说明从 0.8/0.9 数据与项目备份迁移到 1.0、升级前备份以及回滚到旧版的步骤。1.0 没有正式安装包、发布分支或签名产物；本文是操作说明，不代表 1.0 已发布或已完成发布验收。日常使用见 [使用手册](../README.md)，版本沿革与验收见 [开发日志](../DEVELOPMENT_LOG.md)。

## 1. 版本与数据变化

| 项目 | 1.0 本地开发版的实际行为 |
| --- | --- |
| 版本号 | `package.json` 和 `package-lock.json` 中包自身版本改为 `1.0.0`；依赖版本未刷新，项目依赖与锁文件中的依赖记录不变。 |
| 项目数据 | 仍保存在 `research.sqlite` 的 `projects` 表，项目 JSON 结构、`schema: 1` 备份格式和现有 `.evident` 导入校验保持兼容。 |
| 新增用量表 | `usage_records`、`usage_limits`、`usage_prices`、`usage_resources`，位于同一 `research.sqlite`。首次写入预算/价格或模型计量时按需以 `CREATE TABLE/INDEX IF NOT EXISTS` 幂等创建。 |
| 只读查询 | `usage summary`、`budget show`、`price list` 等只读命令不创建用量表；用量表尚未存在时返回空结果，不初始化真实库。 |
| 执行快照 | 每个方案的执行计划快照保存在 `prefs` 表，键为 `execution:history:<项目ID>:<方案ID>`，最多保留最近 20 条。 |
| 聊天室记录 | 继续使用 `model_room_jobs`、`model_room_connections`、`prefs` 等表；模型连接与密钥分离保存。 |
| 凭据 | API Key 仍由本机系统加密保存于用户数据目录（如 `agent-keys/*.bin`、兼容的 `provider.bin`），不进入项目备份、SQLite 项目数据或仓库。换机需重新配置。 |

默认数据库位置：Windows 桌面和 CLI 均使用用户数据目录下的 `research.sqlite`（Windows 通常为 `%APPDATA%\Evident\research.sqlite`）。可用 `--db PATH`、环境变量 `EVIDENT_DB`，或用 `EVIDENT_USER_DATA` 指定用户数据目录；桌面「项目设置 → 打开数据目录」可查看实际位置。请以你机器上的实际路径为准。

## 2. 升级前备份

升级 1.0 前先停止桌面应用、CLI 前台任务和后台派发任务，确认没有等待中或运行中的作业，再按以下清单备份。不要只依赖 `.evident` 项目备份。

1. **完整 SQLite 数据库（必需）**。关闭应用后复制实际数据目录下的 `research.sqlite`；若同目录存在 `research.sqlite-wal`、`research.sqlite-shm`，一并原样复制，保持三者来自同一时刻。将副本保存到受控的独立目录，不放进源码仓库或共享目录。
2. **项目备份 `.evident`（建议）**。在桌面「项目设置 → 导出项目备份」逐个项目导出；或使用 CLI（输出为明文 JSON 文本，请写入独立文件）：

   ```powershell
   node bin/evident.cjs project backup --db .\research.sqlite | Set-Content -Encoding utf8 .\demo-backup.evident
   node bin/evident.cjs project list --db .\research.sqlite --json
   ```

   `project backup` 的普通输出才是可直接恢复的 `{ schema: 1, data }` 文本；不要对备份输出加 `--json`（`--json` 会再包一层 CLI 响应结构）。也可以从多个项目分别导出备份。

   注意：`.evident` 只包含项目数据（实验记录、任务目录引用、计划、日志、导师记录、方案、记忆规则与检查点、文献、论文、表格和结论关联等），**不包含** `jobs` 队列与运行日志、执行快照与旧执行许可、统一用量/预算/价格表、聊天室/助手会话、本机模型密钥或克隆的外部文件。它是明文，可能含实验命令、路径和笔记，请按敏感程度保管。
3. **项目引用的外部材料**。另行备份实验目录、镜像、脚本、原始数据、图表、PDF、论文 `.bib`/`.tex` 源文件和共享目录中的产物。项目备份主要保存路径引用。
4. **换机或重建环境**。另行记录模型 Provider/Base URL/Model ID、SSH 主机指纹和目录映射；API Key 在新设备上重新录入。不要从旧机复制明文凭据文件。

## 3. 升级到 1.0 本地开发版

迁移不刷新依赖，也不执行自动发布。拿到 1.0 源码后，先在隔离副本或已验证备份的前提下操作：

```powershell
node bin/evident.cjs --help
node bin/evident.cjs capabilities --json
node bin/evident.cjs project list --db .\research.sqlite --json
node bin/evident.cjs project show "项目名" --db .\research.sqlite --json
node bin/evident.cjs preflight --db .\research.sqlite --study STUDY_ID --json
node bin/evident.cjs usage summary --db .\research.sqlite --json
node bin/evident.cjs budget show --db .\research.sqlite --json
node bin/evident.cjs price list --db .\research.sqlite --json
node bin/evident.cjs room status --db .\research.sqlite --json
```

1. 上述只读命令成功返回后，核对既有项目、任务、实验方案、脚本绑定与运行记录仍在；缺表时用量相关查询应返回空结果而不是报错，也不应创建用量表。
2. 1.0 首次写入预算/价格或进行模型计量时才创建用量表。重复执行同一 `--apply` 写入是幂等的。建议先用临时数据库（如 `--db .\scratch.sqlite`）验证 `preflight → execution plan → execution apply --apply → execution show`，再切换真实项目库。
3. 执行计划与确认绑定具体项目、任务、方案、脚本指纹、规则、环境和验收条件，默认 5 分钟有效。升级、重启、恢复备份或修改脚本/规则/数据后，旧计划与旧确认不能沿用，必须重新预检并生成新计划。
4. 从 `.evident` 恢复到新项目时使用 `--apply`；恢复会生成新的项目 ID 和名称后缀（如「项目名 · 恢复」），并切换当前项目。旧项目的作业队列、执行快照、用量预算记录和审批不会随之迁移，因此恢复后不存在可复用的旧执行许可。

   ```powershell
   node bin/evident.cjs project restore --file .\demo-backup.evident --db .\research.sqlite --json
   node bin/evident.cjs project restore --file .\demo-backup.evident --db .\research.sqlite --apply --json
   ```

5. 恢复后按提示核对本地任务路径、脚本绑定（脚本内容变化会按版本漂移阻断）、SSH 连接与主机指纹、模型设置，并重新配置本机密钥；不要为了通过预检而跳过阻断项或自动清理未知锁。

## 4. 回滚到 0.8/0.9

1.0 的 SQLite 变更属于同库追加表与 `prefs` 键，不删除或改写既有项目 JSON 字段；但回滚仍建议还原升级前的完整数据库副本，而不是手工删表：

1. 停止应用、CLI 和后台聊天室任务，保留当前错误日志；如回滚前需要保留 1.0 的用量/预算记录，先另行复制当前 `research.sqlite`。
2. 用升级前备份的 `research.sqlite` 覆盖当前数据库；若备份包含 `-wal`/`-shm`，按同一组一起还原，并移除当前目录中与备份不一致的旧 `-wal`/`-shm`。
3. 切回 0.8/0.9 源码或程序。不要为回滚刷新或降级依赖锁文件；本次版本对齐没有改动依赖版本。
4. 启动旧版后核对项目列表、任务、实验方案、结果和论文数据可读；`.evident` 备份格式在旧版仍可导入。1.0 新建的预算/价格与用量记录在回滚用的旧数据库中不再存在，属于预期；旧版不会识别 1.0 的执行计划或聊天室新字段，旧执行计划应作废并重新生成。
5. 若只是暂时停用某条规则或预算，不要通过回滚数据库达到目的：在 1.0 中使用对应命令或页面修改（例如 `budget remove --scope ... --apply`、记忆规则删除），并保留完整备份。

## 5. 迁移后的自检与边界

- **只读自检**：`project list`/`project show`、`preflight`、`execution show`（含 `--conclusions` 结论引用核对）、`usage summary`、`budget show`、`price list`、`room status` 均以只读方式打开数据库，适合迁移后核对；`execution import --study --file FILE` 默认只读预览，加 `--apply` 才写入。
- **权限不继承**：恢复备份、切换项目或模型、修改规则/脚本后，重新预检并重新确认；模型输出、交接卡或旧卡片不能当作用户授权。预检不会自动安装依赖、连接远端、清理锁或终止进程。
- **远端与运行器**：远端任务在缺少用户授权的连接观测时显示未知并阻断；CLI 不提供远端观测注入，不能由现有串行队列执行远端计划，只导出清单、运行器与核查步骤，不声称已在远端启动。
- **当前限制**：统一用量/预算已有 CLI 与桌面 IPC，但没有独立的预算价格设置页；`room status` 的 `budget` 字段已接入统一预算只读快照（限额、已用、预留、超限告警、零限额与未配置区分，缺表不建表），实际限额也可用 `budget show`/`usage summary` 查看；`execution show --conclusions` 与 `execution import --study --file [--apply]` 已接入 CLI，但桌面导入/论文页面尚未接入结论引用校验与导入冲突归并。
- **验证口径**：本文档和 1.0 本地开发版未执行正式安装包构建、代码签名、发布、真实 SSH/SFTP/GPU 调用或联网检索；实际派工验证过 Grok 写入→DSH 读回另写，父子超时修复有模拟测试覆盖，长时间自主接管未验证；真实 Electron 窗口在本机受限宿主未验证通过。实际运行过的构建、271 项 Node 自动测试、模拟 IPC 与上一轮 SSR 26/26 等检查记录见 [开发日志](../DEVELOPMENT_LOG.md)。
