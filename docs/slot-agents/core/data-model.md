# Native 数据模型：定义、实例、调用与包

本页描述当前 native module 数据模型；旧 employee、workflow 和 roster 不是并行的有效运行格式。

## 三种可复用资产

| kind | 目录 | 定义格式 |
|---|---|---|
| modules | module | `slot-agents/module` |
| skills | skill | `slot-agents/skill` |
| documents | document | `slot-agents/document` |

以上格式版本均为 1。ModuleSpec 的 positions 是唯一岗位结构；多个 Agent 岗位合法。单 Agent 是一个 entry 为 Agent 的叶子 module；岗位配置直接内联 role/context/skills/documents/tools/inputs/outputs，不再有独立 AgentSpec 资产或 position `agent` 引用。Supervisor、Reviewer、Provisioner、Agent、Coordinator、Clerk 角色的权力来自 Host policy，不来自作者的标签或提示词。

Skill 提供 context 和可选工具实现；原生工具 allow/deny 是岗位策略，不能与工具实现声明混为一谈。Document 提供数据文本。业务算法不属于通用运行时。

## 包与引用

```text
<library>/<module|skill|document>/<safe-id>/<revision>/
  definition.json
  manifest.json
  ...包内资源
```

发布不可覆盖。manifest 对定义和全部资源的原始字节计算 SHA-256，并对不含 digest 字段的 canonical manifest payload 计算 package digest。引用恰为 `{id,revision,hash}`，其中 revision 为正整数、hash 为包摘要；不是仅定义正文的 hash，不接受 latest。读取会验证全部文件和 inventory。目录列表同时返回 coverage/errors，损坏不能伪装成不存在。

实现：[AssetLibrary](<../../../src/module/assets.js>)、[PackageStore](<../../../src/store/package-store.js>)。

## 任务、调用、assignment 与项目组

```text
User Task / 任务组 (task-record, task-group-*)
  ├─ Call (call-*, 一次 instance 调用)
  │    ├─ Ledger Task (task-*, 签名交接记录)
  │    ├─ Assignment (work/hire/release; call.assignments)
  │    └─ Child Call (call-*, parentCallId; 独立项目组)
  └─ Instance (instance-*; 同一实例一次一个活跃 call)
```

- **User Task / 任务组**：`root.context.state.tasks` 中的人类任务卡，持有 `callIds`/`instanceIds`，用于路由与归档。任务完成/归档是人工决定，不因 call 成功自动发生。一个任务可以拥有多个 call 和多个 instance。
- **Ledger Task**：`root.ledger` 中的签名交接记录（call 的 task、assignment 的 task、review/provision task），用于审计和授权；它不是用户任务卡，也不是调度容器。代码里 `assignment.taskId` 和 `call.taskId` 都指向这一层，阅读时必须与 User Task 区分。
- **Call**：对一个 instance 的一次调用，带 objective/inputs/constraints/acceptance/outputContract/contractHash。一个 instance 同一时间只有一个活跃 call，其余 FIFO 排队；一个任务可以包含多个 call。
- **Assignment**：call 内的受审工作单元（work/hire/release），记录在 `call.assignments`，引用一个 Ledger Task。它不是 call，也不能包含 call；call 可以有多个顺序 assignment。
- **Child Call**：带 `parentCallId` 的 call，目标是独立子项目组/实例。非叶子 child call 有自己的 assignments 和 Reviewer；叶子 child call 由父组 Reviewer 审阅后启动。子 call 不是父 call 的 assignment。
- **Instance / 项目组**：一个实例的运行时；同一实例一次一个活跃 call。子实例由父 Supervisor 创建并拥有。

### 串行与并行原则

