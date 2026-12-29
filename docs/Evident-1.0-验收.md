# Evident 1.0 独立验收记录（本机）

本轮为文档校正轮：只改文档，不修改业务代码与现有测试，保留已有改动。最新自动化日志保存在 `.local/agent10-s3`；`.local/agent10-s2` 的 React SSR 模拟 26/26 仍为上一轮结果，本轮未重跑。未安装依赖、未发布、未联网、未读取用户库/凭据/私有材料、未做真实 SSH/SFTP/GPU 调用；实际聊天室派工验证过 Grok 写入→DSH 读回另写，长时间自主接管未验证。以下结果以本机实际运行与 `.local/agent10-s3` 最终日志为准，并区分**实测**、**模拟**与**未验证**。

## 1. 结论摘要

- **实测通过**：前端生产构建 `npm run build` 退出码 0；全量 Node 自动化 271 项全部通过、0 失败、0 跳过（`.local/agent10-s3/tests.log`、`summary.txt` 中 `nodeTest 0`），覆盖预检、执行计划/确认/防重、恢复、用量预算、聊天室派工、结论引用核对、绑定方案导入与父子超时模拟等。
- **模拟通过**：桌面主进程/preload IPC 与执行链路隔离联调 `tests/execution-desktop.cjs` 退出码 0（`.local/agent10-s3/execution.log` 输出 `OK execution-desktop`，使用临时库、合成脚本、真实服务与队列，以及 Electron 主进程/preload 桩，不启动真实窗口）；`.local/agent10-s3/summary.txt` 中 `mockIPC 0`，上一轮 `.local/agent10-s2/mock-ipc-direct.log` 直跑 `budget-ipc` 3/3 通过。
- **Electron 真实窗口未验证（环境受限）**：`.local/agent10-s3/study.log` 记录 Playwright `_electron.launch` 启动真实入口 `electron .` 报 `Process failed to launch!`，`.local/agent10-s3/summary.txt` 为 `electron 1`；上一轮 `.local/agent10-s2/electron-qa.log` 与 `study.log` 同样记录进程启动后约 80ms 结束、标准输出为空，隔离直启也未生成用户数据（`electron-direct-out.log`、`electron-direct-err.log`）。按“不重试 Electron 启动”的约束未再尝试，改为上一轮完成的本地 React 首屏渲染模拟。该失败更像当前受限宿主拒绝或无法维持 Electron 启动，**不能据此认定是 1.0 应用缺陷**；源码检查也未发现可证实的启动阻塞缺陷，但**真实桌面启动/窗口未被证实通过**。
- **模拟通过（首屏渲染，上一轮结果）**：上一轮使用本地 esbuild + `react-dom/server` + 合成项目/方案数据渲染 `ExecutionPanel` 与 `UsageBudget`，退出码 0；`ExecutionPanel` 14 项断言、`UsageBudget` 12 项断言全部命中（`.local/agent10-s2/ssr-report.json`、`ssr-execution.html`、`ssr-usage-budget.html`），本轮未重跑。SSR 不执行 `useEffect`，因此 `UsageBudget` 仅验证初始加载态首屏与限额/价格表单骨架；数据加载后的汇总、预留/对账、编辑保存由单元测试与模拟 IPC 覆盖。
- **实际派工**：已实际运行 Grok 写入→DSH 读回另写；父子超时修复有模拟测试覆盖（`tests/room-lead-timeout.test.cjs` 3 项）；**长期自主接管/无人接管未验证**。

## 2. 启动入口

- **桌面源码入口**：`npm start` 执行 `npm run build && electron .`。`package.json` 的 `main` 为 `desktop/main.cjs`；主进程创建 `BrowserWindow`（`sandbox: true`、`contextIsolation: true`、preload 为 `desktop/preload.cjs`）并 `loadFile` 加载 `dist/index.html`。IPC 通道 `request`、`usage-budget`、`execution` 均校验来源为当前窗口主帧。测试模式可用 `EVIDENT_TEST_DIR` 指定隔离用户数据目录，配合 `EVIDENT_HEADLESS=1` 隐藏窗口（`tests/execution-desktop.cjs` 即走此入口）。
- **命令行入口**：`node bin/evident.cjs`（或 `npm run evident -- ...`），与桌面共用领域层与 SQLite 数据。
- **说明**：生产构建与隔离 IPC/领域链路已在本机通过；`npm start` 的 Electron 窗口启动因上述环境限制未在本轮验证通过，需在正常桌面宿主复测。

## 3. 检查结果

