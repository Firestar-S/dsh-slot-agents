# Changelog

## 0.6.1 - 2026-12-19

- 收紧示例资料库的打包白名单，拒绝额外资产和符号链接。
- 补充首次协作示例、权限及费用说明、发布验收与回退流程。

- 修复任务归档在 Coordinator 空闲时写入 `developer/message`，导致 DSH 重载会话时报 `developer/message does not match an open turn and step` 并拒绝恢复的问题。归档现在只保存任务状态与回执；上下文替换推迟到 Coordinator 下一次真实模型请求的打开 step 内提交。

## 0.6.0 - 2026-12-17

首个公开版本。

- 使用 native module 定义模块化多代理团队；同一模块定义可以创建多个隔离实例。
- 六种角色保持各自独立的会话上下文、工具范围和交接责任。
- 支持 pre/post 审阅、typed handoff、任务与调用账本、调用排队与显式子调用。
- 增加 Web 工作台：任务看板、任务详情、实例分组、内部调用明细、请求待办与资产草稿批准。
- 工作区资料库支持不可变 module、skill、document 包，并附带一组可 seed 的示例。
- 任务运行记录使用带签名与锚点的版本化存储；保留工作台内的恢复、归档和存储维护入口。
- 兼容 DSH 0.3.0-rc.2，使用 React 19 客户端构建。
- 修复 DSH 0.3 启动阶段工具注册表尚未就绪时根会话初始化失败的问题；Host 预检会等待异步根初始化完成。
- 运行时资料库固定使用 `<workspace>/library`，不再自动识别旁边的 `slot-agents` 或 `dsh-slot-agents` 源码目录，避免运行记录意外落入插件仓库。