- **一个 call 内**：work assignment 串行；同一时间只允许一个未完成 work（`planned`/`working`/`awaiting-work`）。`hire`/`release` 是独立 provisioning assignment，不占这个 work 槽位。不要在一个 call 内并行多个 work assignment。
- **一个 instance 内**：一次只跑一个活跃 call；额外 call 进入 FIFO 队列。`promote_queued_call` 用新项目组并行化一个 queued call。
- **跨项目组**：Coordinator 可以调用多个 root instance；Supervisor 可以用 `call_children` 对自己的直接子实例并行启动多个 child call（受 `maxActiveChildCalls` 限制）。这是受支持的并行单位。
- **依赖**：child call 之间的依赖用 composition/wiring 的精确 succeeded+accepted 输出表达，不使用 call 内 `dependsOn`（字段已移除）。
- **审阅**：work/hire/release 由本组 Reviewer 审阅；Supervisor 的 child call（含叶子 module）由本组 Reviewer 审阅后启动；Coordinator 的 root call 是 root 自审批。
- **权限**：child call 只能由拥有该子实例的直接上级 Supervisor 调度；Coordinator 与上上级 Supervisor 不能直接 call/cancel/accept child call。取消 root call 会级联 child call，这是生命周期收敛，不是 child 调度。
- **完成与 join**：父 call 的 `report` 要求所有 child call terminal；其中 `succeeded` 的 child 还必须 accepted，每个 child output 先 `accept_output`。work assignment 接受是 call 完成的必要条件；call 成功不会自动归档 user task。

## ModuleSpec / ModuleInstance / Call

- 定义是可复用、data-only 的结构，不包含会话记录。
- instantiate 创建独立 instanceId；相同定义允许 sibling 实例。
- call 必须使用就绪 instanceId，每次产生新 callId；一个项目组只有一个头部 Supervisor，因此同一实例默认 FIFO 排队（新 call 为 `queued`，当前调用结束后启动）。`promote_queued_call` 把 queued call 提前并行时会新建一个完整项目组并启动新 call（callId 改变，旧 queued call 取消，仍关联同一用户任务）。一个 call 可以有多个顺序 work assignment，但同一时间只有一个未完成 work（planned/working/awaiting-work）；上级 Supervisor 可用 `call_children` 并行启动多个即时子项目组，受 `maxActiveChildCalls` 限制，子 call 只能由拥有该子实例的直接上级 Supervisor 调度。组内并行 work assignment 仍不是运行时能力；需要时另行设计，不复用已删除的旧字段。
- instance bindings 创建时固定；call inputs 不能替换它们。
- 输出通过端口校验后成为 succeeded，但 caller acceptance 初始 pending。Reviewer 审签执行不等于 caller 接受结果。
- 调用完成释放该调用的 Agent seat；实例自己的治理角色可服务后续调用。不同实例不共享聊天历史。
- owning group 退役时下属实例一起退役；取消、indeterminate、拒绝输出不能伪装为成功或外部效果撤销。

## Typed 数据

端口属于 interface.inputs/outputs，明确 required/default、instance/call、标量约束及受限 schema。值区分 inline/reference/handle。consumes 控制岗位输入投影；Reviewer 独立审阅原始目标、精确方案和能力证据，而不是继承全部外部资料。参考[使用指南](<../guides/usage.md>)中的输入绑定说明。

uses/wiring 描述子模块的数据依赖；组合建议通过普通受审查 instantiate/call 推进，只有显式选定且 succeeded/accepted 的 child call 输出可消费，不读取可变 lastOutput。

## 草稿与运行态

[ModuleAuthoring](<../../../src/module/authoring.js>) 将 assetDrafts 放入 Host 持久化的 root record，草稿不出现在发布目录。草稿只收 modules / skills / documents；draft/preview 不运行代码。草稿由 Coordinator/Supervisor 的 `draft_asset`、`derive_module` 或程序产生；人类只在资产工作区批准/拒绝。发布必须由真人/宿主确认 exact contentHash；默认拒绝授权，模型自称 approvedBy 不构成批准。derive 只取已知 instance.module，不复制 transcripts、调用结果或绑定 secrets；包资源须显式提供审查过的字节。

任务根保存在 task-record 的单一 append-only `module-state` journal；task ledger 是记录内投影，与实例、调用、投递、会话共享同一次提交，而不是可复用资产。旧 runtimeVersion 1 根不自动迁移，请新建会话。用户任务记录可附带 `control` / `lifecycle`：暂停/恢复/中止的时间、操作者和原因只用于人工审计与面板显示，不进入 Coordinator 的任务内容；归档摘要保留这些字段。详见 [签发存储](<slot-store.md>)。不引入 epoch，也没有通用 compensation engine。
