# Native module architecture

本页描述当前 native module 架构。它不是给旧 workflow runtime 外加适配层；旧 workflow、employee 和 roster 不属于当前 API。

## 一份结构定义，三种身份

- **ModuleSpec**：`slot-agents/module` v1，数据-only JSON。声明 typed interface、positions、entry、uses、wiring、limits、工具实现。
- **ModuleInstance**：定义在所属任务组下的一个实例，带固定 instance bindings、definitionHash、bindingsHash、角色会话与 activeCallId。同一定义可有多个 sibling 实例，无跨实例上下文共享。
- **Call**：对已有 instanceId 的一次调用，带独立 objective、输入、约束、验收、输出契约与 contractHash。创建实例不会隐式调用；同一实例默认 FIFO 排队（`queued`），下一次调用不是重开已完成调用。一个项目组只有一个头部 Supervisor；`promote_queued_call` 会新建一个完整项目组并启动新 call（callId 改变，旧 queued call 取消，仍关联同一用户任务）。

module 是唯一可调用资产。单 Agent 是 entry 为 Agent 的叶子 module；岗位配置直接内联，不再有独立 AgentSpec 资产或 position `agent` 引用。角色标识与 position 标识不同，多个普通 Agent 岗位有效；初始执行目标是完整 supervised team，不把纯 agent 定义伪装成另一种模块运行模式。

position 是定义里的静态岗位模板；seat 是实例运行时的一个 Agent 会话，拥有独立上下文。`submit_plan` 统一为 operation=work/hire/release + target.agentId + input：work 指向已有 Agent，hire/release 指向本组 Provisioner；position 只作为 hire 的 input。`inputs.governance` 提供稳定的 Reviewer/Provisioner 与当前 Agent seat id。`call.assignments` 统一记录 work/hire/release assignment；当前活动 work 通过 assignment 状态和 taskId 查找，不再有 `call.work` 字段。同一 call 可以有多个顺序 work assignment，但同一时间只有一个活跃 work（`working`/`awaiting-work`）。Supervisor 可用 `call_children` 一次启动多个子 call（含叶子 module；统一遵循父组的 pre 审阅策略）；子 call 是独立项目组，只能由拥有该子实例的直接上级 Supervisor 调度，Coordinator 与上上级 Supervisor 不能直接操作。release 经 Reviewer 审核后退休 idle Agent，descriptor 保留在 `retiredSeats`，transcript 和审计保留。

## 任务、调用与 assignment 的层级

```text
User Task / 任务组  →  Call（一次 instance 调用）  →  Assignment（work/hire/release）
                              └─ Child Call（parentCallId；独立项目组）
```

- **User Task** 是用户任务卡/任务组，拥有 `callIds`/`instanceIds`，完成和归档由人决定。
- **Call** 是执行单位：一个 instance 的一次调用；同一实例一次只有一个活跃 call，其他 call 排队。
- **Assignment** 是 call 内的工作单位：`work`/`hire`/`release` 记录在 `call.assignments`，引用一个签名 Ledger Task；它不是 call，也不能包含 call。
- **Child Call** 是带 `parentCallId` 的独立 call/项目组；非叶子组有自己的 assignments 和 Reviewer，叶子 child 也走父组审阅策略；它不是父 call 的 assignment。
- **串并行原则**：一个 call 的 work assignment 串行（同一时间一个未完成 work）；一个 instance 一次一个活跃 call；并行只发生在项目组之间（Coordinator 多实例、Supervisor `call_children`、`promote_queued_call`）。child call 只能由直接上级 Supervisor 调度，依赖用 composition/wiring 的 accepted 输出表达。
- 详细定义和完成/join 规则见[数据模型](<data-model.md>)。

## 分层与职责

