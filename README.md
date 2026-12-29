# Evident 科研工作台

1.1 本地试用版默认使用 OpenMaus 聊天室。[查看工作区、CLI 自检、构建和回退说明](docs/openmaus-1.1.md)

Evident 是面向 Windows x64 的本地科研工作台。你可以在同一项目中管理文献、研究计划、实验目录、运行结果、图表和 LaTeX 论文，并从论文表格或正文结论追溯到具体实验记录。

本手册包含 0.9 开发版的记忆与任务续接说明，以及 1.0 本地开发版的预检、确认试跑、恢复、用量预算和派工说明。1.0.0 为本地开发版本，尚未发布，不代表已有签名安装包或正式发布记录。版本沿革、源码验收和安装包构建见 [开发日志](DEVELOPMENT_LOG.md)；1.0 的备份、迁移和回滚见 [迁移与回滚](docs/Evident-1.0-迁移与回滚.md)。相关分支和安装包是否发布，以实际验收与发布记录为准。安装和源码启动仍沿用下文说明。

## 目录

- [安装与首次运行](#安装与首次运行)
- [命令行](#命令行) · [记忆与任务续接（0.9 开发版）](#记忆与任务续接09-开发版) · [1.0 本地开发版：预检、确认试跑、恢复与预算（未发布）](#10-本地开发版预检确认试跑恢复与预算未发布)
- [第一次走通科研流程](#第一次走通科研流程)
- [工作台与项目](#工作台与项目)
- [文献库](#文献库) · [研究计划与日志](#研究计划与日志) · [科研导师](#科研导师)
- [实验任务](#实验任务) · [实验方案](#实验方案) · [文件与终端](#文件与终端) · [实验中心](#实验中心)
- [导入实验结果](#导入实验结果) · [结果分析](#结果分析)
- [科研绘图](#科研绘图) · [三线表速绘](#三线表速绘) · [论文工作室](#论文工作室)
- [研究助手](#研究助手) · [项目设置与迁移](#项目设置与迁移) · [快捷键](#快捷键) · [常见问题](#常见问题)

## 安装与首次运行

运行带有效数字签名的 `Evident-Setup.exe` 即可安装。使用解压版时，打开 `win-unpacked/Evident.exe`，并将它与同目录依赖文件一起保留。安装包和解压版已包含运行应用所需的 Electron。

Windows 正式安装包由 `npm.cmd run release` 生成。打包要求配置受信任的 Authenticode 代码签名，例如通过 `WIN_CSC_LINK` 和 `WIN_CSC_KEY_PASSWORD` 配置证书，或使用 electron-builder 支持的 Artifact Signing。发布前验证安装包及 `win-unpacked/Evident.exe` 的签名和发布者。新签名版本仍可能触发 [SmartScreen 的信誉检查](https://learn.microsoft.com/en-us/windows/apps/package-and-deploy/smartscreen-reputation)。

本机开发需要未签名安装包时，可运行 `npm.cmd run release:local`，产物位于 `release/local/Evident-Local-Setup.exe`。

如果构建目录处在代理的低完整性工作区，生成的 EXE 可能继承该标签并在启动时退出。请在普通用户目录中构建安装包，或将完整解压版部署到用户程序目录，再为部署后的 `Evident.exe` 创建快捷方式。

### 从源码启动

在 Windows x64 安装 Git 和 Node.js 24，然后在 PowerShell 中运行以下命令。首次安装依赖和 Electron 需要联网。

```powershell
git clone -b feature/v0.8-agent-reliability https://github.com/HSEZCZYW/Evident.git
cd Evident
npm.cmd ci
npm.cmd start
```

`npm.cmd start` 会先构建前端，再打开桌面应用。如果已有本分支的源码，可在看过 `git status`、保存本地改动后运行 `git pull --ff-only origin feature/v0.8-agent-reliability`，然后重新执行 `npm.cmd ci` 和 `npm.cmd start`。

### 安装实验与绘图依赖

浏览示例、导入数据和查看基础统计可以直接在应用中完成。本地运行 Python 实验或绘制科研图时，需要让启动应用的账户能在 `PATH` 中找到 `python`。绘图环境可用下面的命令安装并检查。训练脚本的其他依赖由你的实验项目决定。

```powershell
python --version
python -m pip install numpy pandas matplotlib scikit-learn
python -c "import numpy, pandas, matplotlib, sklearn; print('OK')"
```

### 命令行

CLI 可在桌面应用关闭时使用，与桌面共享 `research.sqlite`。在源码目录运行 `node bin/evident.cjs --help` 或 `npm.cmd run evident -- --help`。运行 `npm.cmd link` 后也可以直接输入 `evident`。

默认使用当前用户的 Evident 数据目录。可用 `--db PATH` 或环境变量 `EVIDENT_DB` 指定数据库，省略项目名时使用当前项目。查询和预览以只读方式打开数据库，写入、运行和同步需要显式传入 `--apply`。用 `evident capabilities --json` 查全部命令，用 `evident <命令> --help` 查参数。

```powershell
evident project create --name Demo --db .\demo.sqlite --apply
evident task add --path .\experiment --db .\demo.sqlite --apply --json
evident results import --file .\runs.csv --db .\demo.sqlite --json
evident results import --file .\runs.csv --db .\demo.sqlite --apply
evident results summary --dataset Demo --metric ACC --db .\demo.sqlite
evident results latex --dataset Demo --db .\demo.sqlite
```

| 工作流 | 常用命令 |
| --- | --- |
| 项目与任务 | `project backup`、`project restore --file FILE`、`task list`、`task show --task ID --inspect`、`task scan --path DIR` |
| 实验 | `study add --file PLAN.json`、`study bind --id ID --script train.py`、`study run --id ID`、`jobs show --id ID`、`jobs cancel --id ID` |
| 统计和证据 | `results compare`、`results ablation`、`results report`、`results runs --history`、`evidence review` |
| 研究记录 | `plan add`、`journal add`、`mentor add`、`paper import`、`paper sync` |
| 论文与图表 | `manuscript export`、`paper export`、`plot render --spec PLOT.plot.json --out figure.pdf`、`plot archive --task ID --spec PLOT.plot.json` |
| 交互终端 | `terminal open`、`terminal exec`、`terminal settings` |
| 模型会话与留痕 | `chat send`、`chat confirm`、`room send`、`room list`、`history list`、`history show` |
| 预检与受控执行 | `preflight`、`execution plan`、`execution show`、`execution import`、`execution apply`、`execution cancel` |
| 用量、预算与价格 | `usage summary`、`budget show`、`budget set`、`budget remove`、`price list`、`price set`、`price remove` |
| 聊天室状态与派工 | `room status`、`room send`、`room review`、`room wait`、`room stop` |

将结果关联到任务时，为 `results import` 传 `--task ID`。实验方案 JSON 使用 `title`、`taskId`、`kind`、`datasetArgument`、`datasets` 和 `variants`，可用 `study show --id ID --json` 查看已保存的结构。`study run --apply` 在前台串行运行下一批，`--retry-failed` 将失败、中断和取消的项纳入重试。同一数据库的另一个终端可用 `jobs cancel --apply` 请求停止。

`task sync --task ID --apply` 下载远程结果到镜像。使用桌面已信任的主机指纹，或传入已核对的 `--fingerprint SHA256:...`。SSH 可用 `--identity` 指向私钥，口令和密码分别通过 `EVIDENT_SSH_PASSPHRASE` 和 `EVIDENT_SSH_PASSWORD` 提供。同步后用 `task show --task ID --inspect` 查看镜像文件，用 `results import` 登记结果。

`--json` 的成功输出为 `{ ok, readOnly, command, data }`，失败输出包含 `error.code`、`error.message` 及可选的 `error.details`。退出码 `0` 表示成功或预览，`1` 表示执行失败，`2` 表示参数错误，`130` 表示用户中断。CSV、LaTeX、BibTeX、项目备份和批量运行脚本的普通输出可直接重定向到文件。

#### 终端、模型会话和历史

```powershell
evident terminal exec --cwd . --command 'Get-Location' --apply --json
evident terminal open --cwd . --apply
evident chat send --mode agent --text "先拟一份实验计划" --apply --json
evident chat confirm --session SESSION --message MESSAGE --tool TOOL --apply --json
evident room send --target dsh --file .\task.md --background --apply --json
evident room show --id JOB --json
evident chat send --no-project --text "整理这段笔记" --apply --json
evident history list --json
evident history show --source chat --no-project --id SESSION --json
evident room grok --json
```

- **终端**。使用 `--task ID` 复用任务目录和 SSH 绑定，或用 `--remote 用户@主机:端口` 指定目标，并按镜像同步的方式提供指纹和认证。`terminal open --apply --json` 保持同一个 PTY。收到 `opened` 后，从 stdin 逐行发送 `{"op":"input","data":"命令\r"}`、`{"op":"resize","cols":100,"rows":24}` 或 `{"op":"close"}`。输出为逐行 JSON，屏幕数据在 `output` 事件中，末行是最终结果。终端屏幕数据可能含 ANSI 控制序列。
- **研究助手**。`chat config` 使用与桌面共享的模型设置。`chat send --apply` 才会发送问题。Agent 模式返回待确认的操作编号，`chat confirm` 可先预览指定操作。设置 `EVIDENT_MODEL_API_KEY` 可为 CLI 请求临时提供密钥，或通过 `chat key-save --apply` 存入桌面使用的系统加密存储。用 `--events --json` 获取逐行生成事件。
- **聊天室**。`room models` 查看模型 ID。`room send --background --apply` 返回任务 ID，可继续向同一个模型提交独立任务。用 `room show` 查询结果，`room stop --apply` 停止目标任务。用 `--reference JOB --part result` 引用上一条回复。目录读写冲突仍由聊天室检查，DSH 写入需显式指定 `--cwd` 和 `--write`。Grok 默认只读；`--target grok --cwd DIR --write` 才允许本次改选定目录。`--target grok --cwd DIR --command-dsh` 允许本次 Grok 在回复末尾给出 DeepSeek 派工块，聊天室再发给 DSH。DSH 写入还需同时加 `--dsh-write`。模型输出本身不能扩大这些权限。
- **会话记录**。在项目树「工作台」下方打开「多模型聊天室」或「会话记录」。桌面与 CLI 共用本地记录，按项目和「非项目聊天」分组。每条回复单独保存来源、模型、推理档位、模式与时间。可从历史返回原会话或查看引用的原任务。研究助手可用 `chat config --effort high --apply` 指定支持该参数的模型档位，用 `default` 恢复服务默认。服务回传的型号或档位优先显示，未指定且未回传时保留默认或未知标记。桌面不再浏览外部 Codex 会话。
- **非项目聊天**。在研究助手或聊天室切换到「非项目聊天」，或对相应 CLI 命令使用 `--no-project`。研究助手不会自动附带项目数据，也不调用项目工具。聊天室单独保存连接和任务，仍可明确选择工作目录。未指定范围时 CLI 沿用当前项目。
- **Grok Build**。`room grok --json` 只检查本机独立 CLI 路径，不启动模型。可在「模型与连接」选择独立 CLI，或用 `room grok --file 路径 --apply` 保存路径。仅检测到编辑器启动脚本时不提供模型调用。实际发送可能消耗额度，桌面需单次勾选调用、写入和指挥 DeepSeek，命令行仍需显式 `--apply`。

## 记忆与任务续接（0.9 开发版）

0.9 开发版为命令行增加项目记忆规则、实验方案续接检查点和只读交接卡。这些内容保存在当前项目的本地 `research.sqlite` 中，随项目数据持久化。写操作默认只输出预览，确认后加 `--apply` 才会写入；查询和交接卡命令以只读方式打开数据库。本节描述 0.9 开发版接口，不代表对应分支、安装包或签名版本已经发布。

### 记忆规则与检查点

规则可作用于整个项目，也可用 `--task ID` 绑定当前项目中已有的实验任务。`--action` 为 `all`、`resume`、`handoff`、`report`，`--kind` 为 `note` 或 `block`；`block` 在本功能内禁止对应动作。规则来源固定为 `user`，命令不接受调用者指定来源、状态或权限。`text` 上限 500 字符；检查点的 `goal`、`next` 各上限 300 字符，`reason` 上限 200 字符且可为空。`--task`、`--study` 必须属于当前项目且实验方案属于指定任务，否则命令直接拒绝。

```powershell
evident memory list --db .\demo.sqlite --json
evident memory list --task TASK_ID --action resume --db .\demo.sqlite --json
evident memory add --text "续跑前核对种子覆盖和脚本版本" --action resume --kind note --db .\demo.sqlite
evident memory add --text "续跑前核对种子覆盖和脚本版本" --action resume --kind note --db .\demo.sqlite --apply
evident memory add --task TASK_ID --text "禁止外发该任务交接卡" --action handoff --kind block --db .\demo.sqlite --apply
evident memory remove --id RULE_ID --db .\demo.sqlite --apply

evident checkpoint save --task TASK_ID --study STUDY_ID --goal "完成剩余种子并复核失败项" --next "修复环境后补跑失败项" --reason "已核对日志" --db .\demo.sqlite
evident checkpoint save --task TASK_ID --study STUDY_ID --goal "完成剩余种子并复核失败项" --next "修复环境后补跑失败项" --reason "已核对日志" --db .\demo.sqlite --apply
evident checkpoint remove --id CHECKPOINT_ID --db .\demo.sqlite --apply
```

`memory list` 按最新在前列出规则和检查点；附加 `--task` 和 `--action` 时，`data.active.rules` 还返回项目级、任务级中动作为 `all` 或当前动作的适用规则。写入命令的预览不会改动数据库，可用 `--json` 查看 `data.applied`。省略项目名或 ID 时沿用当前项目，也可在命令后传项目名或 ID 明确跨项目查询。

### 只读交接卡

```powershell
evident handoff show --task TASK_ID --study STUDY_ID --db .\demo.sqlite
evident handoff show --task TASK_ID --study STUDY_ID --db .\demo.sqlite --json
```

`handoff show` 要求任务 ID 与方案 ID 匹配。JSON 的 `data` 包含项目、任务和方案标识及标题、远程标记、`counts`（沿用方案逐项进度统计）、`rows`（逐项 `dataset`、`method`、`seed`、`status`、`resultId`、`jobId`）、本次适用的 `rules`（`all`、`resume`、`handoff`）、最新匹配的 `checkpoint` 或 `null`、`stale`、`signature`、`blocked`、`canShare` 和 `markdown`。普通输出为安全中文交接卡 Markdown，模型仅可读取，不能借此执行操作。

当 `canShare` 为 `false`（例如存在阻止分享的 `block` 规则或续跑限制）时，CLI 以非零状态退出并返回 `HANDOFF_BLOCKED`，只报告 `blocked` 原因，不输出交接卡内容；非 JSON 模式不向标准输出打印卡片。只有 `canShare` 为 `true` 时才输出 Markdown。

### 范围、隐私与限制

- 规则和检查点只作用于本项目。跨项目查询不会读取或改写其他项目的数据；非法的任务、方案或跨项目 ID 会被拒绝。
- 规则、目标、下一步和原因是为续接保存的用户文字，会进入项目数据，也可能随项目备份导出。请勿在文字中写入密钥、口令或其他敏感凭据。
- 交接卡可能包含任务和方案标题、逐项进度及相关规则。发给外部模型或服务前先核对内容；`block` 规则只约束本功能内的分享和对应动作，不是操作系统的访问控制。
- 本功能只提供只读查询、规则与检查点记录、逐项进度和交接卡，不具备执行实验、提交队列、修改运行记录、绑定脚本、SSH 同步或授予权限的能力。实际补跑、重试和复核仍使用实验方案与结果页面的既有流程。

## 1.0 本地开发版：预检、确认试跑、恢复与预算（未发布）

1.0.0 是本地开发版本，尚未发布或生成正式安装包。以下只描述当前源码和 `node bin/evident.cjs --help` 已提供的接口；0.8、0.9 的既有手册内容仍然有效。预检、执行计划、恢复快照、统一用量预算和聊天室派工已接入本地领域层、CLI 与部分桌面入口；标为“当前限制”的内容不是已完成承诺。本机受限宿主未验证通过真实 Electron 窗口启动，桌面端到端需在正常桌面宿主复测；构建、Node 自动测试、模拟 IPC 与 SSR 的检查记录见开发日志与验收记录。

### 快速上手：预检 → 只读计划 → 确认试跑 → 核验与恢复

桌面端在「实验方案」页使用「执行预检与确认」：先为方案绑定本地 Python 脚本，再点「生成执行计划（只读）」。默认只补缺失项、批次上限为 1，失败项必须单独勾选「显式允许重试失败项」。核对预检、脚本指纹、预算、验收条件与运行清单后，勾选确认说明并点「确认并提交队列」。提交后在「执行进度、恢复与验收」查看状态、核验缺口、恢复快照和检查点；试跑成功也不会自动扩大成整批。

命令行使用当前源码目录运行。下文的 `STUDY_ID`、`TASK_ID`、`JOB_ID`、`REQUEST_ID` 需替换为项目内的实际编号；已安装或执行 `npm.cmd link` 后可用 `evident` 代替 `node bin/evident.cjs`。示例只操作指定的本地数据库文件，请先准备测试库或项目副本。

```powershell
node bin/evident.cjs --help
node bin/evident.cjs capabilities --json
node bin/evident.cjs preflight --db .\demo.sqlite --study STUDY_ID --task TASK_ID --json
node bin/evident.cjs execution plan --db .\demo.sqlite --study STUDY_ID --dataset Demo --method Full --seed 1 --limit 1 --json | Set-Content -Encoding utf8 .\plan.json
node bin/evident.cjs execution apply --db .\demo.sqlite --plan .\plan.json --json
node bin/evident.cjs execution apply --db .\demo.sqlite --plan .\plan.json --apply --json
node bin/evident.cjs execution show --db .\demo.sqlite --study STUDY_ID --json
node bin/evident.cjs execution import --db .\demo.sqlite --study STUDY_ID --file .\runs.jsonl --json
node bin/evident.cjs execution import --db .\demo.sqlite --study STUDY_ID --file .\runs.jsonl --apply --json
node bin/evident.cjs execution show --db .\demo.sqlite --study STUDY_ID --conclusions .\conclusions.json --json
```

- `preflight`、`execution plan`、`execution show` 和 `execution cancel` 的预览默认只读；查询不会初始化真实数据库。写入、执行和同步命令默认只输出预览，必须显式加 `--apply`。`execution apply` 必须传入 `execution plan --json` 保存的完整计划对象（含 `signature`）。
- 执行计划默认 5 分钟内有效，绑定 `planId` 与完整签名。`--apply` 时服务端会重新预检、重算签名、检查规则/脚本指纹/数据/环境/验收条件是否变化，并在事务内按项目、任务、数据集、方法、种子、有效参数和脚本版本去重。旧计划、过期计划或被修改的计划会被拒绝（如 `PLAN_STALE`、`PLAN_EXPIRED`、`PLAN_INVALID`）；重复提交返回 `submitted: 0`，不会新增作业。
- 计划范围由实验方案决定，`--dataset`、`--method`、`--seed` 必须在方案范围内；`--retry-failed` 才会把失败项纳入重试，`--limit` 为 1 至 100。当前 CLI 和桌面面板只开放这些规划选项，默认 1 项即为受控试跑；并发、超时、输出目录和设备等选项不在现有串行队列中启用，远端或运行器场景只导出清单、运行脚本和核查步骤。
- `execution import` 用于绑定方案的结果导入，支持 CSV、TSV、JSON、JSONL（普通文件不超过 30 MiB）。每行需带绑定范围内可证明来源的字段：`taskId`/`studyId` 属于该任务与方案，`version` 与脚本绑定版本一致，有效参数与方案一致，并带 `command`、`attemptPath`、`source` 或 `provenance` 之一。默认只读预览，`--apply` 时在事务内重查后写入；重复尝试幂等跳过，冲突不覆盖旧结果，未通过校验会阻止写入并返回 `IMPORT_BLOCKED` 或 `IMPORT_CONFLICT`。
- `execution show --conclusions` 读取结论引用 JSON 做只读核对：可接受单个对象、数组，或含 `references`/`conclusions` 数组的对象；每项可为完整引用（含 `evidence` 与 `runIds`），或简写 `{ taskId, dataset, method, runIds, baseline?, baselineRunIds? }`。输出 `conclusions` 包含 `allFresh`、`stale`、`autoEdit: false` 和逐条 `results`（`commonSeeds`、`missingRunIds`、`changed`、`crossTask` 等），仅标记过期，不自动改稿。
- 取消前先预览，区分三类动作：桌面「停止等待」只暂停本页刷新，不取消作业；`execution cancel --action cancel-pending` 只取消尚未启动的等待项；`--action stop-owned --job JOB_ID` 只停止明确属于当前项目的等待或运行作业。远端无可靠执行回执时只返回核查步骤，不声称已停止。

```powershell
node bin/evident.cjs execution cancel --db .\demo.sqlite --action cancel-pending --job JOB_ID --json
node bin/evident.cjs execution cancel --db .\demo.sqlite --action cancel-pending --job JOB_ID --apply --json
node bin/evident.cjs execution cancel --db .\demo.sqlite --action stop-owned --job JOB_ID --json
```

### 权限、边界与恢复

- **只读优先**。规则与检查点、预检、计划、状态查询、用量汇总、预算和价格查看、聊天室状态均为只读；写入配置、提交队列、取消、同步、派发模型等需显式 `--apply`。命令帮助中即使列出了 `--apply`，`preflight`、`execution plan`、`execution show` 也不会因它写入或启动执行。
- **预检不越权**。本地预检核对任务绑定、续跑阻断规则、用户授权、工作目录、脚本存在与 SHA-256、解释器、声明的依赖、数据路径、输出冲突、磁盘、队列/锁和重复锁；只有 GPU 任务才检查设备与显存；CPU 任务不查询 GPU。远端只接受用户已授权的可信连接观测，未连接或观测过期显示“未知”，不自动新建连接、安装依赖、清理未知锁或终止进程。安装可见不能推断登录、额度或授权成功。
- **受控执行**。自由 Shell/自由文本命令、自动安装依赖、自动连接远端、自动清理锁、自动扩大试跑批次和自动联网在计划中明确关闭。缺失数据不补零，远端状态未知不当作缺失；已验证、待核版本、配置冲突和在途项分别处理，`done`、`pending`、`running` 跳过，`recorded`、`review`、`conflict` 单列待人工复核。每次尝试使用独立目录并保留日志与 `meta.json`，失败不覆盖历史。
- **恢复与核验分开**。`execution show` 返回方案执行状态、作业、逐项核验、缺失证据和恢复快照。总状态区分待计划、待确认、执行中、受阻、核验中、已通过、失败、已取消，并保留底层作业状态。核验依据退出码、结构化有限指标、必需指标、种子、有效参数、脚本版本和产物来源；模型返回 `completed` 不自动等于科研通过。应用重启或进程中断后不会自动重跑，失联的在途作业标记为中断，需重新预检并显式重试。每个方案最多保留最近 20 条执行快照；重新进入桌面时会把当前精确证据与上次本地观察比对，显示已完成、已变化、仍未知和安全的下一步，摘要不替代精确证据。
- **结果回收**。回收的 `results-*.jsonl` 仍按既有流程导入原项目、原任务和原方案；`execution show` 的核验会把旧版、配置冲突、缺失和待核项单列并给出缺口，不覆盖旧结果。1.0 已通过 CLI `execution show --conclusions` 接入结论引用校验（保留运行 ID、数据集、方法、基线与共同种子，拒绝跨任务混算，仅标记过期不自动改稿），并通过 `execution import` 接入绑定方案的结果导入与冲突归并；桌面导入/论文页面尚未接入这些入口。

### 用量、预算与价格

统一用量账本位于当前 `research.sqlite` 中，覆盖研究助手逐步请求、结果分析、绘图请求，以及聊天室的派发、子任务和复核阶段。只记录定位与计量所需字段（请求编号、项目/任务、阶段、供应商、配置与实际返回型号、输入输出与缓存 token、估算标记、耗时、价格版本、币种和状态），不保存提示词、回复正文或工具参数。

```powershell
node bin/evident.cjs usage summary --db .\demo.sqlite
node bin/evident.cjs usage summary --db .\demo.sqlite --all --json
node bin/evident.cjs budget show --db .\demo.sqlite --task TASK_ID --json
node bin/evident.cjs price set --db .\demo.sqlite --provider deepseek --model deepseek-flash --currency USD --input-per-million 2 --output-per-million 4 --cache-read-per-million 0.5 --version v1 --json
node bin/evident.cjs price set --db .\demo.sqlite --provider deepseek --model deepseek-flash --currency USD --input-per-million 2 --output-per-million 4 --cache-read-per-million 0.5 --version v1 --apply --json
node bin/evident.cjs budget set --db .\demo.sqlite --scope project --period cycle --amount 5 --currency USD --max-requests 20 --max-steps 8 --max-retries 1 --json
node bin/evident.cjs budget set --db .\demo.sqlite --scope project --period cycle --amount 5 --currency USD --max-requests 20 --max-steps 8 --max-retries 1 --apply --json
node bin/evident.cjs budget set --db .\demo.sqlite --scope task --scope-id TASK_ID --amount-micros 250000 --strict true --apply --json
node bin/evident.cjs price list --db .\demo.sqlite --json
```

- `usage summary` 可用 `--task`、`--from`、`--to` 过滤；`--all` 不能与项目名或 ID 同用。API 已知费用、估算费用、未知费用、预留占用、订阅 token、本地 token、GPU 时间和各阶段用量分别展示。未知字段标为未知或估算，不写成零；订阅仅记录用量，不折算剩余付费额度。
- `budget set` 的 `--scope` 为 `project`、`task` 或 `request`，后两者需要 `--scope-id`；`--period` 为 `cycle`（默认）、`day` 或 `month`；金额可用 `--amount` 或 `--amount-micros`（二选一）。默认严格模式，`--strict false` 或 `--non-strict` 可关闭。`budget remove`、`price set`、`price remove` 同样默认只预览，加 `--apply` 才写入。
- 严格预算下，价格未知、请求费用上界未知或币种不一致会在请求前暂停；零预算同样禁止新增付费 API 请求。请求前原子预留，结束后按实际用量对账，并发不会超卖；失败、取消或异常保留已发生用量，未返回用量时保留为未知费用并按预留额继续占用。重启后对账会把失联的预留标为中断，不把未知费用写成零。
- 当前限制：统一预算和价格的配置通过 CLI 及桌面 IPC 提供，当前源码没有单独的预算价格设置页面；桌面执行面板显示计划预算与验收条件，聊天室显示派发预算状态。“模型用量”页面展示的是本机 CLI/订阅历史用量估算，不是 Evident 账本，不能与 `usage summary` 混为一谈。结果导入冲突归并与结论引用校验已接入 CLI（`execution import`、`execution show --conclusions`），但尚未接入桌面导入/论文页面。

### 聊天室状态与派工

```powershell
node bin/evident.cjs room models --db .\demo.sqlite --json
node bin/evident.cjs room status --db .\demo.sqlite --json
node bin/evident.cjs room status --db .\demo.sqlite --id JOB_ID --json
node bin/evident.cjs room send --db .\demo.sqlite --target dsh --text "先拟一份实验计划" --review off --timeout 120 --json
node bin/evident.cjs room send --db .\demo.sqlite --target dsh --text "先拟一份实验计划" --review off --timeout 120 --apply --json
node bin/evident.cjs room send --db .\demo.sqlite --target auto --text "核对实验摘要" --background --apply --json
node bin/evident.cjs room wait --db .\demo.sqlite --id JOB_ID --timeout 120 --json
node bin/evident.cjs room review --db .\demo.sqlite --id JOB_ID --effort high --apply --json
node bin/evident.cjs room stop --db .\demo.sqlite --id JOB_ID --apply --json
```

派工（Grok 指挥 DeepSeek）必须由用户显式开启，模型输出本身不能扩大权限：

```powershell
node bin/evident.cjs room send --db .\demo.sqlite --target grok --cwd . --command-dsh --text "给出拆分方案并派发一个子任务" --timeout 300 --json
node bin/evident.cjs room send --db .\demo.sqlite --target grok --cwd . --command-dsh --text "给出拆分方案并派发一个子任务" --timeout 300 --apply --json
node bin/evident.cjs room send --db .\demo.sqlite --target grok --cwd . --command-dsh --dsh-write --text "派发一个只改该目录文件的子任务" --apply --json
```

- 所有 `room send`/`room review`/`room stop` 默认只预览，加 `--apply` 才调用；`--events` 与 `--background` 不能同时用于前台和后台。`--timeout` 范围为 1 至 1800 秒；相同目标、正文、目录与权限的在途任务复用原任务，不重复发送；不同模型不并发写同一目录。引用回复最多保留 4,000 字符，附原任务最多 2,000 字符，超长保留首尾并标注来源；引用来源变化会标记过期。
- 只有 Grok 可以使用 `--command-dsh`，且必须给出明确的 `--cwd` 并检测到本机 DSH。子任务默认只读；只有同时传入 `--dsh-write`，且 Grok 派工块本身声明写入时，子任务才获得该目录写权限；Grok 回复中的 `write: true` 不能绕过用户授权。`--write` 仅对 DSH 或 Grok 且需明确 `--cwd` 生效。
- 模型选择先按能力、项目授权、数据可见范围和预算筛选，优先本地确定性任务，常规实现与测试默认 DeepSeek，Grok 负责方案/难点/独立复核，Codex 复核默认关闭；GPT-6.3 Astra 为受限模型，需用户手动 `--target codex-design` 或显式 `--allow-escalation`。`--lock` 记录手动锁定；`--target auto` 不允许同时指定目录、写入或指挥 DSH。
- `room status` 只读显示运行中、受阻、失败、超时、待验收、引用过期、模型规则与恢复下一步，保留底层状态；模型返回 `completed` 只表示调用结束，验收与复核结论另存。验收缺口、子任务失败/未回执或超时会明确标记并给出安全下一步，不把父任务写成已完成。
- `room status` 的 `budget` 字段已接入统一预算，返回项目/全局限额、已用、预留、超限告警及零限额与未配置区分等只读快照，缺表时不创建用量表；聊天室派发前的预算预留与结束对账使用同一预算模块，实际限额与用量也可用 `budget show` 和 `usage summary` 查看。实际派工已验证 Grok 写入→DSH 读回另写，父子超时修复有模拟测试覆盖，长时间自主接管未验证。真实模型、Grok/DSH、兼容 API 调用可能消耗额度或产生费用，文档示例不等同于所有真实服务场景均已验收。

### 备份、迁移与回滚

1.0 的 SQLite 新增表为 `usage_records`、`usage_limits`、`usage_prices`、`usage_resources`，由写入或计量操作按需幂等创建；只读查询不会建表。项目数据仍沿用原结构，`.evident` 项目备份仍为 `{ schema: 1, data }` 格式，但**不包含**队列作业、执行快照、用量/预算/价格记录、聊天室历史或密钥。完整迁移、备份清单和回滚步骤见 [Evident 1.0 迁移与回滚](docs/Evident-1.0-迁移与回滚.md)。

## 第一次走通科研流程

1. 在「工作台」点击「打开示例项目」。应用会创建独立项目，填入合成实验记录。顶部项目名称可用来确认当前项目。
2. 打开「结果分析」，选择一个数据集，点一个表格数值。先查看该数值由哪些种子汇总而来，再点其中一条打开「实验记录」。
3. 回到结果页，用「复制 LaTeX」复制表格，或点「插入论文」，随后到「论文工作室」查看表格及它的「来源记录」。装好 Python 绘图依赖后，也可以点「绘制数据」调整图样式。
4. 按 `Ctrl+L` 打开研究助手。第一次体验可在「模型设置」将 Provider 选为「本地模拟模型」，保存后用 Ask 询问当前项目有什么结果。模拟回答用于体验界面和部分工具流程。
5. 准备开始自己的研究时，在工作台点击「新建项目」。依次创建或关联实验任务、制定方案或导入已有结果，再回到结果分析和论文工作室。

## 工作台与项目

- **创建或切换**。从「工作台」新建项目。点击顶部项目名称可切换到已有项目。导入、保存方案、文献同步和论文编辑都作用于当前项目。
- **查看进度**。「今日研究」根据项目中的任务、队列及已导入结果提供下一步入口。可从工作台直接进入实验任务、结果分析或研究助手。数据补齐后再复制结论和排名。
- **定位内容**。按 `Ctrl+K` 搜索项目、文献、计划和运行记录，选中条目可跳转。研究页面上方保留最近访问的标签，`Ctrl+Tab` 可切换，鼠标中键可关闭标签。文件与终端有独立的文件标签。
- **调整空间**。按 `Alt+1` 显隐项目树，拖动分隔线调整宽度。按 `F11` 可收起左侧工作台导航。

## 文献库

| 入口 | 操作方法 |
| --- | --- |
| 添加文献 | 填写标题、作者、年份、DOI 和引用键。已有 PDF 时选择本机文件，保存后从文献列表打开。 |
| 导入 BibTeX | 在 Zotero 或其他工具中导出 `.bib`，点击「导入 BibTeX」并选择文件。导入后检查引用键和本机 PDF 路径。 |
| 同步 Zotero | 启动 Zotero 桌面端，在 Zotero 设置中开启本地 API，再回到 Evident 点击「同步 Zotero」。重复同步会更新匹配条目，项目里的阅读笔记会保留。 |
| 在线检索 | 在文献库输入关键词，点「联网检索 Crossref」，再收藏需要的条目。关键词会发送给 Crossref。 |

点击文献标题进入「文献与笔记」，可补充信息、关联本机 PDF 和编辑「我的注释 · 阅读笔记」。列表支持按文献信息和阅读笔记搜索。点击 PDF 会在独立窗口打开。Zotero 同步从本机个人库读入，附件按文献项查找，有多个 PDF 时使用第一个匹配项。Zotero 中删除的条目仍可在 Evident 项目里查看。准备投稿时可从文献库「导出 BibTeX」。

## 研究计划与日志

1. 打开「研究计划 → 待办清单」，点「添加计划」，填写研究问题、对照条件、截止日期和完成标准。可勾选完成，也可重新打开已完成的待办。
2. 到「实验任务」创建或关联目录时，用「关联待办」选中该计划。从计划到任务，可以核对要回答的问题、找到代码并查看运行结果。
3. 在「研究计划 → 研究日志」中点「新建日志」，填写 Markdown 并「保存日志」。已有 `.md` 可以通过「读取 Markdown」载入后保存。左侧可搜索和选择日志，编辑区侧边提供预览。
4. 项目级假设、进展和跨实验观察放在研究日志。只属于某个实验的图表、结果解释和运行异常可保存在任务的 `analysis/` 中。这样打开任务目录即可查看本次实验的依据。

## 科研导师

从「实验任务」选中任务后点「证据复核」，或打开「科研导师」并手动设置「研究范围」和「数据集」。

1. 在「本地证据检查」查看种子覆盖、缺失指标、同种子配对、重复运行、参数差异，以及论文结论或表格的关联变化。点击对应范围可以继续到结果页面核对。
2. 用「保存复核记录」记录当时的检查和关联运行。如后续增补种子、替换结果或修改论文，可回到该页对照新的检查和已保存记录。
3. 页面顶部用「记录决策」说明选择、原因、依据和待确认问题。在「决策与原则」页用「记录原则」写明适用条件，例如「每组使用相同数据划分和随机种子」。记录可以导出 Markdown，也随项目备份保存。
4. 「导师模式」默认「按需」。「伴随指导」会在相关问题上解释方法与理由，「简洁指导」侧重指出影响判断的证据缺口。启用后，相关已保存原则和决策标题可作为研究助手的模型上下文。

本地检查可以揭示数据或记录的缺口。因果归因、训练公平性和论文中可以主张的结论仍由研究者复核。需要对话式协助时，可在研究助手中选证据复核、科研想法评估或阶段复盘技能。

## 实验任务

实验任务回答三个问题。要做什么、文件在哪里、哪些结果已经产生。一个任务可以绑定待办、实验方案和多批导入结果。

### 创建或关联目录

1. 打开「实验任务 → 添加实验任务」。选「创建标准目录」时，选择父目录，填写任务名称和 Markdown 说明。已有代码和数据时，选「关联已有目录」并填写对应路径。
2. 如果实验分布在多个子目录，使用「扫描项目」，在预览中勾选要关联的目录。对于将持续新增实验的本机根目录，可以用「监视并发现」。
3. 选中任务后，查看「任务说明」「脚本」「数据」「日志」「图表」「分析」或「全部文件」。扫描会识别任务说明、Python 脚本、结果文件或标准子目录，支持实验分组下的二级目录。单任务文件列表上限为 1,000 项。
4. 在任务说明中写下目标、运行命令、随机种子和验收项。「复制给 Codex」会复制该任务的说明、目标目录和产物约定，供你粘贴到开发会话。

推荐结构如下。已有任务可继续使用原目录结构，应用通常优先读取 `TASK.md`，并兼容 `plan.md`、中文任务文件名和 `README.md`。

```text
DemoTask/
  TASK.md
  train.py
  results/
  analysis/
  figures/
  logs/
```

`状态：已完成` 或 `Status: done` 可用于自动判断任务是否完成。没有状态行时，可用 Markdown 待办清单。任务也会参考关联队列和近期运行状态。手动标记后使用「恢复自动判断」可解除手动状态。实验是否真的满足科学验收标准，可在任务说明和证据复核中核对。

### 使用远程任务与镜像

1. 在「文件与终端」先连接服务器，再回到「实验任务 → 添加实验任务」，选择对应 SSH 主机并关联远端实验目录。
2. 在任务详情点「检查远程结果」查看文件数量，或点「手动同步」将文件拉到本地镜像。同名文件内容更新时会另存版本，已有镜像历史仍可查阅。
3. 需要定期拉取时，填写分钟间隔并点「定时同步」。`0` 可停用。定时同步依赖应用运行且 SSH 连接可用。断开后仍可打开已有本地镜像。
4. 在「数据」中点「导入 文件名 到分析」。在线时读取远端当前文件，离线时读取已同步到镜像的版本。同步和刷新负责更新文件清单，实验记录需要确认导入。
5. 结果报告和绘图归档写到远程任务对应的本地镜像。需要把报告或图表放回服务器时，从文件与终端检查目标路径后再传输。

在「分析」中点「添加 GPT 分析」，可将现有 Markdown 报告粘贴并保存到实验目录。也可从结果页直接生成报告。

## 实验方案

实验方案把一个任务拆成按数据集、种子和方法配置排列的运行清单。适合消融实验、参数敏感性实验和需要补跑的大批量自定义实验。

### 设置实验范围

1. 在任务详情点「实验方案」，或从侧边栏打开「实验方案 → 新建方案」。填写名称并关联已有任务。
2. 选择「消融实验」「参数敏感性」或「自定义实验」。填实验脚本实际读取的数据集参数名，例如 CLI 接收 `--dataset Demo` 时填 `dataset`。只有单数据集方案可以留空。
3. 在「数据集与随机种子」中逐个加数据集及种子，例如 `Demo` 和 `1,2`。在「方法与配置」中给每个变体填写唯一名称与参数 JSON，例如 `Full` 使用 `{"weight":1}`，`Drop` 使用 `{"weight":0}`。
4. 检查预览中的实际参数和总次数。上例会生成四次运行。点「确认范围并保存方案」。也可用研究助手先拟定范围，再在 Agent 确认卡片中保存到选定任务。

### 在本地队列执行和续跑

1. 本地任务的方案可点「选择 Python 脚本」。核对路径与 SHA-256，再点「提交下一批」确认运行。本地每批最多 100 次，队列串行执行。
2. 从「运行明细」或「查看运行队列」打开具体尝试。已验证结果、版本待核对、配置冲突和在途项会被跳过。版本待核对或配置冲突时，先点对应记录查看数据集、参数、种子与版本。
3. 修复环境或输入后，勾选「同时重试失败项」，再次提交。已成功项保留，失败日志可在队列中查看。脚本内容已变化时，请使用可区分的新方案，例如改方法名或关联新任务，再绑定新版脚本。

### 在终端执行或运行远端方案

1. 点「导出运行清单」和「导出批量脚本」，得到 `study-manifest.json` 和 `run_study.py`。将它们放到已有训练脚本的环境中。远端方案在该服务器的终端执行，本地方案也可以走此方式。
2. 先预览，再只执行一次试跑。下面以 `train.py` 为例。

   ```bash
   python run_study.py --manifest study-manifest.json --script train.py --output results/study-runs
   python run_study.py --manifest study-manifest.json --script train.py --output results/study-runs --execute --limit 1
   ```

3. 确认试跑的参数、日志与输出目录后，可移除 `--limit`。需要并行时加 `--workers 2`，按实际资源可加 `--devices 0,1`。每次尝试在独立目录执行，训练脚本应能从那里定位数据，并避免把所有尝试写到同一个绝对输出文件。
4. 补跑时继续使用原输出目录，追加 `--retry-failed`。已有匹配的成功记录会复用。每次尝试保留标准输出和错误日志，失败时可查看相应尝试目录。
5. 将生成的 `results-*.jsonl` 导入原项目、原任务，方案会显示已匹配记录。远程任务可以先同步文件，也可以在线从任务数据页导入。未绑定脚本版本的结果会显示「已导入，版本待核对」。累计 JSONL 中带 `attemptPath` 的相同尝试只登记一次，首次导入记录和排除状态会保留。

## 文件与终端

这一页适合编辑脚本、传输数据、运行命令和查看本机或服务器状态。也可用右上方的双栏入口打开旧版文件工具。

### 连接与传输

1. 本地工作时，点文件夹图标选择项目根目录。只需打开一个文件时，按 `Ctrl+O`。
2. 点击「SSH 连接与目录映射」，填主机、端口、用户名和认证方式，或粘贴 SSH 登录命令后核对解析结果。密码登录使用密码，私钥登录选择本机私钥，必要时输入口令。首次连接时请对照服务器提供的主机指纹。
3. 设置本地根目录和远程绝对路径，点「应用映射」。从左侧切换「本地」「远程」或「双树」。双树模式可拖拽文件或目录到另一侧，也可用右键菜单发起传输。
4. 从「传输队列」查看进度、错误、取消或重试。遇到同名文件先检查方向、路径和冲突，再决定是否覆盖。要让每次本地保存后按相对路径上传，可在目录映射中主动勾选「本地保存后自动上传」。默认关闭。启用保存凭据前确认这是你信任的电脑。

### 编辑、运行和监控

- **编辑文件**。点击文件树中的脚本或文本，检查标签上的来源标记，再编辑并用 `Ctrl+S` 保存。CSV、Markdown、图片和 PDF 可预览，PDF 在独立窗口打开。外部改动或 SSH 断开时，先核对版本与主机，再继续保存。
- **交互终端**。按 `Alt+F12` 显示或收起终端，按需新建本地或远程终端标签、分屏或最大化。右键目录可在相应位置打开终端，`Ctrl+End` 可回到最后一行。
- **运行单个 Python 脚本**。打开脚本、点「配置运行」，选择目标、Python 解释器、工作目录、参数、环境变量及 GPU，再按 `Shift+F10` 运行。终端运行用于交互调试。要让 stdout 的数值 JSON 自动登记为实验记录，请使用实验中心或实验方案。
- **查看日志**。使用「跟踪日志」打开增长中的日志，大文件也可查看末尾新增内容。从终端的「收藏」保存常用命令，使用 `{参数名}` 建模板，填写后核对目标并点击「发送到终端」。命令内容会留存在本机记录中，密钥请通过专门的凭据入口提供。
- **查看 GPU**。在终端 GPU 面板查询当前目标机器，依赖目标环境的 `nvidia-smi`。远端计算进程可显示用户名、PID、占用显存和运行时长。信息因权限或进程退出而不可用时会标记为未知。

关闭应用或断开 SSH 前请核对仍在运行的任务。需要运行跨越断线的长实验时，可在服务器上使用 `tmux` 等会话工具并记录日志路径。

## 实验中心

「实验中心」可以导入已有记录，或直接调用本机 Python 测试一组参数。上方设备区在可用时显示本机 NVIDIA GPU 状态，下方的「任务队列」和「实验记录」分别用于查看执行过程和已入库数据。

### 运行一个可复现的本地实验

将下面的合成脚本保存为 `train.py`。它既能用于实验中心，也能用于上面的 `Demo` 实验方案。实验中心使用 `PATH` 中的 `python`，以脚本目录为工作目录。

```python
import argparse
import json

parser = argparse.ArgumentParser()
parser.add_argument("--seed", type=int, required=True)
parser.add_argument("--dataset", default="Demo")
parser.add_argument("--weight", type=float, default=1)
args = parser.parse_args()

score = 0.65 + 0.1 * args.weight + 0.01 * (args.seed % 10)
print(json.dumps({"ACC": round(score, 4)}))
```

1. 在「实验中心」点「启动实验」，选择可信的 Python 脚本，指定数据集 `Demo`、方法 `Full`、种子 `1,2` 和一个已有的本地实验任务。
2. 参数 JSON 填 `{"weight":1}`，或者用 `{"weight":[0,1]}` 生成参数网格。与两个种子组合后分别是两次或四次运行。应用把种子作为 `--seed` 传递，数据集和方法名默认是记录标签。脚本需要数据集参数时，在参数 JSON 中补上 `{"dataset":"Demo","weight":1}`，或通过实验方案设置数据集参数名。
3. 点「加入队列」，核对确认对话框。脚本的标准输出可以打印训练进度，最后一行须为非空的有限数值指标 JSON。队列逐项执行，每批最多 100 次。
4. 切到「任务队列」，点某项查看错误和末尾日志。排队或运行中的任务可停止，结束或中断的任务可从详情打开「重新运行」。同时使用实验方案时，建议在方案页补跑，以继续沿用原方案范围和脚本版本。
5. 在「实验记录」查看有效记录、历史版本和已排除记录。点击记录可检查命令、参数、版本和来源，或切换是否参与统计。脚本运行期间内容变化时，该次任务保留日志并标记失败。

## 导入实验结果

已有 CSV、TSV、JSON 或 JSONL 时，可以从「实验任务 → 数据」导入，也可在「实验中心」或「结果分析」点「导入结果」选文件。导入前先检查预览里的数据集、方法、种子、指标和关联任务，再点「确认导入」。

### 文件格式

文件使用 UTF-8。必填 `dataset`、`method`、`seed` 和至少一项数值指标。CSV 支持中文表头「数据集」「方法」「随机种子」。自定义参数用 `param.` 前缀。`version` 可填提交号、脚本摘要或实验版本标签。

```csv
dataset,method,seed,ACC,NMI,param.lr,version
Demo,Full,1,0.76,0.51,0.001,rev1
Demo,Full,2,0.77,0.52,0.001,rev1
Demo,Drop,1,0.66,0.40,0.001,rev1
Demo,Drop,2,0.67,0.41,0.001,rev1
```

JSON 支持单条对象、对象数组或包含 `runs` 数组的对象。JSONL 每行一个对象。指标用 `metrics`，参数用 `params`，也可以带上实际执行命令。

```json
{"dataset":"Demo","method":"Full","seed":1,"metrics":{"ACC":0.76},"params":{"weight":1},"command":"python train.py --seed 1 --weight 1","version":"rev1"}
```

每次最多 20,000 条。直接选择本机文件的大小上限为 30 MiB，通过任务数据页或文件与终端导入的上限为 12 MiB。建议按任务和批次拆分长表。

### 任务关联和历史版本

- 默认保留文件自带的任务 ID，无任务 ID 的普通记录可以归到当前任务。在确认框中可显式变更普通记录的任务。来自批量脚本的方案结果需导入原任务、原方案，并匹配计划中的种子、方法和参数。
- 应用按「任务 + 数据集 + 方法 + 种子」标识一次运行。同一个文件内该组合必须唯一。不同配置用不同方法名，例如 `Full-lr0.001` 和 `Full-lr0.01`。否则重新导入时会被视为原记录的新版。
- 普通结果重新导入后，最新未排除的记录参与统计。以前的记录可以在实验中心找到，排除最新版后会使用上一条可用记录。
- 源文件变化时，任务详情会提示当前文件和已导入版本不同。确认变化后重新导入。点开具体记录可核对来源路径、原始文件 SHA-256、导入时间、行号和参数。批量运行结果还可用尝试路径定位日志。

## 结果分析

1. 建议从实验任务点「结果分析」，这样只汇总当前任务。侧栏进入后可用「查看全部记录」切换到项目总览。项目总览会按方法合并不同任务，适合看总体分布，正式对比请先核对范围。
2. 选择数据集及指标，检查结果表。均值基于该指标有有效值的运行，标准差为样本标准差。只有一次有效运行时省略标准差。点击指标表头可切换最大化或最小化方向，加粗使用舍入前的均值判断。
3. 点击单元格打开「结果溯源」，查看参与汇总的记录。再点某个种子，可追踪参数、命令、脚本版本、来源文件和历史状态。
4. 在「配对比较」中选择两种方法及指标。配对使用同任务、同数据集、同种子，显示胜、平、负和配对差值。双侧精确符号检验只使用非平局配对，报告的 p 值未做多重比较校正。请核对数据划分和种子独立性。
5. 在「消融实验」中选择完整方法作基线，比较每个变体的全记录均值差和共同种子的配对平均差。样本覆盖不一致时，这两个差值可以不同，配对数也应随结果一起报告。
6. 用「原始记录」导出有效运行明细，用「复制 LaTeX」或「插入论文」处理表格。图形可导出 SVG，或点「绘制数据」进入科研绘图。点「生成 Markdown 报告」可得到均值、标准差和消融对照，已关联任务时写入其 `analysis/` 目录。

需要额外的文字解读，可以先看结果页的本地检查，再选择 DeepSeek 深入分析。发送前请核对研究问题、结果汇总与检查摘要是否适合提供给外部模型。

## 科研绘图

从「科研绘图 → 选择 CSV」或拖入 CSV、TSV，也可从任务的数据页点「绘制 文件名」或从结果分析点「绘制数据」。从任务进入时会带入数据来源和任务，归档前仍可核对目标。

| 图型 | 准备的数据与设置 |
| --- | --- |
| 折线图 | 选择横轴和一个或多个指标列。可按方法分组，适合迭代轮次、超参数或时间的变化趋势。 |
| 分组柱状图 | 选择类别横轴、指标列与可选分组。适合比较不同方法或数据集的指标。 |
| 鲁棒性曲线 | 横轴选择噪声比例或扰动强度，纵轴选择指标，分组选择方法。同一水平的重复记录可显示均值和样本标准差。 |
| 散点图 | 选择数值横轴及指标列，按需选择分组。可在绘图设置中打开「误差范围」。 |
| t-SNE | 选择数值特征列作为输入，可选类别列用于着色。支持 3 至 12,000 行。按样本量调整 perplexity。 |

1. 在「绘图设置」选择列和分组，按需设置颜色、标记、图例、字体、标题、轴标签、图尺寸和误差范围。点「绘制图形」预览。更改配置后重新绘制，点「保存样式」可将当前样式保存在项目中。
2. 画布顶部的 PNG、PDF 和 SVG 按钮可导出图形。论文排版常用 PDF 或 SVG，演示文稿可以使用 PNG。
3. 绑定实验任务后，用「归档到当前实验」将图、绘图配置 `.plot.json` 和重绘脚本 `.plot.py` 写入 `figures/`。之后从该任务的「图表」打开配置，可以继续编辑或重绘。远程任务归档到本地镜像。
4. 需要 DeepSeek 调整样式时，先配置密钥，再在「DeepSeek 绘图助手」描述目标，按需选择参考图，点击「调整并绘制」。外部服务接收文字、列名、配置和你选择的参考图，数据行由本地 Python 绘制。

## 三线表速绘

1. 打开「三线表速绘」，在「LaTeX 表格代码」中粘贴 `tabular` 环境，或者先修改内置示例。
2. 在预览边查看表头、合并单元格、数学符号和换行，边调表头行数、字号和列距。常见 `booktabs` 表格以及部分 `\multicolumn`、`\multirow` 和行内数学公式可预览。复杂宏和嵌套环境建议在论文的 LaTeX 编译环境处理。
3. 用「复制图片」将预览粘贴到幻灯片，或「导出 PNG」。要保留可编辑源码，点击「复制代码」。要让论文中的表格与实验数据关联，请从「结果分析」点击「插入论文」。

## 论文工作室

1. 打开「论文工作室」，在「LaTeX 源码」粘贴或撰写正文。要引用文献，先将光标放在正文位置，再在右侧「插入文献引用」点击对应条目，插入引用键。
2. 在结果分析选定任务、数据集、指标方向和精度，点击「插入论文」。返回论文工作室，在「表格复核」展开「来源记录」，即可看到当时使用的实验运行。
3. 数据更新后，表格会提示「需要复核」。检查结果后可点「使用最新结果更新」。对显示「手动修改」的表格，请对照当前数据更新你希望保留的编辑。
4. 选中一条完整正文结论，点「关联原句」，选择支撑数据集和指标，再确认关联。后续原句或有效记录变化时，在「结论溯源」点「复核结论」，检查新证据是否仍支持当前措辞。
5. 点「导出 .tex」保存源码，在文献库点「导出 BibTeX」保存 `.bib`。将两份文件交给你的 LaTeX 工具编译。项目备份另外保留表格快照和结论关联。

## 研究助手

0.8.0 版会把当前实验任务和数据集一并传给助手。分析多个数据集时，先在结果分析页选定一个，或在命令行 `chat send` 时传入 `--task ID --dataset 名称`。仅用文字提及数据集不会切换侧栏选择。多项结果可选且范围不明确时，软件会提示选择。

同一轮提问中的多次模型请求会合计用量。服务没有报告用量时会显示估算，字段不全时可能只显示部分数值。若工具重复失败或六轮调用后仍没有答复，助手会停止并撤销未确认的提案。请先查看操作记录，避免重复执行。

「多模型聊天室」将复核与人工验收分开。看到「需核对」时，先检查工具失败、证据缺失或截断说明。引用回复最多保留 4,000 个字符，另行勾选的原任务最多保留 2,000 个字符，超长部分会保留首尾并标记来源。重新复核会清除上一次人工验收。

### 配置模型

1. 在任意工作区按 `Ctrl+L`，或点右侧「研究助手」，打开 SideChat。点击顶部齿轮「模型设置」。
2. 选 Provider。想体验界面就选「本地模拟模型」。实际使用可以选择 DeepSeek、OpenAI-compatible 或 Ollama 等兼容服务，填对应的 Base URL、Model ID 和所需 API Key。
3. 点「保存设置」，再点「测试连接」。已保存加密密钥时，更新模型或地址可让 API Key 留空。默认 DeepSeek Base URL 为 `https://api.deepseek.com`，默认 Model ID 为 `deepseek-flash`。可用模型以服务账户为准。
4. DeepSeek 密钥由研究助手、DeepSeek 绘图助手和专用结果分析共用，也可在「项目设置」中保存。其他 Provider 密钥分别保存。实际模型请求和连接测试可能产生费用。

### 选模式与上下文

| 模式 | 用法 |
| --- | --- |
| Ask | 查询项目、实验任务、队列和结果，核对指标或同种子比较。可定位或打开对应页面。 |
| Plan | 先核对数据集、种子、基线、参数和计算预算，再生成可编辑的方案、参数建议或脚本草稿。 |
| Agent | 在查询之外可提出保存实验方案、登记已有本地目录、记录研究计划或导师决策、归档结果报告等操作。生成结束后，检查卡片中的项目、任务及写入内容，再点击「确认」或「取消」。 |

在输入框输入 `@`，可引用当前实验、实验结果或具体任务。输入 `/` 可选择内置技能。`/ablation-study` 用于核对完整基线、逐项消融和同种子对照，`/parameter-sensitivity` 用于设计取值、扫描规模和预算。也可以使用证据复核、科研想法评估及阶段复盘技能。保存方案后，从实验任务或实验方案页继续运行。脚本执行、SSH、远程同步和数据导入由相应页面操作。

顶部「新建对话」会创建独立会话。「历史记录」可搜索、打开、重命名和删除当前项目的会话。正在生成时可停止。使用外部模型时，所选服务会接收你发送的问题、会话上下文、引用的研究信息和相关工具结果，请先确认可以共享的范围。

## 项目设置与迁移

1. 打开左侧「项目设置」进入「项目与存储」，可重命名当前项目、保存 DeepSeek 密钥，或点击「打开数据目录」定位本机 `research.sqlite`。
2. 点击「导出项目备份」，保存 `.evident` 文件。备份包含实验记录、任务目录引用、研究计划、日志、导师记录、实验方案、文献与阅读笔记、论文、表格和结论关联。
3. 换电脑前另行备份实验目录、镜像、脚本、原始数据、图表和 PDF。单项目备份中的文件主要按路径引用。队列日志、研究助手会话历史和密钥也需分别处理。项目备份是明文，可能含实验命令和路径。
4. 在新电脑的「项目设置」点「从备份恢复为新项目」，选择 `.evident`。恢复后核对文件路径和 SSH 目录，按需重新绑定脚本和连接，并在应用内配置模型密钥。API Key 使用本机系统加密服务保存。

## 快捷键

| 快捷键 | 操作 |
| --- | --- |
| `Ctrl+K` | 查找项目、任务、文献、计划和记录 |
| `Ctrl+L` | 打开或聚焦研究助手 |
| `Ctrl+/` | 打开快捷键列表 |
| `Ctrl+Tab` | 切换最近访问的研究页面 |
| `Alt+1` | 显示或隐藏项目树 |
| `F11` | 切换工作台导航显示 |
| `Ctrl+O` / `Ctrl+S` | 在文件与终端中打开本机文件 / 保存当前文件 |
| `Shift+F10` | 按运行配置执行当前 Python 文件 |
| `Alt+F12` | 显示或收起终端 |

## 常见问题

| 现象 | 检查方法 |
| --- | --- |
| 首次启动停在 Electron 下载 | 保持网络连接。也可在项目目录运行 `npm.cmd exec -- electron --version`，能打印版本后再运行 `npm.cmd start`。 [Electron 安装文件](https://github.com/electron/electron/releases) |
| Python 任务或绘图启动失败 | 检查 `python --version` 是否是预期解释器、依赖是否装在该环境。队列任务打开「任务详情」看失败日志，终端运行还要核对工作目录和目标主机。 |
| 远端数据页看不到新文件 | 核对任务绑定的 SSH 主机和目录，连接后点「检查远程结果」或「手动同步」。离线时会显示最近同步到镜像的资料。 |
| 更新 CSV 后统计还是旧的 | 检查是否只刷新或同步了文件。在任务「数据」中选择正确版本，确认重新导入后进入结果分析。 |
| 方案剩余项无法提交 | 展开运行明细，检查是否为排队中、配置冲突、版本待核对或需人工复核。确认是失败项且脚本仍为绑定版本时，勾选「同时重试失败项」。 |
| Zotero 同步失败 | 确认 Zotero 正在运行且本地 API 已启用。从文献详情打开 PDF 时检查附件是否已下载到本机。 |
| 模型测试返回 401 或 429 | 401 时检查 Provider、地址、Model ID 和所用密钥。429 时检查服务商额度或请求频率。 |
| 论文表格或结论出现复核提示 | 查看来源记录，检查有效运行、任务范围和原句是否有变化。核对后使用更新表格或复核结论入口。 |
