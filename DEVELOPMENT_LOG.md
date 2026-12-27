# Evident 开发日志

日常操作见 [使用手册](README.md)。这里记录版本沿革、开发环境、回归范围和本地构建方式。

## 分支

| 分支 | 对应阶段 |
| --- | --- |
| [`feature/v0.8-agent-reliability`](https://github.com/HSEZCZYW/Evident/tree/feature/v0.8-agent-reliability) | 0.8.0 研究助手、模型协作和 CLI 可靠性 |
| [`feature/v0.7-research-mentor`](https://github.com/HSEZCZYW/Evident/tree/feature/v0.7-research-mentor) | 0.7.0 科研导师、实验方案和可追溯续跑 |
| [`feature/v0.6-sidechat`](https://github.com/HSEZCZYW/Evident/tree/feature/v0.6-sidechat) | 0.6.0 SideChat 研究助手 |
| [`main`](https://github.com/HSEZCZYW/Evident/tree/main) | 0.4.0 全局深色工作区 |

## 版本记录

### 0.8.0 开发版 · Agent 可靠性

- 侧栏和 CLI 传递任务与数据集。未指定且存在多个候选时，引用和分析工具会要求明确数据集。当前引用优先于可截断的摘要。
- 助手逐次保存用量，保留失败或取消之前收到的记录。连续重复报错、六轮仍未取得最终答复、只收到空答复都会报告失败，撤销本轮未确认操作。
- 聊天室分别记录进程状态、复核意见和人工验收。引用过长时保留首尾、截断提示及来源。自定义 API 用量会标明是否为估算。
- Windows CLI 用当前用户的 DPAPI 保存新密钥。桌面沿用 Electron safeStorage，两端都能识别两种格式。旧格式的 CLI 读取仍需要 Electron 能正常启动。
- 从仓库根目录运行 `npm test` 和 `npm run build`。随后用 `node tests/sidechat.cjs` 检查工具调用和用量，用 `node tests/room-desktop.cjs` 检查本地模拟接口、两端密钥互读、截断引用、验收与撤销。可通过 `EVIDENT_TEST_EXE` 为后者指定解压版可执行文件。全程使用临时数据目录。

### 0.7.0 开发版 · 失败续跑与结果追溯

在已验收提交 `4bd7bb0` 的基础上补查本地队列续跑、远程结果关联和历史版本。

- 本地队列验证脚本在运行前后的 SHA-256。运行期间内容变化的任务保留失败日志，结果不入库。
- 在线结果导入读取 SFTP 当前文件，离线导入读取镜像。两条路径共用原始字节哈希和逻辑来源的处理，远端文件尚未同步时也可以正确定义当前导入版本。
- 批量 JSONL 包含实验方案、原任务和尝试路径。导入校验方案范围和参数，同一个尝试的重复导入保留记录 ID 和排除状态。尝试路径同时用于定位批量日志。旧导出缺少 `attemptPath` 时仍可按原文件格式导入。
- 合成回归覆盖四项运行中单项失败后补跑、队列日志保留、实际批量脚本生成 JSONL、同一结果在线与离线导入、镜像历史、排除状态及备份恢复。

本轮通过 92 项 Node 自动测试、源码构建、实验方案桌面验收、本机 SFTP 工作流验收和通用桌面验收。验证使用临时项目、合成数据和回环服务。源码构建有 Vite 分包体积提示。

### 0.7.0 · 科研导师与实验方案

- 新增本地证据复核、研究决策、科研原则和检查快照，并提供证据复核、科研想法评估及阶段复盘三种研究助手技能。
- 新增与实验任务关联的方案、脚本版本绑定、串行队列提交和可导出的并行批量运行清单。科研导师与方案记录随项目备份保存。
- 远端 GPU 面板加入计算进程的用户名、PID、显存和运行时长。
- 科研导师的设计参考 [Ducktor](https://github.com/HKUSTDial/Ducktor) 的科研导师理念。Evident 实现和记录由本项目独立维护。

### 0.6.0 · SideChat

- 增加跨页面研究助手，聊天按项目保存，支持流式回答、停止、会话搜索和重命名。
- 提供 Ask、Plan、Agent 模式、工具确认卡片、任务上下文引用、消融与参数敏感性技能。「今日研究」根据本机任务和结果提供下一步入口。
- 研究助手改为直接使用应用内配置的模型接口。换机时可直接配置模型，无需安装 DSH。DeepSeek 密钥与专用分析及绘图助手共享。

### 0.5.0 · 科研工作流

- 新增二级实验目录发现和本地文件监听，统一任务状态与队列关联。
- 结果按任务、数据集、方法和种子记录，增加来源路径、原始文件哈希、导入时间、历史版本和重新导入提示。远程任务支持手动同步、定时同步和本地镜像。
- 增加独立消融表、Markdown 分析报告、散点图与误差棒，支持将图表、配置和重绘脚本归档到实验目录。
- 该版本的原始开发和验收记录见 [0.5.0 开发报告](DEVELOPMENT_REPORT.md)。

### 0.4.0 · 全局深色工作区

研究模块统一采用深色工作区，加入项目面板、页面标签和快捷键。导出的图表与论文表格采用适合文档的背景。

### 0.3.0–0.3.1 · 文件与终端

加入本地和远程文件树、双树编辑和传输、Python 运行配置、可分屏终端、命令收藏、日志跟踪、GPU 查询及独立 PDF 窗口。0.3.1 完善编辑区布局、文件来源标记、连接切换和保存冲突处理。旧版 SSH 两栏工具继续提供入口。

### 0.2.0 · 初期工作流

集合 SSH/SFTP、实验任务目录、Markdown 研究日志、Zotero 本地库同步、CSV 科研绘图、DeepSeek 绘图助手和 LaTeX 三线表预览，形成项目到论文的基本流程。

## 本地开发与验收

开发环境采用 Windows x64、Node.js 24 和系统 Python 3。应用使用 Electron、React、Vite 和 SQLite。绘图测试需要手册中的 Python 依赖，SSH/SFTP 测试需要 Python `asyncssh`。命令从仓库根目录运行。

```powershell
npm.cmd ci
npm.cmd test
npm.cmd run build
node tests/study.cjs
node tests/remote-workflow.cjs
node tests/desktop.cjs
```

按改动范围选择下列桌面回归脚本。测试使用隔离的数据目录、合成输入或模拟模型。真实模型和 Zotero 库不作为默认验收依赖。

| 脚本 | 验收范围 |
| --- | --- |
| `tests/study.cjs` | 保存方案、脚本绑定、批次提交、失败补跑、结果分析跳转 |
| `tests/remote-workflow.cjs` | 回环 SFTP、在线导入、镜像与离线导入、历史追溯 |
| `tests/desktop.cjs` | 项目、计划、文献、导入、分析和论文的通用桌面流程 |
| `tests/sidechat.cjs` | 会话、模拟对话、研究工具和确认流程 |
| `tests/mentor.cjs` | 科研导师、复核快照和研究记录 |
| `tests/ide.cjs`、`tests/mixed.cjs`、`tests/viewport.cjs` | 文件与终端、混合本地远端场景和窗口布局 |

内置示例的聚类数据由 [`bench/clustering.cjs`](bench/clustering.cjs) 合成。相同种子的各方法共享样本，不同种子会改变抽样和初始化。F1 与 ACC 分别使用使各自指标最大的标签排列，NMI 采用算术平均归一化。

## Windows 安装包构建

首次安装或打包需要下载 Electron 与 Windows 打包工具。先确认当前源码分支和 Electron 运行文件，再在 PowerShell 中执行下列命令。

```powershell
npm.cmd exec -- electron --version
npm.cmd run release
```

本地生成 `release/Evident-Setup.exe` 和 `release/win-unpacked/Evident.exe`。当前 Windows 构建未做代码签名，使用由你或可信来源构建的文件。安装文件在 `release/` 目录，发布脚本仅构建本地安装文件。

```powershell
node tests/desktop.cjs --packaged
node tests/study.cjs --packaged
node tests/remote-workflow.cjs --packaged
node tests/sidechat.cjs --packaged
node tests/mentor.cjs --packaged
node tests/ide.cjs --packaged
```

## 仓库边界

- Git 仓库保存源码、文档和合成测试。安装包、真实 API Key、SSH 私钥、数据库、项目备份、镜像和科研数据各自在仓库之外管理。
- API Key 通过 Electron `safeStorage` 存储在本机用户数据目录，使用 `agent-keys/<provider>.bin` 及兼容的 `provider.bin`。项目备份只保留项目数据，服务凭据由使用者在设备上重新配置。
- 当前依赖策略包括固定兼容的 BibTeX 解析器版本，以及为 Monaco 覆盖所需的 DOMPurify 安全版本。依赖与构建脚本以 [`package.json`](package.json) 和锁文件为准。