```text
DSH Host
  plugin.js                         native 根初始化、首请求闸门、恢复与资源释放
  dashboard/module-server.js        认证路由，复用真实 Coordinator 授权
  runtime/module-runtime.js         服务装配、根串行化、会话授权、任务计划和结算
    call-service.js / call-batch.js 调用准备、批次草稿与统一启动
    work-planner.js                work/hire/release 计划、验收与修订预算
    review-settlement.js           审阅后的批准/驳回结算
    result-service.js              Agent 结果、报告与附件投影
    call-history.js                已归档调用的签名历史包与按需读取
    call-queue.js                   FIFO 调度和晋升
    review-service.js               审阅投影与策略签发
    delivery-service.js             签名投递与 Host 交接
    turn-lifecycle.js               回合判定、重试和失败结算
    request-service.js              请求路由与响应
    role-prompts.js                 角色提示投影，不授予权限
    tool-registry.js                角色工具执行、准入与交接元数据
    module-instances.js             实例/调用一致性和状态
    module-composition.js           uses/wiring 的显式组合推进
    module-recovery.js              无副作用的恢复事实与计划
    module-monitor.js               观测到的 usage/工具结果与 stall 建议
    module-peers.js                 Host 注册的最小权限 peer handle
    module-store.js / module-state.js 单一 append-only module-state journal
    host-adapter.js                 真正 Host 会话与工具守卫
  module/                           spec、ports、compiler、wiring、suggest、
                                    authoring、assets、discovery、tools
  runtime/native-ledger.js          记录内 task ledger 投影（非独立存储）
  store/                            包存储、slot 版本、canonical JSON、锚点与写者锁
  core/roles.js                     六种角色名称，不授予权限
```

业务 source 不导入 scripts；seed 与一次性 migration 是独立维护入口。

关键接线的实际范围：supervision tick 只暂停 stall 的 running 调用，不按 token 估算取消；一个项目组只有一个头部 Supervisor，同一组一次只跑一个调用；实例忙时 call 进入 FIFO 队列，`promote_queued_call` 会新建一个完整项目组并启动新 call（callId 改变，旧 queued call 取消）。组内并行 work assignment 目前不是运行时能力；子项目组之间可由直接上级 Supervisor 用 `call_children` 并行（受 `maxActiveChildCalls` 限制）。上下文增长以 `contextPressure` 报告并要求退役整个实例组重建，而不是原地改写签名账本的角色会话；Agent/Reviewer/报告阶段的 Supervisor 交接失败先做一次 submission-only 重投（宿主隐藏业务工具，只放行终态提交），第二次 Agent 把 work 标记 `superseded` 并以 `workFailed` 交回计划它的 Supervisor、Reviewer 只把被审子 call 标 `failed` 并以 `reviewFailed.failedChildCallId` 交回；Supervisor 在子 call 仍运行时结束回合是合法 yield（delivery 记 `acknowledged`）；只有无接手方、修订预算耗尽或没有在途子调用时才暂停该 call 并通知 Coordinator；root 故障暂停同样会主动通知 Coordinator；extends 只在编译期合并成普通 ModuleSpec；wiring 建议只读，采用必须走草稿 + 人工发布。没有 archetype 运行时路径。

## 角色和授权

六种角色仍独立：Coordinator、Supervisor、Reviewer、Provisioner、Agent、Clerk。

- Coordinator 面向用户选择定义、实例、调用和输出验收；可以使用临时 inline native ModuleSpec，不要求先发布资产。
- Supervisor 负责一次调用的规划与输出；业务工作仍经 Reviewer 独立审查，由程序记录精确版本签发并投递。
- Reviewer 只审目标、待执行定义与能力证据，不获得 Supervisor 任意上下文、执行工具或招聘权。默认形态是 **pre 阶段风险门禁 + post 阶段报告核验**：pre 只判一致性与安全（不得以“局部步骤未满足父级全部验收”为由拒绝），post 才判完整性与证据真实性；确定性 `hire`/`release`（`reviewPolicy: standard`）由独立 `policy-approval` 签名放行，绝不冒充 Reviewer。执行期发现现场与计划不符时，Agent 以 `status=blocked + divergence` 结束，Supervisor 用 `revise_work` 废弃旧计划并重新提交审阅。详见 [Reviewer 协议](<review-protocol.md>)。
- Reviewer 每次审阅后重置会话上下文；模块可在 Reviewer 岗位声明签名绑定的 `reviewCriteria` 与 `documents`，每次从定义重新注入，`context`/`skills`/peer 消息仍不注入。Reviewer 失败只记录并通知 Supervisor，不冻结 root。
- **Provisioner 保留**编制角色与独立接口，执行已批准的模块/岗位创建。候选比较和后续招聘扩展不应挪给 Reviewer 或默默删去。
- Agent 只执行当前已批准、实时、匹配签发的指派，正式提交结构化结果或请求。
- Clerk 查询资产并提交覆盖范围和已读来源，不执行、发布、派发或改变工具权限。

