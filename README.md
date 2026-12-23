# Evident 科研工作台

Evident 是 Windows x64 本地科研工作台，集成文件编辑与 SSH/SFTP、实验任务、结果分析、科研绘图、文献、研究日志和论文工具。当前 0.7.0 科研导师开发版位于 [feature/v0.7-research-mentor](https://github.com/HSEZCZYW/Evident/tree/feature/v0.7-research-mentor)，0.6.0 位于 feature/v0.6-sidechat，默认分支 main 保留 0.4.0。

## 安装与换机

### 从源码启动（Windows x64）

先安装 Git 和 Node.js 24（开发验证环境）。在 Windows PowerShell 中执行以下命令，确保下载包含 SideChat 的版本。首次安装需要网络连接以下载 npm 依赖和 Electron。

```powershell
git clone -b feature/v0.7-research-mentor https://github.com/HSEZCZYW/Evident.git
cd Evident
npm.cmd ci
npm.cmd start
```

`npm.cmd start` 会构建前端并启动 Electron。首次启动可能继续下载 Electron 运行文件；如果终端显示 `Downloading Electron binary...`，请保持网络连接并等待窗口打开。使用已打包的程序时无需单独安装 Node.js。研究助手直接使用软件内配置的模型 API，换机无需安装 DSH。

如果 npm 依赖安装成功，但 Electron 下载长时间没有进度或提示安装失败，请确认网络能够访问 [Electron 官方 GitHub Releases](https://github.com/electron/electron/releases)，更换可用网络后在项目目录重新执行 `npm.cmd exec -- electron --version`。显示版本号后再运行 `npm.cmd start`。

已经克隆 0.7.0 分支的用户可在原目录执行以下命令更新。若本地有自行修改的文件，请先保存修改。

```powershell
git pull --ff-only origin feature/v0.7-research-mentor
npm.cmd ci
npm.cmd start
```

### 构建 Windows 安装包

源码仓库不包含 `release/` 中的安装文件。完成依赖安装后，在 0.7.0 源码目录执行以下命令，先确认 Electron 运行文件已下载，再构建安装包。

```powershell
npm.cmd exec -- electron --version
npm.cmd run release
```

构建成功后，安装包为 `release/Evident-Setup.exe`，解压版为 `release/win-unpacked/Evident.exe`。安装后的应用可直接启动。当前 Windows 构建未做代码签名，请使用自己构建或来自可信来源的安装文件。

### 首次使用

启动后可先点击「打开示例项目」，使用合成数据体验结果分析和论文工具；也可点击「新建项目」开始自己的研究。按 Ctrl+L 打开研究助手，通过下面的模型设置配置真实 API，或先选择本地模拟模型体验交互。

### Python 与数据迁移

运行 Python 实验或使用科研绘图时，需要本机安装 Python 3，并确保 `python` 命令可用。绘图依赖可通过以下命令安装和检查，实验脚本的其他依赖按各自项目配置。

```powershell
python -m pip install numpy pandas matplotlib scikit-learn
python -c "import numpy, pandas, matplotlib, sklearn; print('OK')"
```

从旧电脑迁移时，在「项目设置」导出 `.evident` 备份，在新电脑从备份恢复，并另行复制实验目录、脚本、原始数据和 PDF。检查恢复后的文件路径及 SSH 连接，重新配置 API Key。

## 0.7.0 科研导师与实验方案

- **科研导师**。在实验任务中选择「证据复核」，检查种子覆盖、指标缺失、配置一致性及论文证据关联。可保存研究决策、科研原则或本地检查快照，并导出 Markdown。导师模式默认按需，伴随或简洁指导会向已配置模型提供相关原则和决策标题。另有证据复核、科研想法评估、阶段复盘三项内置技能。设计参考 [Ducktor](https://github.com/HKUSTDial/Ducktor) 的科研导师理念，Evident 实现及记录由本项目独立维护。
- **实验方案**。先关联已有任务，确认数据集、随机种子、变体和真实脚本参数。可以在界面新建，也可用 SideChat Agent 提出方案并确认保存。保存后显示计划运行数、匹配结果、在途及失败项。选择本地可信 Python 脚本后锁定 SHA-256，按批次提交待运行项，已有结果、配置冲突和待核对记录会跳过。每批最多 100 次，本地队列串行。
- **远程及并行批量脚本**。在实验方案导出运行清单和 run_study.py，复制到实验目录。先预览，再按已确认的资源试跑。每次尝试独立工作目录，训练脚本需要正确定位数据及独立输出。脚本成功后生成 JSONL，导入原实验任务；已有匹配成功记录可断点续跑，失败项需明确重试。

```bash
python run_study.py --manifest study-manifest.json --script train.py --output results/study-runs
python run_study.py --manifest study-manifest.json --script train.py --output results/study-runs --execute --limit 1
```

试跑通过后可移除 --limit，按实际资源指定 --workers 及可选的 --devices 0,1。程序只执行你提供的可信脚本，不主动连接 GPU 服务器。未绑定脚本版本的导入结果标记为版本待核对。科研导师和方案记录随项目备份保存。

- **GPU 监控**。文件与终端的远端 GPU 面板增加计算进程的用户名、PID、显存和运行时长。权限限制或进程已退出时显示用户未知。

## 0.6.0 研究助手 SideChat

点击「研究助手」或按 Ctrl+L 打开右侧对话面板。在文件与终端、实验任务、结果分析等页面均可使用。支持按项目保存和搜索会话、重命名、新建或删除会话、流式回答和停止生成。工作台的「今日研究」根据本地任务与已导入结果提供下一步建议。

### 配置模型与共享 API Key

1. 打开研究助手顶部的「模型设置」，选择 Provider。默认配置如下。

   | 设置项 | DeepSeek 默认值 |
   | --- | --- |
   | Provider | DeepSeek 官方 API |
   | Base URL | `https://api.deepseek.com` |
   | Model ID | `deepseek-flash` |
   | API Key | 填写自己的 DeepSeek API Key |

2. 点击「保存设置」，重新打开模型设置并点击「测试连接」。已保存密钥时留空即可保留原值。更换服务时同时核对 Base URL 和 Model ID，具体可用模型以所选服务为准。
3. DeepSeek 密钥可在研究助手或「项目设置 → DeepSeek」中保存，研究助手、DeepSeek 绘图助手和结果分析共用本机的 DeepSeek 密钥。其他 Provider 的密钥按 Provider 独立保存，绘图助手及专用 DeepSeek 分析入口仍使用 DeepSeek。

SideChat 还支持 OpenAI-compatible、自定义 Base URL 和 Ollama 等本地兼容服务。自定义服务需支持兼容的聊天接口，使用 Agent 工具时还需支持工具调用。可选择「本地模拟模型」体验对话及部分工具交互，无需 API Key，其回答仅用于演示。实际模型请求（含测试连接）可能产生服务商费用。

测试连接失败时，先核对已保存的 Provider、Base URL、Model ID 和密钥。出现 401 时检查密钥是否有效，出现 429 时检查账户额度和请求频率。绘图失败时可在命令行执行上面的 Python 依赖检查。

### 对话模式与实验任务

| 模式 | 适合的操作 |
| --- | --- |
| Ask | 询问项目、查看实验任务和队列、汇总指标、检查结果、配对比较及打开页面 |
| Plan | 核对已有任务和结果，生成可修改的实验方案、配置建议与脚本草稿 |
| Agent | 使用只读工具，并在工具卡片中确认后登记已有本地目录为实验任务、保存实验方案、研究计划、科研导师记录或将当前结果报告归档到实验目录 |

Agent 当前可操作已开放的软件工具，脚本的保存和执行、并行调度、SSH 连接、远程同步及结果导入仍需通过相应页面手动完成。登记已有实验目录时，应先在本地准备好目录。保存报告需要任务已有可用结果及本地目录或远程镜像。每次写入前检查工具卡片中的目标，再点击「确认」或「取消」。

### 消融实验与参数敏感性

在输入框键入 `/` 选择内置技能，也可直接提出「消融实验」或「参数敏感性」需求。用 `@当前实验`、`@实验结果` 或任务名称引用上下文。

- **消融实验（`/ablation-study`）**。核对完整基线，提出逐项消融变体、固定条件、数据集及种子，确认实验规模。完成后显示均值、样本标准差和同种子配对差值。
- **参数敏感性（`/parameter-sensitivity`）**。核对实际参数及参考值，提出取值范围、扫描方式、种子及计算预算，确认后生成候选配置。结果按实际参数值汇总，说明观察到的变化和缺失项。

推荐流程是先在「实验任务」选择基线，使用 Plan 让助手列出实验范围和预计运行数，确认后生成方案或脚本文本。需要登记实验目录时切换至 Agent，核对并确认操作。使用实验中心关联同一个任务运行可信脚本，或通过本地、远程终端执行批量脚本，再从该任务的「数据」页导入结果并返回「结果分析」。最后让助手汇总已完成的结果。技能默认提供简表及简短分析，不自动绘图。

技能文档位于 [desktop/skills](desktop/skills)，其中包含两种实验的操作规范及共用任务流程。

## 0.5.0 科研工作流

实验任务可自动发现含 TASK.md、Python 脚本或 results 的目录，包括分组目录下的二级实验目录，并监听本地目录变化。结果文件出现后，任务列表会重新读取文件清单。任务状态包括待运行、运行中、已完成和失败。结果导入会保留任务 ID、来源路径、参数和导入时间；不同实验即使 dataset、method、seed 相同也不会互相覆盖。源文件更新后会提示重新导入，历史版本仍保留。分析页支持均值、标准差、配对比较、消融对照和 Markdown 报告。绘图可从任务或分析结果直接进入，支持散点图和误差棒，并把配置、脚本、PNG、PDF 归档到实验 figures 目录。远程任务可绑定 SSH 目录，检查结果、手动同步或按分钟定时同步到本地镜像。

统一实验目录：

```text
实验名称/
  TASK.md
  *.py
  results/
  analysis/
  figures/
  logs/
```

已有项目仍可按原结构关联。远程任务需先连接对应 SSH；同步只写入本地镜像，不覆盖已有文件。

## 0.4.0 全局深色工作区

工作台、文献、计划、任务、实验、分析、绘图及论文工具统一使用深色主题，输出图表和论文表格保留原来的纸面颜色。顶部可以切换项目、搜索或打开研究助手。使用 Alt+1 显示或隐藏项目树，拖动面板分隔线改变宽度，双击恢复默认宽度。研究页面的标签用于快速返回最近访问的页面，Ctrl+Tab 循环切换，中键关闭。切换页面前请保存正在编辑的研究日志。文件与终端继续使用独立的文件标签。

## 0.3.1 编辑工作区

左侧项目树单击文件即可打开。连接 SSH 后，用「双树」在一个窗口里编辑本地和远程文件。标签标明来源，底部显示活动文件的路径和光标位置。Ctrl+O 可直接打开本机单个文件。Alt+1 切换文件树，顶部「…」展开编辑工具栏。运行前检查顶部的目标来源。断线后，远程文件需要重新连接相同主机才能保存。

终端右侧的向下箭头或聚焦终端后按 Ctrl+End 可回到最后一行。可最大化终端或按 Alt+F12 收起。F11 隐藏工作台左侧导航。

新增界面验收用 `node tests/viewport.cjs` 和 `node tests/mixed.cjs`，两者均支持追加打包程序路径。后者使用 Python asyncssh 和临时本机 SSH 服务。

## 0.3.0 文件与终端

打开「文件与终端」，在上方点文件夹选择项目。F11 切换专注模式，Alt+F12 显示或收起终端，拖动终端上沿可以调整高度。第一次打开 IDE 时按需载入 Monaco。保留旧版双栏工具，点顶部双栏图标可进入。

- 左侧可切换本地、远程及双树。右键文件或目录可操作文件、打开终端。点文件进入标签页，Ctrl+S 保存。自动保存可在编辑工具栏关闭。遇到外部改动请先核对版本。只编辑 UTF-8 文本，超过 6 MiB 的大日志可通过跟踪功能查看。PDF 会在独立窗口打开。
- 在 SSH 面板填写连接配置或粘贴登录命令，先核对主机指纹，再选择本机和服务器的项目根目录。只在信任的电脑上启用记住凭据。每个项目一次使用一个活动连接。跨树传输支持多文件、目录、排除规则及进度队列。自动上传默认关闭，开启后也需要单独处理同名覆盖冲突。
- 打开 Python 文件，先用「配置运行」核对目标主机、解释器、工作目录、参数、环境变量及 GPU，再用 Shift+F10 运行。下方可以分屏、收藏命令、查看输出、跟踪日志或查询 GPU。GPU 信息依赖目标机器上的 nvidia-smi。终端和运行任务均应在退出、切换项目或断开前自行检查。自动重连不保证恢复原进程。长任务建议在服务器上自行使用 tmux。
- 只在可信的科研项目中运行脚本。草稿、运行参数和命令历史存储在本机，不要把密钥写入这些字段。远程目录操作会改动服务器文件，请先核对主机和路径。

开发验证可运行 `npm test`，然后运行 `npm run build` 和 `node tests/ide.cjs`。安装包构建后使用 `node tests/ide.cjs --packaged` 验证打包应用。

## 0.2.0 工作流程（保留）

- **文件与终端**。左右两栏分别浏览本机与 SSH 服务器。支持密码或私钥登录，首次连接需核对主机指纹。点击文件名预览文本、Markdown、CSV 或常见图片。点击行末箭头将单个文件传至另一侧当前目录，遇到同名文件会停止。底部是交互终端，“进入右侧目录”向当前 shell 发送 cd 命令，适合在 POSIX shell 提示符下使用。退出应用会结束连接。
- **实验任务**。选择“扫描项目”批量关联实验目录，或单独关联已有实验。扫描检查根目录下最多 400 个可见子目录，并继续查看未识别为实验的分组目录。单个任务查看根目录和下两层目录，最多列出 1,000 个匹配文件。选择“复制给 Codex”复制任务及目录约定。任务说明优先读取 TASK.md，也识别 plan.md、任务.md、任务说明.md 和 README.md。标记 `状态：已完成` 或 `Status: done` 可自动识别完成状态。无状态字段时检查 Markdown 待办是否全部勾选。手动标记优先，目录管理可移除关联。
- **研究计划**。在待办清单与研究日志间切换。日志使用 Markdown，支持本地读写、搜索与预览。实验任务可以绑定待办。项目中的日志和目录索引随 .evident 备份保存，关联目录的实际文件需独立备份。
- **文献库**。打开 Zotero 桌面端并启用本地 API，点击“同步 Zotero”。从本机个人库拉取文献，更新匹配记录并保存项目注释。附件按 Zotero 项目键获取，多个 PDF 时打开第一个匹配附件。点击标题编辑阅读笔记，点击 PDF 直接阅读。同步为手动单向，远端移除的条目在项目中保留。
- **三线表速绘**。粘贴 LaTeX 的 tabular 代码，调整表头行数、字号、列距，再复制图片或导出 PNG。支持常用合并单元格和行内数学公式。复杂宏、嵌套表格和特殊排版需用完整 LaTeX 编译器。
- **科研绘图**。拖入 UTF-8 CSV、TSV 或从文件预览中打开。折线与柱图可选多个指标和分组列。鲁棒性图使用噪声强度为横轴，同一水平重复记录显示均值和样本标准差。t-SNE 选择数值特征和可选类别，支持 3 至 12,000 行。新机器需确保 PATH 中的 python 可导入 numpy、pandas、matplotlib、scikit-learn。输出 PNG、PDF、SVG。
- **DeepSeek 绘图助手**。在研究助手或项目设置保存 DeepSeek API Key 后，点击“调整并绘制”将文字要求、列名、配置和主动选择的参考图片发给 DeepSeek。模型返回样式和列选择，绘图由本机 Python 程序完成。API 使用按服务账户计费。

### 实验目录约定

```text
实验名称/
  TASK.md           任务、验收标准与状态
  results/          原始数据及汇总 CSV
  analysis/         GPT 分析与结论 Markdown
  figures/          图片
  logs/             运行日志
```

在任务的“分析”页直接粘贴 Markdown 报告，应用会写入带时间的独立文件。关联旧目录时如无 analysis 子目录，报告写入该任务根目录。数据页点击文件可送至绘图或导入结果。导入记录会显示在对应任务下。

Windows x64 桌面应用。使用 Electron、React 和 SQLite。解压版直接启动 `release/win-unpacked/Evident.exe`，请保留同目录的依赖文件。安装包为 `release/Evident-Setup.exe`。

## 从项目到论文

1. 在工作台新建项目。左上角可以切换项目，Ctrl K 可搜索项目、文献、计划和运行记录。
2. 在文献库手动录入或导入 Zotero 导出的 BibTeX，关联本地 PDF。联网检索会把输入的关键词发给 Crossref。
3. 在研究计划记录假设、对照实验、截止日期。完成的计划可重新打开。
4. 在实验中心导入已有结果，或选取可信 Python 脚本。可在任务队列查看日志、取消和重试。实验中心会在 NVIDIA 驱动支持时显示设备利用率、显存和温度。
5. 在结果分析切换数据集、修改指标优化方向和显示精度。点击数值查看每次运行和记录来源。导出 SVG、CSV，或者插入 LaTeX 表格。
6. 在论文工作室选择一条正文结论，点击“关联原句”，指定数据集和指标。此后原句或数据变更会提示复核。表格与结论分别复核。手动修改表格后需自行核对保留的内容。
7. 导出 .tex 源码和 .bib 文献库。论文编辑器支持 LaTeX 源码片段，可粘贴已有文稿。完整 PDF 编译由你使用的 LaTeX 环境完成。

## 导入格式

使用 UTF-8 编码。CSV/TSV 示例：

```csv
dataset,method,seed,ACC,NMI,param.lr,version
Cora,Baseline,1,0.702,0.51,0.001,rev1
Cora,Baseline,2,0.718,0.52,0.001,rev1
```

JSON 支持单条对象、数组或含 runs 数组的对象。JSONL 每行一条对象。单条示例：

```json
{"dataset":"Cora","method":"Baseline","seed":1,"metrics":{"ACC":0.702,"NMI":0.51},"params":{"lr":0.001},"command":"python train.py --seed 1","version":"rev1"}
```

一次最多 20,000 条、30 MB。必填 dataset、method、seed 和至少一项数值指标。表头支持中文“数据集”“方法”“随机种子”。按任务 ID、数据集、方法名和种子标识一次运行，文件内重复项会报错。导入时请关联正确实验任务，未关联记录在全项目范围内按原有规则区分。跨批次以最新未排除的记录为准。排除新版本后会恢复较早的有效结果。不同配置请使用不同方法名，参数列仅用于记录参数。均值基于该指标的有效种子。样本标准差使用 n − 1，单次结果省略标准差。加粗比较使用舍入前的均值。

配对比较取同一任务和数据集中的相同种子，单独报告胜、平、负。双侧精确符号检验在非平局的配对上计算，未做多重比较校正。研究者需要确认独立配对、数据划分与评估条件。

内置示例在用户选择后生成独立项目，含三组人工生成的二维高斯样本。相同种子的各方法使用相同样本，不同种子同时改变抽样与初始化。实现位于 bench/clustering.cjs。F1 与 ACC 各自使用使对应指标最大的标签排列，NMI 采用算术平均归一化。

## Python 任务

使用 PATH 中的 python，工作目录为脚本目录。先在命令行确认所需依赖已安装。程序传入 `--seed` 与设置的参数，数据集和方法为记录标签。脚本按本机账户权限执行，运行前会显示路径。标准输出最后一行须为数值指标 JSON，例如：

```python
import argparse
import json
import random

parser = argparse.ArgumentParser()
parser.add_argument("--seed", type=int, required=True)
parser.add_argument("--samples", type=int, default=10000)
args = parser.parse_args()
rng = random.Random(args.seed)
hits = sum(rng.random() ** 2 + rng.random() ** 2 <= 1 for _ in range(args.samples))
print(json.dumps({"estimate": 4 * hits / args.samples}))
```

将以上内容保存为 .py 文件，参数填 `{"samples":[1000,10000]}`，种子填 `1,2,3`，得到六个串行任务。脚本内容摘要在提交时记录，执行前会再次核对。每批最多 100 个任务。任务详情保留末尾 16,000 个字符日志。关闭程序时可停止任务，重启后可手动重试中断任务。

## 数据和联网

通过“项目设置 → 打开数据目录”找到 research.sqlite。使用“导出项目备份”保存单个项目，再从备份恢复为新项目。备份包含文献元数据、笔记、计划、实验记录、论文、表格和结论关联。PDF 与脚本按本机路径引用，需另行保留。实验队列、控制台日志及 SideChat 会话历史保存在本机数据库，单项目备份不包含这些独立数据。备份文件为明文，实验命令与参数可能包含本地路径。

### API Key 和数据安全

- API Key 由 Electron `safeStorage` 使用系统加密服务存储在用户数据目录（`agent-keys/<provider>.bin` 及兼容的 `provider.bin`），应用配置的密钥文件独立于项目备份和源码仓库。换电脑时应重新在软件内填写密钥。
- Git 仓库用于管理源码，避免提交真实 API Key、SSH 私钥、个人路径、项目备份或真实科研数据。测试代码中的示例密钥是脱敏测试用例。
- 基础统计检查由本机完成。向 SideChat 发送问题时，所选模型会接收对话上下文、当前实验汇总及已调用工具的结果，其中可能包含任务名称、目录路径、文献标题或实验指标。绘图助手会发送文字要求、列名、样式设置及主动选择的参考图。专用结果分析会发送问题、汇总表与检查摘要。使用外部模型前请确认这些信息可以发送给对应服务。

## 开发与验收

开发机采用 Node.js 24 和系统 Python 3。首次构建需下载 Electron 及 Windows 打包工具。

```powershell
npm.cmd ci
npm.cmd start
npm.cmd test
node tests/sidechat.cjs
node tests/mentor.cjs
node tests/study.cjs
node tests/desktop.cjs
npm.cmd run release
node tests/sidechat.cjs --packaged
node tests/mentor.cjs --packaged
node tests/study.cjs --packaged
```

桌面测试使用临时数据目录、合成数据、内置模拟模型及独立脚本。需要单独验证 Crossref、Zotero 等联网功能时，可使用对应的可选参数。发布脚本仅输出本地安装文件。BibTeX 解析器固定兼容版本以移除旧的构建依赖，Monaco 的 DOMPurify 使用安全更新版本。
