# Evident 0.5.0 开发报告

## 目标

打通科研流程：实验设计与脚本落地后，由 Evident 识别任务、关联远程目录、同步结果、分析、绘图，并把报告与图表归档回实验目录。本轮只使用合成数据和本机模拟 SSH，没有运行真实科研实验，也没有读取 API 密钥或 SSH 凭据。

开发前源码备份：`backups/Evident-0.4.0-pre-v050-20261220-233318`

## 0.4.0 真实缺口

对照现有代码和 `workflow-audit-v040/README.md`：

1. 扫描只看前 200 个一级子目录，且必须有 TASK.md 或结果表；单独的 `.py` 不会被发现。没有目录监听。
2. 任务状态只有完成/未完成，依据 TASK.md 状态行或勾选项。
3. 任务可以带 `remote` 路径，但没有远程结果检查、镜像同步和定时同步。
4. `activeRuns()` 只按 `dataset + method + seed` 取最新记录，不同实验会互相覆盖。
5. 从任务数据页导入会带 `taskId`，从结果分析页直接导入不会。缺少来源哈希和重新导入提醒。
6. 已有均值、样本标准差和配对比较，没有独立消融表，也不会自动生成并归档 Markdown 报告。
7. 绘图支持折线、柱状、鲁棒性和 t-SNE，没有散点图；导出需手动选路径，配置和脚本不会写回实验目录。
8. 任务详情能列出文件，但脚本、日志、图表、分析没有统一入口，跨模块跳转也不携带实验上下文。

## 修改内容

### 任务发现与状态

- 新增 `desktop/flow.cjs`：扫描项目根目录，识别 TASK.md、Python 脚本、CSV 和 `results/analysis/figures/logs`。默认调用可继续只看一级目录；「监视并发现」和「扫描项目」使用二级扫描，最多检查 400 个子目录。
- 「监视并发现」会关联新目录，并把根目录加入 `watchRoots`。本地目录变化通过 `fs.watch` 通知界面，任务列表会重新 inspect 文件清单。
- 任务状态统一为待运行、运行中、已完成、失败。队列任务可绑定 `taskId`。
- 目录规范仍兼容旧项目：没有标准子目录时，继续按文件名和内容识别。

### 远程实验

- 任务详情在绑定 SSH 后可检查远程结果、手动同步，并按分钟定时同步。
- 同步写入本机镜像目录，已存在且内容不同的文件会另存新文件，不覆盖旧文件。
- 可记录运行命令、参数、时间和输出目录。

### 数据管理

- 统计键改为 `taskId + dataset + method + seed`。未绑定任务的旧记录仍按原来的三元组区分。
- 导入记录保留 `taskId`、`sourcePath`、`sourceHash`、`importedAt` 和参数。
- 源 CSV 哈希变化时，任务页提示重新导入；再次导入会追加历史版本。

### 分析、绘图与跳转

- 结果分析增加消融表，并可生成 Markdown 报告。已关联任务时写入 `analysis/`，文件名带时间戳。
- 研究助手仍使用已有 DeepSeek 接口；可将回复保存到当前实验的 analysis 目录。测试未调用付费接口。
- 绘图新增散点图；勾选误差范围时绘制误差棒。可从任务 CSV 或分析结果直接进入绘图。
- 「归档到当前实验」写入 figures 下的 PNG、PDF、`.plot.json` 和 `.plot.py`。点击 `.plot.json` 可带回配置再次编辑。
- 任务详情提供脚本、数据、日志、图表、分析分页，并可跳到结果分析、绘图、论文工作室和研究日志。

主要代码：

- `desktop/flow.cjs`、`desktop/domain.mjs`、`desktop/comparison.mjs`、`desktop/workspace.cjs`
- `desktop/queue.cjs`、`desktop/studio.cjs`、`desktop/plot.py`、`desktop/main.cjs`、`desktop/store.cjs`
- `src/Notes.jsx`、`src/Results.jsx`、`src/Plot.jsx`、`src/main.jsx`、`src/Files.jsx`、`src/Experiments.jsx`

## 测试证据

单元测试 `npm test`：15 项全部通过，包括跨任务去重、状态机、目录发现、二级实验目录、禁止覆盖写入、源文件过期提醒、消融报告和散点图 PNG。

开发态：

- `node tests/desktop.cjs` 通过
- `node tests/ide.cjs` 通过（上一轮）
- `node tests/mixed.cjs` 通过（本机临时 SSH/SFTP）
- `node tests/theme.cjs` 通过（上一轮）
- `node tests/v050.cjs` 通过：自动发现 A01/B02 和分组目录下的 C03，导入后生成 `analysis/report-*.md`，两个任务的相同 `Cora/Full/1` 同时保留；写入新的 `results/extra.csv` 后任务列表刷新为 2 个数据文件

打包后：

- `node tests/desktop.cjs --packaged` 通过（上一轮）
- `node tests/v050.cjs --packaged` 通过：本轮重建后再次通过，覆盖二级发现和结果文件刷新
- `node tests/ide.cjs --packaged` 通过（上一轮）

构建产物：

- 解压版：`release/win-unpacked/Evident.exe`
- 安装包：`release/Evident-Setup.exe`

## 遗留问题

- 远程目录不能像本地一样用 `fs.watch`，依赖手动刷新、手动同步或定时同步；定时同步要求应用保持打开且 SSH 仍连接。
- 远程任务在未同步出本地镜像前，不能直接把报告或图表写回服务器。
- 旧记录如果没有 `taskId`，相同 dataset/method/seed 仍会按旧规则互相覆盖。
- DeepSeek 分析需要用户主动发送，本轮没有做联网调用。
- GPT 设计实验和 Codex 生成脚本仍通过「复制给 Codex」交接，没有在应用内自动调用外部模型。

## 后续建议

1. 为远程任务增加可取消的后台同步队列，并在断线后提示重新连接。
2. 把扫描上限做成界面可配置项。二级实验目录已经支持。
3. 导入旧数据时提供一次性补绑任务的工具。
4. 在真实项目副本上做一次只读验收，确认镜像同步不会碰到原始实验目录。