模型作者提供的 role 名称、tags、context 和包中代码声明均不能授予权限。真实权限由 Host 的精确 agent 身份、当前 assignment、任务修订/hash、角色工具集合及 allow/deny 决定。deny 优先。HostAdapter 禁止通用 delegation 工具穿透，并保留角色会话隔离和失败关闭。

## Typed data 与投影

端口支持 scalar、object/array、资产 reference、live handle 和 namespaced nominal type。raw scalar 可规范化为 inline；引用必须 exact `{id,revision,hash}`。未知输入拒绝，required 缺失拒绝，defaults 物化。

`binding: instance` 在实例创建时固定；call 不能替换。`binding: call` 是默认。端口匹配是保守的 compatible / incompatible / unknown，数据相容不等于执行授权。

`consumes` 明确岗位能接收什么，`produces` 对应输出声明。Reviewer 的独立投影优先于任意消费声明。共享 skill 同时携带上下文和可选实现，但工具策略和实现声明分离。上下文来自本岗位/本调用的投影，不向模型倾倒任意持久化 envelope。

Reviewer 的审阅投影不是把 Supervisor 输入原样转发：Runtime 注入 `original`、`definition`（脱敏 inputs/bindings，保留 artifacts/evidence 与 scope）、`inputsSummary`（端口类型与载体，不暴露 inline 值）、`progressLedger`（来自 ledger 的已完成/被拒/被废弃 work、子 call、planRevisions、adjustments）、`divergence` 与只读工具契约。post 阶段报告核验默认开启，`submit_report` 先进入 `verifying`，Reviewer 批准后才结算。

`uses` 引用精确子模块，wiring 连接父/子端口。组合计划可提示下一步，但不偷偷创建实例、调用、验收输出或并行化；仍经过角色和签发路径。

## 不可变资产包

[PackageStore](<../../../src/store/package-store.js>) 对 module/agent/skill/document 使用同一目录格式：

```text
<library>/<category>/<safe id>/<revision>/
  definition.json
  manifest.json
  additional/package/files
```

manifest 是 `slot-agents/package` v1。每个文件哈希原始字节；包 digest 是 canonical manifest payload（排除 digest）的 SHA-256，不包含递归 self-hash。精确引用的 hash 为包 digest。get 验证整个 inventory，拒绝缺失、多余、篡改、越界和符号链接。

发布先写非 revision 的 staged sibling，再在 id 写者锁下原子 rename，不覆盖已存在 revision。同内容定义与文件去重，不受 revision/createdAt 不同影响。list 显式返回 errors/coverage；latest 不静默回退损坏新版。旧单文件 revision 不作为 native 包解释。

## 操作边界

