# Evident 1.1 本地聊天室

从左侧「OpenMaus 聊天室」进入。默认使用 OpenMausBot 0.1.223 的完整 Web 客户端和本地服务。所有 Evident 项目共用同一工作区，项目文件与旧聊天记录不会自动导入。首次使用时在新工作区中选择模型和账号。

点「查看旧版聊天室」可回到原来的项目聊天室，点「切换到 OpenMaus」可返回。切换界面会重新加载 Evident，请先保存编辑中的内容。切走页面不会停止已经启动的 OpenMaus 服务或在后台执行的任务。正常退出 Evident 时会关闭服务。

## CLI

- 用 `evident room check --apply --json` 在临时目录创建两名测试成员和群聊，写入一条不触发模型的消息并重启验证。检查不使用个人研究库，不需要登录。省略 `--apply` 只显示预览。
- 如需在浏览器单独使用，先退出桌面版，再从交互终端运行 `evident room serve --apply`。打开终端输出的本机配对链接。链接两分钟有效，含登录凭据，请勿分享。按 Ctrl+C 结束。桌面版和 CLI 服务共用同一工作区，请勿同时启动。
- `evident room send`、`list`、`status` 和原有模型派单命令仍面向旧版项目聊天室，无法查询新工作区。新工作区使用自己的模型设置，不继承旧版的预算规则、自动分工或文件授权。

## 本地运行边界

服务只监听本地回环地址，使用动态端口和服务级鉴权。桌面视图使用独立的临时浏览器会话，仅允许连接本次启动的服务。该限制只作用于内嵌页面，模型服务端仍可执行所配置的工具和网络访问。通过浏览器使用时，请自行确认任何外部登录和权限。未附带上游独立桌面客户端专有的系统集成、云隧道或虚拟机运行环境。

Windows 默认数据目录为 `%APPDATA%\Evident\openmaus-workspace`。切换旧版或回退应用无需删除此目录。原有研究库与原聊天室保留原路径。

## 构建

使用 Node 24、pnpm、curl 和 tar。在安装本项目依赖后运行 `npm run prepare:openmaus`，再运行 `npm test` 或 `npm run build`。首次构建会下载公开的源码归档和锁定的依赖。若已缓存则跳过上游构建。强制重建用 `npm run prepare:openmaus -- --rebuild`。

上游来自 [OpenMausBot 固定提交](https://github.com/milind-soni/OpenMausBot/tree/1aa6f5fc2855e8fad4aafe66b96208a261b2a83d)。构建脚本校验归档 SHA-256，排除 enterprise，补充 SheetJS 固定归档的完整性字段，禁用安装脚本，调用上游服务端打包脚本、原生依赖准备脚本及 Vite。应用资源保留 LICENSE、NOTICE、LICENSING.md 和原生包自带的许可文件。

构建结果位于 `build/openmaus`，打包后位于 `resources/openmaus`。正式工作区不读取 `.local` 中的临时源码。之前的单引擎嵌入式原型仅用于兼容测试。
