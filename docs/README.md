# Slot Agents 文档

Slot Agents 是 DeepSeek Harness 的原生多代理团队插件。本目录只保留当前运行时和用户操作相关的说明。

## 使用

- [使用指南](slot-agents/guides/usage.md)：新会话、模块/实例/调用、输入绑定、审阅、暂停和恢复。
- [工作台说明](slot-agents/workbench.md)：任务看板、实例组、内部调用、资产草稿和任务确认。
- [任务档案与调用详情](slot-agents/guides/task-dossier.md)：只读任务历史、证据和归档。
- [资料库布局与示例](../library/README.md)：module、skill、document 的目录、不可变包约定和 seed 流程。
- [Markdown 文档流转](DOCUMENTS-CLI.md)：导入、查询版本与精确导出。

## 设计与实现

- [总体架构](slot-agents/core/ARCHITECTURE.md)：定义、身份、授权、审阅、任务账本和存储边界。
- [数据模型](slot-agents/core/data-model.md)：ModuleSpec、ModuleInstance、Call 和包格式。
- [Reviewer 协议](slot-agents/core/review-protocol.md)：pre/post 审阅、stash 重置、报告核验和升级路径。
- [消息与输入投影](slot-agents/core/message-projection.md)：各角色能看到什么，以及导致暂停的交接失败如何处理。
- [Native 存储](slot-agents/core/slot-store.md)：不可变状态版本、manifest、anchor 和恢复边界。
- [Native skills 与包工具](skills.md)：skill 上下文、JSON-stdio 工具实现和权限边界。
- [能力策略扩展](CAPABILITY-POLICIES.md)：私有领域如何注册不透明授权、接管工具可见性并在 Host 调用前强制检查，以及 `preview_capabilities` 的语义。

当前版本只面向 native module 架构。旧 workflow、employee、roster 和旧工作台说明不属于当前 API；如果旧会话提示 legacy runtime，请保留原记录并新建会话。
