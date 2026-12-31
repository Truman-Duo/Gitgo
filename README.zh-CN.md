<p align="center">
  <img src="./assets/brand/readme/gitgo-logo.png" width="88" alt="Gitgo">
</p>

<h1 align="center">Gitgo</h1>

<p align="center"><strong>一套本地优先的 Agent 编排系统（harness）。</strong></p>
<p align="center">Gitgo 在同一个终端环境中整合任务编排、版本和资产维护管理、项目记忆与工作台。你可以用自然语言交代工作，核对实际改动与验证结果，再沿着同一项目的记录继续推进。</p>

<p align="center">
  <a href="https://github.com/Truman-Duo/Gitgo/releases/tag/v1.0.0-alpha.3.3"><img src="./assets/brand/readme/preview.svg" height="22" alt="预览版 Alpha 3.3"></a>
  <a href="./LICENSE.md"><img src="./assets/brand/readme/license.png" height="22" alt="Apache-2.0 许可"></a>
  <br>
  <a href="#快速开始"><img src="./assets/brand/readme/windows.png" height="22" alt="Windows x64"></a>
  <a href="#快速开始"><img src="./assets/brand/readme/macos.png" height="22" alt="macOS 26 ARM64"></a>
  <a href="#快速开始"><img src="./assets/brand/readme/linux.png" height="22" alt="Linux x64 / ARM64"></a>
</p>

<p align="center">
  <a href="https://github.com/Truman-Duo/Gitgo/releases/tag/v1.0.0-alpha.3.3">下载</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="#当前各部分的能力界限">能力界限</a> ·
  <a href="./docs/README.md">文档</a> ·
  <a href="./README.md">English</a> · <strong>简体中文</strong>
</p>

## Gitgo 提供哪些能力

### 编排

编排把用户的目标组织成可以执行、核对和继续推进的任务，再协调模型、工具和执行进程。Gitgo 在任务里记录确认后的要求、各项工作的先后关系和验收条件。Agent 可以直接处理，也可以分配工作给多个进程。中途有新要求时，可以修订原任务，交付时可根据实际操作记录和测试结果核查完成情况。

### 版本和资产维护管理

资产是项目中需要持续维护的一份文件或一组文件。Gitgo 记录它包含哪些文件、由谁维护、哪一版已确认，后续变更可以沿用同一项资产的维护记录。普通目录和 Git 项目都可以这样管理文件。Git 项目还可以通过 `/publish` 选择和核对变更、准备提交和 PR，以及从经过检查的提交制作和发布版本包。

### 项目记忆

项目记忆保存过去工作中值得复用的做法，供 Agent 在后续任务中查找。Gitgo 可以从任务记录整理候选经验，由用户审阅。经过确认的经验可以保留具体问题、解决步骤和验证结果，也可以提炼成注明适用条件的通用做法。

### 工作台

工作台是 Agent 整理项目数据并执行计算的地方。它可以引用工具结果或项目中的结构化数据，做计数、去重和汇总，再把中间结果用于下一步计算。数据来源、计算步骤和结果一起保存在一份工作稿里，供以后继续计算或核对交付中的数字。

## 架构示意

```mermaid
---
config:
  block:
    padding: 32
---
block-beta
    columns 3
    USER["用户与 Agent"] space MEMORY["项目记忆<br/>待审、实例与抽象经验"]
    ASSETS["项目资产<br/>代码、文档与其他成果"] TASK["编排<br/>需求、依赖与验收"] EVIDENCE["项目材料与执行证据"]
    VERSION["版本和资产维护<br/>范围、责任与已接纳版本"] space WORKBENCH["工作台<br/>带来源的计算结果"]
    DELIVERY["可交付成果<br/>文件与发行版本"] space:2

    USER <--> TASK
    TASK --> EVIDENCE
    TASK --> ASSETS
    EVIDENCE --> WORKBENCH
    WORKBENCH -- "引用结果" --> TASK
    EVIDENCE -. "整理与审阅" .-> MEMORY
    MEMORY -- "召回相关经验" --> USER
    ASSETS --> VERSION
    VERSION --> DELIVERY

    classDef hub fill:#304940,stroke:#718b79,color:#ffffff,stroke-width:1.5px
    classDef capability fill:#f3eee1,stroke:#9b8d73,color:#222a25
    class TASK hub
    class VERSION,MEMORY,WORKBENCH capability
```

## 当前各部分的能力界限

以下以 [Alpha 3.3 公开预览](https://github.com/Truman-Duo/Gitgo/releases/tag/v1.0.0-alpha.3.3)为准。

| 部分 | 当前范围 |
| --- | --- |
| 编排 | 按已确认的要求和已说明的先后关系推进。某项改动还会影响哪里，由 Agent 结合项目材料判断。 |
| 版本和资产维护管理 | 维护范围以登记的文件为准。推送、发 PR 或发布需要相应权限和确认，当前可从同一仓库内的分支创建 PR 或 MR。 |
| 项目记忆 | 供后续查用的经验需经过审阅，并在记录的项目或适用条件下使用。 |
| 工作台 | 可以按选定的数据和规则计算，并核对已关联的数量或项目清单。材料是否选齐、算法是否合适，仍需要审查。 |

## 快速开始

1. 从 [Alpha 3.3 发布页](https://github.com/Truman-Duo/Gitgo/releases/tag/v1.0.0-alpha.3.3)下载适合的平台包。预览版提供 Windows x64、macOS 26 ARM64 和 Linux x86_64 / ARM64。[安装说明](./docs/INSTALL.md)
2. 启动 Gitgo，在 `/config` 添加模型服务商和模型。[配置说明](./docs/CONFIGURATION.md)
3. 打开项目目录，试着问「核对本轮的执行结果，整理一份说明，并列出还需核验的事项」。

### 从源码启动

在 Windows 上，按[开发入口](./CONTRIBUTING.md#开发入口)准备 Python、Bun 和项目依赖，然后在仓库根目录的 PowerShell 中运行下面的命令。

```powershell
.\run_dashboard_native.bat
```

启动后可以在 `/config` 配置模型服务商和模型。在 `/prefs work` 选择终端、编辑器和搜索服务。在项目列表页使用 `/version` 查看版本和更新选项。

## 文档与验证

[使用文档](./docs/README.md) · [功能状态](./docs/IMPLEMENTATION_STATUS.md) · [验证记录](./docs/VALIDATION.md) · [已知限制](./docs/KNOWN_ISSUES.md) · [问题与进展](https://github.com/Truman-Duo/Gitgo/issues)

## 参与贡献

在自己的 fork 开发，按[贡献流程](https://github.com/Truman-Duo/Gitgo/blob/maint/alpha3.1/CONTRIBUTING.md)选择接纳分支。提交时用 [PR 模板](./.github/PULL_REQUEST_TEMPLATE.md)说明改动和实际验证。

[源码开发](./CONTRIBUTING.md#开发入口) · [安全报告](./SECURITY.md)
