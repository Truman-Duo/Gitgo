<p align="center">
  <img src="./assets/brand/readme/gitgo-logo.png" width="88" alt="Gitgo">
</p>

<h1 align="center">Gitgo</h1>

<p align="center"><strong>A local-first agent orchestration system (harness).</strong></p>
<p align="center">Gitgo brings task orchestration, version and asset management, project memory, and a data workbench into one terminal environment. Give instructions in natural language, review changes and verification results, and resume work from the same project.</p>

<p align="center">
  <a href="https://github.com/Truman-Duo/Gitgo/releases/tag/v1.0.0-alpha.3.3"><img src="./assets/brand/readme/preview.svg" height="22" alt="Alpha 3.3 preview"></a>
  <a href="./LICENSE.md"><img src="./assets/brand/readme/license.png" height="22" alt="Apache-2.0 license"></a>
  <br>
  <a href="#quick-start"><img src="./assets/brand/readme/windows.png" height="22" alt="Windows x64"></a>
  <a href="#quick-start"><img src="./assets/brand/readme/macos.png" height="22" alt="macOS 26 ARM64"></a>
  <a href="#quick-start"><img src="./assets/brand/readme/linux.png" height="22" alt="Linux x64 / ARM64"></a>
</p>

<p align="center">
  <a href="https://github.com/Truman-Duo/Gitgo/releases/tag/v1.0.0-alpha.3.3">Download</a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="#current-capability-limits">Capability limits</a> ·
  <a href="./docs/README.md">Documentation (中文)</a> ·
  <strong>English</strong> · <a href="./README.zh-CN.md">简体中文</a>
</p>

## What you can do with Gitgo

### Orchestration

Orchestration turns a user's goal into an executable task and coordinates the models, tools, and processes involved. Gitgo keeps the confirmed requirements, dependencies, and acceptance criteria with the task. An agent can handle the work directly or distribute it across processes. Requirements can be revised within the same task, and the delivery can be checked against recorded actions and test results.

### Version and asset management

An asset is a file or group of files that a project needs to maintain over time. Gitgo records which files it includes, who maintains it, and which version has been accepted, so later updates can continue from the same record. Asset maintenance works in ordinary folders and Git projects. In a Git project, `/publish` lets you select and check changes, prepare commits and pull requests, and package and release a checked commit.

### Project memory

Project memory preserves useful practices from earlier work so agents can find them during later tasks. Gitgo can extract candidate lessons from task records for the user to review. Reviewed lessons can retain a specific problem, the steps that solved it, and how the result was checked. They can also be distilled into more general practices with clear conditions for reuse.

### Workbench

The workbench is where an agent organizes project data and performs calculations. It can use structured project data or tool results to count, deduplicate, and summarize values, then feed intermediate results into further calculations. The sources, steps, and results stay together in a notebook that can be revisited or used to check numbers in a delivery.

## Architecture

```mermaid
---
config:
  block:
    padding: 32
---
block-beta
    columns 3
    USER["You and your agent"] space MEMORY["Project memory<br/>Pending, project and<br/>abstract lessons"]
    ASSETS["Project assets<br/>Code, documents<br/>and other outputs"] TASK["Orchestration<br/>Requirements, dependencies<br/>and acceptance"] EVIDENCE["Project material<br/>and execution evidence"]
    VERSION["Version and asset management<br/>Scope, ownership and<br/>accepted versions"] space WORKBENCH["Workbench<br/>Calculations with sources"]
    DELIVERY["Deliverables<br/>Files and releases"] space:2

    USER <--> TASK
    TASK --> EVIDENCE
    TASK --> ASSETS
    EVIDENCE --> WORKBENCH
    WORKBENCH -- "Use results" --> TASK
    EVIDENCE -. "Review lessons" .-> MEMORY
    MEMORY -- "Recall relevant lessons" --> USER
    ASSETS --> VERSION
    VERSION --> DELIVERY

    classDef hub fill:#304940,stroke:#718b79,color:#ffffff,stroke-width:1.5px
    classDef capability fill:#f3eee1,stroke:#9b8d73,color:#222a25
    class TASK hub
    class VERSION,MEMORY,WORKBENCH capability
```

## Current capability limits

This applies to the [Alpha 3.3 public preview](https://github.com/Truman-Duo/Gitgo/releases/tag/v1.0.0-alpha.3.3).

| Area | Current scope |
| --- | --- |
| Orchestration | Work follows confirmed requirements and the stated order of dependent steps. The agent uses the project materials to judge what else a change affects. |
| Version and asset management | Maintenance covers the files you register. Pushing, opening a request, and releasing need the appropriate permissions and confirmation. You can open a PR or MR from a branch in the same repository. |
| Project memory | Future tasks use reviewed lessons within their recorded project or conditions. |
| Workbench | You can calculate from selected data and check claims tied to a count or list. The choice of inputs and method still needs review. |

## Quick start

1. Download the package for your platform from the [Alpha 3.3 release](https://github.com/Truman-Duo/Gitgo/releases/tag/v1.0.0-alpha.3.3). Preview packages are available for Windows x64, macOS 26 ARM64, and Linux x86_64 / ARM64. [Installation (中文)](./docs/INSTALL.md)
2. Launch Gitgo and configure a model provider and model in `/config`. [Configuration (中文)](./docs/CONFIGURATION.md)
3. Open a project folder and try, “Check the results of this round of work, write a handoff note, and list anything that still needs verifying.”

### Run from source

On Windows, follow the [development setup (中文)](./CONTRIBUTING.md#开发入口) to prepare Python, Bun, and the project dependencies, then run this command from the repository root in PowerShell.

```powershell
.\run_dashboard_native.bat
```

After launch, configure your model provider and model in `/config`. Choose your terminal, editor and search service in `/prefs work`. Use `/version` on the project list to see version and update options.

## Documentation and validation

[Usage](./docs/README.md) · [Feature status](./docs/IMPLEMENTATION_STATUS.md) · [Validation](./docs/VALIDATION.md) · [Known limitations](./docs/KNOWN_ISSUES.md) · [Issues](https://github.com/Truman-Duo/Gitgo/issues)

## Contributing

Develop in your own fork and follow the [contribution workflow (中文)](https://github.com/Truman-Duo/Gitgo/blob/maint/alpha3.1/CONTRIBUTING.md) to choose a target branch. Use the [pull request template](./.github/PULL_REQUEST_TEMPLATE.md) to describe the change and its verification.

[Source setup (中文)](./CONTRIBUTING.md#开发入口) · [Security reporting](./SECURITY.md)
