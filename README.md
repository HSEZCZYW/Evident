# Evident 科研工作台

> **最新开发版 v0.7.0（科研导师与实验方案）**
>
> v0.7.0 加入科研导师、实验方案、可续跑的批量脚本，以及远端 GPU 进程归属。请切换到 [feature/v0.7-research-mentor](https://github.com/HSEZCZYW/Evident/tree/feature/v0.7-research-mentor)，查看 [最新版安装与使用说明](https://github.com/HSEZCZYW/Evident/blob/feature/v0.7-research-mentor/README.md)。默认分支 main 保留 v0.4.0，v0.6.0 可在 [SideChat 分支](https://github.com/HSEZCZYW/Evident/tree/feature/v0.6-sidechat) 查看。
>
> Windows x64 电脑预先安装 Git 和 Node.js 24，在 PowerShell 中执行：
>
> ```powershell
> git clone -b feature/v0.7-research-mentor https://github.com/HSEZCZYW/Evident.git
> cd Evident
> npm.cmd ci
> npm.cmd start
> ```
>
> 首次启动后可打开示例项目，按 Ctrl+L 打开研究助手。无需另行安装 DSH，按最新版 README 配置 API Key 即可。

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
- **实验任务**。选择“扫描项目”批量关联一级子目录，或单独关联已有实验。扫描检查前 200 个可见子目录。单个任务查看根目录和下两层目录，最多列出 1,000 个匹配文件。选择“复制给 Codex”复制任务及目录约定。任务说明优先读取 TASK.md，也识别 plan.md、任务.md、任务说明.md 和 README.md。标记 `状态：已完成` 或 `Status: done` 可自动识别完成状态。无状态字段时检查 Markdown 待办是否全部勾选。手动标记优先，目录管理可移除关联。
- **研究计划**。在待办清单与研究日志间切换。日志使用 Markdown，支持本地读写、搜索与预览。实验任务可以绑定待办。项目中的日志和目录索引随 .evident 备份保存，关联目录的实际文件需独立备份。
- **文献库**。打开 Zotero 桌面端并启用本地 API，点击“同步 Zotero”。从本机个人库拉取文献，更新匹配记录并保存项目注释。附件按 Zotero 项目键获取，多个 PDF 时打开第一个匹配附件。点击标题编辑阅读笔记，点击 PDF 直接阅读。同步为手动单向，远端移除的条目在项目中保留。
- **三线表速绘**。粘贴 LaTeX 的 tabular 代码，调整表头行数、字号、列距，再复制图片或导出 PNG。支持常用合并单元格和行内数学公式。复杂宏、嵌套表格和特殊排版需用完整 LaTeX 编译器。
- **科研绘图**。拖入 UTF-8 CSV、TSV 或从文件预览中打开。折线与柱图可选多个指标和分组列。鲁棒性图使用噪声强度为横轴，同一水平重复记录显示均值和样本标准差。t-SNE 选择数值特征和可选类别，支持 3 至 12,000 行。新机器需确保 PATH 中的 python 可导入 numpy、pandas、matplotlib、scikit-learn。输出 PNG、PDF、SVG。
- **DeepSeek 绘图助手**。项目设置可保存或更新本机加密密钥。点击“调整并绘制”后将文字要求、列名、配置和主动选择的参考图片发给 DeepSeek。模型返回样式和列选择，绘图由本机固定 Python 程序完成。API 使用按服务账户计费。密钥保存在用户数据目录的 provider.bin，独立于项目备份。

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

一次最多 20,000 条、30 MB。必填 dataset、method、seed 和至少一项数值指标。表头支持中文“数据集”“方法”“随机种子”。按数据集、方法名和种子标识一次运行，文件内重复项会报错。跨批次以最新未排除的记录为准。排除新版本后会恢复较早的有效结果。不同配置请使用不同方法名。均值基于该指标的有效种子。样本标准差使用 n − 1，单次结果省略标准差。加粗比较使用舍入前的均值。

配对比较取两组相同的种子，单独报告胜、平、负。双侧精确符号检验在非平局的配对上计算，未做多重比较校正。研究者需要确认独立配对、数据划分与评估条件。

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

通过“项目设置 → 打开数据目录”找到 research.sqlite。使用“导出项目备份”保存单个项目，再从备份恢复为新项目。备份包含文献元数据、笔记、计划、实验记录、论文、表格和结论关联。PDF 与脚本按本机路径引用，需另行保留。任务队列和控制台日志仅保存在本机数据库。备份文件为明文，实验命令与参数可能包含本地路径。

研究助手提供离线检查。主动点击发送时，DeepSeek Flash 接收研究问题、当前汇总表及检查摘要。可临时填入密钥，或使用本机加密配置。可把要点作为注释加入文稿。

## 开发与验收

开发机采用 Node.js 24 和系统 Python 3。首次构建需下载 Electron 及 Windows 打包工具。

```powershell
npm.cmd ci
npm.cmd start
npm.cmd test
node tests/desktop.cjs
npm.cmd run release
node tests/desktop.cjs --packaged --network
node tests/studio.cjs --packaged --zotero
```

桌面测试使用临时数据目录和独立脚本。加 --network 时联网验证 Crossref。发布脚本仅输出本地安装文件。
