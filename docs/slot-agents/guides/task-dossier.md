# 历史任务档案说明与 native Call 详情

> 本路径原先描述 0.5 workflow 工作台的 task dossier、flow-task 工具、任务复制和完整 surface 继承。那些 UI/API 不再是当前 native 模块的操作契约；不要按旧文档执行或推断已接线。

当前用户入口见 [使用指南](<usage.md>)，数据结构见 [定义/实例/调用](<../core/data-model.md>)。native 管理围绕 instanceId/callId、typed outputs、caller acceptance、请求、暂停/取消与明确恢复展开。

- 当前入口是工作台的“任务详情”：默认显示只读回合对话，一页一个回合；原始档案默认折叠，并包含任务 `control` / `lifecycle` 的暂停、恢复和中止审计记录。对话只读，不提供追问发送；新增需求请回主会话发送，除非 Coordinator 在派发前显式 `select_task`，否则会是新任务。
- call 详情以实际保存的目标、端口、状态、证据和结果为依据，不按标题或正文关键词猜测归属。
- succeeded 与 caller accepted 是不同事实；取消/indeterminate 不伪装成功。
- 相关追问不应自动重跑已完成 call，也不能通过复制旧输出制造新签发权限。
- 已知 instance.module 可以 derive 为新的资产草稿；它不是历史对话复制，不能混入绑定 secrets 或随机运行输出。preview 后由真人 exact-hash 批准发布。
- 跨实例观察/消息仅经 Host issued handles 与 consumed typed ports；不开放任意会话 transcript。

原有 context lifecycle、report history 的辅助测试只证明对应算法，不代表旧档案面板、复制团队或 TTL 在 native runtime 全部可用；以当前 native runtime 的行为为准。
