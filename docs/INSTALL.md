# 安装与启动

## 当前公开预览

[Alpha 3.3 发布页](https://github.com/Truman-Duo/Gitgo/releases/tag/v1.0.0-alpha.3.3)提供安装包、SHA-256 校验文件和各平台的切换说明。下载后按对应校验文件核对安装包。

| 平台 | 安装方式 |
| --- | --- |
| Windows x64 | 运行 Setup 安装器，或使用发布页的 Portable 单文件。Setup 可选择复用现有配置或使用独立配置。 |
| macOS 26 ARM64 | 解压对应归档，按发布页说明运行 `install.sh`。 |
| Linux x86_64 与 ARM64 | 解压对应归档，按发布页说明运行 `install.sh`。 |

从旧版切换时先退出 Gitgo，再按发布页的步骤操作。Alpha 3.3 默认保留配置。需要清理配置、凭据或项目元数据时，见[退出与卸载](#退出与卸载)。

首次启动后在 `/config` 设置模型服务商和模型。用 `/preferences`（简写 `/prefs`）调整显示、工作偏好和按键。在 `/prefs work` 直接选择终端、编辑器和搜索服务。更改终端会在下次启动生效。项目列表首页用 `/version` 查看当前版本与更新选项。原生执行与受保护 Git 的平台前提见[原生沙箱要求](NATIVE_SANDBOX.md)。

## Alpha 3.1 Windows 受管 ZIP（历史说明）

从 [Alpha 3.1 Release](https://github.com/Truman-Duo/Gitgo/releases/tag/v1.0.0-alpha.3.1) 下载 Windows x64 ZIP 和对应校验文件，核对 SHA256 后完整解压。不要单独复制主 EXE 或覆盖旧安装。Alpha 3 不能通过旧版 `/update` 直接升级到 3.1；本次使用独立管理安装，保留旧安装及数据备份。在解压目录打开 PowerShell，指定尚不存在的安装和命令目录，例如：

```powershell
.\install-managed.ps1 -Root "$env:LOCALAPPDATA\GitgoPreview\install" -BinDir "$env:LOCALAPPDATA\GitgoPreview\commands"
& "$env:LOCALAPPDATA\GitgoPreview\commands\gitgo.ps1"
```

安装不修改全局 PATH、注册表或执行策略。命令目录在安装根之外；保留完整解压包，安装后从生成的公共命令启动，不直接启动 `install/active` 内部文件。已有普通安装不会自动接管，保留旧安装和项目数据备份。

下载时核对对应版本的资产和验证摘要；源码、冻结包与人工终端验收分别记录，历史结果见 [版本](VERSION.md)。

首次启动选择检测到的终端并保存，然后在 `/config` 添加 Provider。Windows 凭据按当前用户加密保存。之后修改终端在下次启动生效，历史仍使用相同项目数据。

执行前需要满足[原生沙箱配置](NATIVE_SANDBOX.md)，缺少隔离或操作员前提时会明确拒绝。Windows 本期使用 PowerShell。`/update` 可分别控制自动检查、自动下载、退出时安装，也可手动检查；安装等待干净退出，不强停活动任务。发行包只配置已发布的预览渠道，尚无稳定版时稳定渠道显示未配置。版本切换不回退用户数据，具体边界见 [Alpha 3.1](ALPHA_3_1.md)。

Linux 原生工具执行和受保护 Git 都需要 root 拥有、普通用户不能修改的 bubblewrap 0.11.1 或更新版本，并支持描述符挂载及无特权用户命名空间。Ubuntu 24.04 默认软件仓库的 0.9 系列缺少所需能力。请由操作员通过可信系统管理方式准备。CI 在临时 worker 安装校验摘要固定的构建，应用在原生工具分配 cgroup 前检查 helper 能力。其他 Linux 前提见[原生沙箱配置](NATIVE_SANDBOX.md#linux系统前提)。

## 源码启动

在仓库根目录运行：

```text
run_dashboard_native.bat
```

入口使用 Gitgo Python、Bun 和完整 Dashboard。正式终端需要 ANSI 颜色；`NO_COLOR=1` 或 `TERM=dumb` 会影响外观。浏览器、简化 renderer 和隐藏 PTY 不能替代可见终端验收。

环境和验证要求见 [贡献指南](../CONTRIBUTING.md)。Windows 构建与可选安装器见 [打包说明](../packaging/README.md)。

## 退出与卸载

卸载前退出 Gitgo。卸载默认仅移除软件及其启动入口，保留配置和已保存的凭据。Windows 安装版可在卸载窗口选择同时清除当前安装所用的默认配置或独立配置。macOS 和 Linux 可通过 `uninstall.sh --remove-config` 清除默认配置和凭据。

清除配置时，默认保留项目内的 `.gitgo`。需要清除时，Windows 请额外勾选该选项，macOS 和 Linux 请另加 `--remove-project-metadata`。此操作只处理已登记、可核验的本地项目元数据。项目目录、源码、Git 仓库、worktree 和项目外的运行历史均保留。

手工指定到其他目录的配置文件、旧版本备份及其他独立配置由用户自行管理。

## 平台范围

安装包覆盖的目标见[当前公开预览](#当前公开预览)。各平台的原生工具与受保护 Git 能力按其实际支持范围使用。平台前提和历史验收见[原生沙箱](NATIVE_SANDBOX.md)与[已知限制](KNOWN_ISSUES.md)。

采用新启动器的 macOS 管理安装会在 Gitgo 正常退出后应用已确认的更新。安装结束后用同一个启动命令重新打开 Gitgo。签名、包完整性和新版启动检查仍会执行，启动检查失败时恢复旧版。其他仍持有安装使用权的实例会阻止替换。要从要求重启 macOS 的旧启动器切换到这一流程，请先手动安装一次包含新启动器的完整发行包。

更新占用检查只覆盖受启动器管理的会话及仍持有安装租约的运行时。若其他 Gitgo 实例导致显式更新被拦截，退出码为 2。关闭占用实例后，重新打开更新面板确认已准备好的候选包即可。确认票据只对原会话有效。

API 13 保留可随已接纳程序升级的更新引擎，启动器只监督固定类型的受限探针。早期 API 12 采用初装时固定的引擎，不能通过普通程序更新取得新的启动器能力；请用完整发行包切换，不修改注册文件冒充新版启动器。

启动检查失败时，退出报告提供更新状态及错误码。详细阶段、原因、耗时、退出码和清理记录与对应更新事务保存在安装目录的 `transactions/<事务 ID>/health-failure.json`。探针原始输出可能含环境信息，仅记录标准错误的字符数。诊断不扩展旧启动器的回执协议，也不作为更新成功或清理完成的权威。