- 同一 root 串行执行不代表失败会自动回滚。Supervisor 的单次及批量子调用先校验，再暂存新调用、账本任务、队列索引、组合别名、席位投影和投递。所有条目及关联校验成功后同步发布，外层工具负责保存。准备期间失败不发布该批次；发布后遇到持久化故障或外部失败，不能假定已经撤销。不要在批次草稿中增加 Host 会话创建、工具授权修改或消息发送。
- 即时与排队启动共用父调用授权。默认进入 Reviewer；`off` / `verify-only` 的 pre 阶段由策略签名，返回真实启动状态。忙碌 Supervisor 释放前不取走队首。工具定义与角色可见性仍归角色契约；注册表只决定业务处理与生命周期，不能代替动态授权。
- 归档先预览，再由用户确认。指纹覆盖上下文计划和待接受的根调用 ID、结果哈希；变更后需重新预览。归档确认只保存输出接受、任务归档、结构化摘要和 `committed` 回执，不在 Coordinator 空闲时改写 session：`developer/message` 是 Host step event，空闲写入会在重载时被拒绝。被归档任务的上下文替换在 Coordinator 下一次真实模型请求已打开的 turn/step 内、请求组装前提交。仅完全匹配已提交回执的重复请求可直接成功。
- 完整快照仍包含历史。测量脚本见 `scripts/bench-history.mjs` 和 `scripts/bench-runtime.mjs`。

## 热状态与历史包

`module-state` 仍是唯一的热状态快照。归档确认完成且相关用户任务、调用树都终态、没有热点工作/未确认投递/开放请求时，服务端会在同一 SlotStore 事务中把完成的账本任务、投递正文和交互正文写入 `module-history` 对象，并在热状态中留下调用、任务身份、历史索引、接受状态和会话引用。历史包按最多 32 个调用或约 512 KiB 合批，每个包有 SlotStore 的哈希与 MAC；热状态只保存引用，不保存重复正文。资源引用不等于内容备份，仍按原引用处理。

读取时，工作台档案只按用户当前选中的调用 ID 读取相关历史包，绝不把历史重新灌回正在运行的 Runtime。历史包校验 root、引用 revision/hash、行归属及内容摘要；损坏或缺失会显式返回读取失败/覆盖不完整，而不是猜测旧版本。关闭重开和写回 `SlotStore` 时，热状态与历史引用处于同一个锚定提交；不会用无签名的 sidecar JSON 绕过完整性验证。

## 任务记录与中断

资产不是任务账本。保留的 SlotStore/AnchorStore 对任务、批准、派发和结果维护不可变版本、manifest 和工作区外的密钥/head。ModuleStore 对 native 热状态保存 MAC envelope；历史包由 `module-history` 保存并绑定到热状态的哈希引用；它不会把旧 live 根自动转换成新版。

Registry 重开验证 definitionHash、bindingsHash、contractHash、输入 phase、输出和归属关系；成功结果仍可等待 caller 验收。accept/reject 不改写已经完成调用。

delivery 在 Host followup **之前**保存 sent。恢复时 sent 成为 unconfirmed，表示外部执行可能发生，不能重放成 queued。`inspect_recovery` 读取事实；`recover_root` 只允许明确的 queued-only 恢复或放弃选定 root-owned call 及其 active descendants。无法核实的调用按不确定结果处置，保留审计；结构性损坏不通过“恢复”掩盖。

**没有 epoch、自动 reset、通用回滚或补偿引擎。** 取消/超时/退役均不声称撤销文件、网络或其他外部副作用。工作区数据删除也不自动修复。

## 包工具与界面

[tools.js](<../../../src/module/tools.js>) 只把受信任包内普通文件转换成 ToolDefinitions：固定命名空间、输入/输出 schema 验证、JSON stdin/stdout、Node 子进程、cwd=packageRoot、超时/取消和流量边界。它不是安全沙箱，也不授予运行权；每次调用必须取得 host authorize 的严格 true。

[原生 dashboard](<../../../src/dashboard/module-client.js>) 使用现有 DSH conversation.view 插槽与 Connection 认证，提供实例/调用/资产列表、分页详情和有限 Coordinator 管理动作。不提供 universal Reviewer approve 绕过。客户端经现有 build 脚本生成 classic factory，并共享 Host React；不另起 GUI 服务器。

自动化测试不能替代真实 DSH GUI 与真实模型验收。修改服务器插件后按实际 DSH 生命周期重载/重启；仅刷新浏览器不清除后端模块缓存。
