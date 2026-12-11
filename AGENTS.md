## Build and Validation Policy

- Codex 负责源码分析、实现、修复和测试编写。优先复用现有命令及已确认的工作流，默认只运行与修改直接相关的编译、lint 和定向测试。定向测试失败时，继续分析并修复当前任务范围内的问题。无法解决时，明确报告阻塞原因及未完成事项。完工时提供可直接执行的后续验证命令、预期结果及必要的手动验收步骤。
- 全量回归、VSIX 打包、扩展安装、完整跨编辑器验收及 Git 提交或推送均按用户明确要求执行。包版本、依赖和 LS 子模块由维护者显式更新。
- 通信、执行状态、进程生命周期等高风险改动，应增加必要的专项验证并说明原因。精简日志，保留必要的正确性检查，不操作科研 MATLAB Session。

## LS 开发与集成

- LS 功能开发默认在独立仓库 `D:/Dev/MATLAB-language-server` 进行。LS 定向测试、编译和 Zed 实机验收均使用该仓库及其构建产物。
- Extension 的 `server` 子模块用于集成已验收的 LS checkpoint。先在独立仓库提交，再由维护者通过 Git 更新子模块引用。日常同步通过 Git 完成。
- 提供实机验收步骤前，明确核对源码所在 checkout、实际构建产物的绝对路径及编辑器实际加载的路径。

## Roadmap 协作

- 两个 fork 共用 Extension 仓库 `concise` 分支的 [Roadmap](https://github.com/linbdnil/MATLAB-extension-for-vscode/blob/concise/docs/roadmap.md)。有 Extension checkout 时，优先读取其中的 `docs/roadmap.md`，以便纳入尚未发布的更新。
- 每个新阶段开始前先查阅 Roadmap。独立 checkout 中若本地文档和远端链接均不可用，依据当前任务、LS 源码与 Git 历史继续，并注明路线图状态待核对。
- 阶段完成后，在 Extension Roadmap 中依据实际实现和验收结果增量更新。阶段优先级由维护者决定，普通小型 Bug 修复无需强制更新。
