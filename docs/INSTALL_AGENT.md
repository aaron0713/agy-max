# Agent 安装指南

适用于 Antigravity、Codex 和其他可以运行本地命令的 Agent。安装本身不发送模型请求，不改写 Antigravity 安装包。

## 已下载项目

1. 确认目录内有 `plugin.json`，其中 `name` 是 `agy-max`。读取 `package.json` 获取版本。
2. Windows 在项目目录执行 `powershell -NoProfile -ExecutionPolicy Bypass -File ./install.ps1`；macOS、Linux、WSL2 执行 `sh ./install.sh`。（注：目前主要在 macOS 上测试，Windows / Linux 尚未做严格测试。）
3. 安装器优先使用已有 Node.js 22.13 或更高版本，再尝试 Antigravity 自带的 `agy-node`。核心发行包可直接安装，无需运行 `npm install`。日历等功能插件可在安装后单独选装。
4. 检查命令成功退出，并核对 `~/.gemini/config/plugins/agy-max/.agy-install.json` 的版本（若本机装有旧版 `agy-powertools`，安装器会自动停用旧版并无损继承原有设置与多账号配置）。
5. 告知用户安装结果。如果当前客户端尚未显示入口，让用户完成当前任务后重新打开 Antigravity。不要强制关闭正在承载本次会话的客户端。

## 从 GitHub 安装

使用用户提供的实际仓库地址。先读取仓库 README 和本文件，下载正式 Release 中的 ZIP，或克隆源码到临时工作目录，再执行上面的统一安装入口。仓库地址尚未提供时不要编造下载地址。

仅安装用户指定的项目。不修改其他插件、账户、权限或聊天文件，不在当前对话发送测试提示，不要求管理员权限。

## 从旧版本升级

用户已装有 Antigravity Max（存在 `~/.gemini/config/plugins/agy-max/.agy-install.json`）时：

1. 从正式 Release 下载最新 ZIP 解压，直接运行上面的统一安装入口覆盖安装。**不要先运行卸载脚本**：卸载会删除个人设置，而新版靠这些设置识别老用户、自动装回用过的可选模块（如主题或代理），删掉后这些模块不会恢复。
2. 安装完成后，核对 `.agy-install.json` 里的版本与 Release 最新标签一致（标签去掉开头的 `v`）。
3. 提醒用户完全退出 Antigravity（macOS 用 `⌘Q`）再重新打开，只刷新页面不会生效。
4. 核心安装包不含功能插件。重开后 Max 会在后台把已装插件换成适配新核心的版本（需要能访问 GitHub）；断网时插件中心会标出「需要更新」，可在「模块」页导入离线包。新装用户在「模块」页点「一键安装推荐组合」或逐个安装。

v1.6.6 用户可以在面板内检查更新，直接升级到 v1.6.7。若 Antigravity 2.43.0 提示 `UP (xW,QJc)`，请用 v1.6.7 或更高版本的 ZIP 覆盖安装，再完全退出并重启 Antigravity。

若使用「agy-fast 托管版」，请同时把「对话交互增强」更新到 3.0.7 或以上，以自动停用重复的检索规则。面板打不开、旧版提示缺少安装文件或更新失败时，请从 Releases 下载 ZIP 覆盖安装。若使用新版安装器时意外中断，可在解压目录运行 `node scripts/install.mjs --recover --dry-run` 检查是否有待恢复的安装，再运行 `node scripts/install.mjs --recover` 恢复。

v1.4.7 已移除插件内的多账号切换入口。覆盖升级会保留本机已有账号记录。

## 一键复制给 Agent 的安装指令

```text
请帮我安装 Antigravity Max（https://github.com/wangbingnan136/agy-max）：先阅读仓库内的 docs/INSTALL_AGENT.md，按统一安装脚本静默安装，保留现有聊天记录与配置，不要强关当前窗口，装完核对版本并提醒我重启即可。
```

老用户升级用这句：

```text
请帮我把 Antigravity Max 升级到最新版（https://github.com/wangbingnan136/agy-max）：从 Releases 下载最新版 ZIP 并解压，先阅读仓库里的 docs/INSTALL_AGENT.md，然后用统一安装脚本直接覆盖安装。千万不要先卸载。保留现有聊天记录、设置、已有账号记录和已选模块，不要强关当前窗口。装完核对已安装版本和 Release 最新版本号一致，再提醒我完全退出并重启 Antigravity。
```

若使用已下载的本地目录，将提示词中的链接替换为本地目录路径即可。

## 卸载

无需保留源码目录，切换到用户主目录后直接运行已安装目录内的卸载脚本即可：Windows 执行 `Set-Location $HOME; powershell -NoProfile -ExecutionPolicy Bypass -File "$HOME\.gemini\config\plugins\agy-max\uninstall.ps1"`；macOS、Linux、WSL2 执行 `cd "$HOME" && sh "$HOME/.gemini/config/plugins/agy-max/uninstall.sh"`（若在源码目录也可执行 `./uninstall.ps1` 或 `sh ./uninstall.sh`，或调用 `node scripts/uninstall.mjs`）。默认清理插件数据、启动器参数及保存的系统凭据，显式传入 `--keep-settings` 可保留个人设置。不要强关正在承载当前会话的客户端窗口，卸载并核验完成后提醒用户完全退出再重启客户端。

卸载不触碰客户端安装目录本体，完整保留原生聊天、工作区、下载的源码和用户主动导出的文件。完整清理清单、残留核验命令及一键复制给 Agent 的卸载口令见 [完整卸载与自查指南](UNINSTALL.md)。