| 检查 | 方式 | 结果 | 证据（相对路径） |
| --- | --- | --- | --- |
| 前端构建 `npm run build` | 实测 | 通过，退出码 0 | `.local/agent10-s3/build.log`、`summary.txt` |
| Node 自动化 `tests/*.test.cjs` | 实测（已有最新日志） | 271 项，通过 271，失败/跳过 0 | `.local/agent10-s3/tests.log`、`summary.txt` |
| 桌面执行链路与 IPC 桩 `tests/execution-desktop.cjs` | 模拟 | 通过，退出码 0 | `.local/agent10-s3/execution.log`、`summary.txt` |
| `budget-ipc` 模拟 IPC | 模拟 | `summary.txt` 记 `mockIPC 0`；上一轮直跑 3/3 通过，退出码 0 | `.local/agent10-s3/summary.txt`、`.local/agent10-s2/mock-ipc-direct.log` |
| Electron 真实入口/Playwright 启动 | 实测尝试 | 失败：`electron 1`，报 `Process failed to launch!`，输出为空 | `.local/agent10-s3/study.log`、`summary.txt`、`.local/agent10-s2/electron-qa.log` |
| Electron 隔离直启（上一轮，独立用户数据目录与工作区 TEMP） | 实测尝试 | 失败：立即退出，无 stderr/stdout，未生成用户数据 | `.local/agent10-s2/electron-direct-out.log`、`electron-direct-err.log` |
| React 首屏 SSR：`ExecutionPanel` + `UsageBudget` | 模拟（上一轮） | 通过，26/26 断言，退出码 0；本轮未重跑 | `.local/agent10-s2/ssr-entry.jsx`、`ssr-bundle.cjs`、`ssr-report.json`、`ssr-*.html` |
| 实际聊天室派工 Grok 写入→DSH 读回另写 | 实测 | 已运行并验证交接 | 派工记录（本机临时数据） |
| 正式安装包/签名、真实 SSH/GPU、长期自主接管 | 未验证 | 未执行 | — |

补充：上一轮 `.local/agent10-s2` 中直接用 `node --test <file>` 复跑时曾因宿主命名管道/子进程限制报 `spawn EPERM`（`mock-ipc-rerun.log`），改为直接运行同一测试文件后 3/3 通过；最新 `.local/agent10-s3` 已记录全量 Node 自动化 271/271 通过，不再存在该失败。这些限制不代表产品测试失败。

## 4. 费用口径

- **分账展示**：API 付费费用、订阅额度、本地模型 token、实验 GPU 时间分别统计；订阅只记录请求/token，**不折算或推算剩余付费额度**；不把未知费用写成零。
- **统一账本**：使用同一 `research.sqlite` 中按需幂等创建的用量/限额/价格/资源表；记录请求、所属任务与执行阶段、供应商、配置型号与实际返回型号、输入/输出/缓存读写 token、估算标记、耗时、价格版本、币种与状态；不保存提示词或回复原文。
- **计价规则**：金额以微单位等整数口径结算，按价格版本快照计费；缓存读/写分别计价且不重复累计；响应缺 usage 时标为估算并按估算计费，仍未知则保持未知；失败、取消、流式中断、超时保留已发生用量或未知费用，并保留已预留占用；重启对账将失联预留标为中断且可再次按实际结算。
- **预算控制**：支持单次请求、任务周期、项目周期限额，另设最大请求数、最大步数、重试上限；请求前原子预留、结束后按实际对账，并发不超卖；严格金额上限下零预算阻止付费请求，价格/上界/币种未知时请求前暂停；本地模型与订阅不受金额门槛阻断；复核单独计费并计入同一任务预算；不自动购买、不重置额度、不无条件切换付费服务。
- **已验证样例**：`100+200=300`、缺 usage 估算、缓存不重复累计、并发争抢不超卖、流式取消保留估算、重启对账、失败保留预留与未知费用、复核单独计费、零预算零付费请求等均在 271 项测试日志中可见。

## 5. 升级、回滚与相关文档

- 升级前备份、1.0 迁移步骤、旧执行许可失效与回滚流程见 [Evident 1.0 迁移与回滚](Evident-1.0-迁移与回滚.md)。
- 日常使用与入口说明见 [使用手册（README）](../README.md)；版本沿革与完整验收背景见 [开发日志](../DEVELOPMENT_LOG.md)；需求与验收项见 [1.0 开发任务书](Evident-v1.0-Grok-开发任务书.md)。

## 6. 主要缺口与未执行项

1. **真实 Electron 桌面未验证通过**：本机受限环境无法启动 Electron 窗口，`npm start` 的实际界面、真实 preload/IPC 往返、窗口交互与端到端流程未证实；需要在正常桌面宿主复跑 `npm start`、`node tests/desktop.cjs`、`node tests/study.cjs` 等。未发现可证实的 1.0 桌面入口阻塞缺陷，但不能用构建通过、IPC 桩或 SSR 代替真实桌面通过。
2. **部分桌面能力未闭环**：按 [迁移与回滚](Evident-1.0-迁移与回滚.md) 记录，目前没有独立的预算/价格设置页（限额/价格表单位于助手侧栏的 `UsageBudget` 组件）；`room status` 的 `budget` 字段已接入统一预算只读快照（限额、已用、预留、超限告警，缺表不建表），实际限额也可用 `budget show`/`usage summary` 查看；`execution show --conclusions` 与 `execution import --study --file [--apply]` 已接入 CLI，但结论引用校验与导入冲突归并尚未接入桌面导入/论文页面。
3. **未做的真实验证**：未执行正式安装包构建、代码签名与安装升级/回滚演练；未做真实 SSH/SFTP/GPU 调用或联网检索；未验证长期自主接管/无人接管。实际派工已验证 Grok 写入→DSH 读回另写，父子超时修复有模拟测试覆盖；不能据此宣称长时间自主运行已通过验收。
