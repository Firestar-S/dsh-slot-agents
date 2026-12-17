# library/task-record

当前 native module 根的非共享运行状态。每个根以 session id 命名，位于 `<rootId>/`；它由 `ModuleStore` / `SlotStore` 维护，不是可复用资产，不要手工编辑，也不要复制进发布包。

- `root.json`：根标记（运行时格式/版本、模块定义、cwd、创建时间）。
- `manifests/<generation>.json`：受外部锚点约束的唯一提交点。
- `objects/module-state/<rootId>/<revision>.json`：不可变运行状态版本；热记录包含实例、调用、角色会话、投递与任务账本。
- `objects/module-history/...`：已终结归档调用的签名历史包，热状态只保留引用。
- `content/<sha256>.json`：多个版本共享的去重不可变正文。
- `.writer.lock`：单写者文件锁；确认所有写者停止前不要手动移除。

读取、复用或回滚时由运行时校验正文与 MAC；缺失或损坏应显式失败关闭。恢复是否执行还由外部锚点的 `needsRecovery` 决定；旧根不会自动迁移，需在新会话中创建 native 根。维护和深检使用 Dashboard 的存储面板或 `SlotStore.verify({ deep: true })`。
