# Native 根保留的签发版本存储

Module 重写保留签发 ledger 的不可变对象、manifest 与工作区外 anchor；它不是 ModuleSpec 格式，也不是新的 reusable package store。可复用包另见 [数据模型](<data-model.md>)。

```text
<library>/task-record/<rootId>/
  root.json
  manifests/<generation>.json
  objects/module-state/<rootId>/<revision>.json
```

native root 标记为 `slot-agents/module-root`，当前 runtimeVersion 为 2。每次保存向 SlotStore 追加一个不可变 `module-state` revision；该对象包含实例、调用、角色描述符、消息/投递、请求以及**原生 task ledger 投影**。旧的 runtimeVersion 1 根不会自动解释或迁移，请新建会话。

## 职责

- [SlotStore](<../../../src/store/slot-store.js>) 写不可变版本、manifest 与 anchor 提交头，校验 canonical JSON/hash/MAC，维护单写者 ownership。
- [ModuleStore](<../../../src/runtime/module-store.js>) 负责 native root/module-state 的校验、原子保存与重开。它每次在一个 SlotStore transaction 中追加一个 `module-state` revision。
- [NativeLedger](<../../../src/runtime/native-ledger.js>) 是记录内的 task ledger 投影，不再是独立存储；实例、调用、投递、会话与台账共享同一个提交。

角色签名是 Host 代持的 exact revision/hash approval，不声称模型持有私钥。键与提交头不应放入 Agent 可写工作区。损坏、缺文件、错 MAC/anchor 或 ownership 不清时失败关闭；不自动清 stale writer lock。

## 不可变不等于业务回滚

版本文件与已完成结果保留审计；修改内容需要新 revision 与新的适用审批。存储层重新激活历史指针不是对外部文件、网络或 shell 副作用的撤销，也不是恢复模型会话的通用产品入口。旧 flow-confirm/flow-restore/flow-archive 命令不属于 native API。

native 状态与 task ledger 投影现在是同一个持久化边界。若 Host 在 handoff 或结果保存之间中断，仍必须按真实 facts 恢复：同一提交解决的是内部状态一致性，不是外部副作用回滚。native recovery 对 sent/unconfirmed 禁止自动重放。

运行记录不是可复用资产，草稿/归档/ignored live 数据不因重写而自动删除。
