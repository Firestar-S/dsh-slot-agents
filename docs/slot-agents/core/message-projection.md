# Native 角色消息与输入投影

本页取代旧 `{slot,context}` workflow 消息说明。当前格式与校验由 [interaction](<../../../src/module/interaction.js>)、[角色工具契约](<../../../src/module/role-contracts.js>) 和 [ModuleRuntime](<../../../src/runtime/module-runtime.js>) 定义。

## 模型看到什么

Host 内部保留独立消息身份、sender/receiver、root/instance/call 关联与因果信息。模型收到的是业务 payload 的角色投影、当前 assignment 及必要的岗位 context；不是任意完整 root record。JSON 文本是模型输入，不是解释执行的 DSL；权限仍由 exact live agent、实时指派、任务 revision/hash、call 状态及工具 guard 校验。

- Supervisor 收到原始目标、约束、验收、输出契约，以及明确 consumes 的输入。结果续接也不重新注入所有原始输入。
- Reviewer 只收到原始目标、待审精确任务/方案、执行能力和审签 subject；不继承 Supervisor/Agent 聊天，不注入任意 skill instructions、模块 `context` 或不相关 secrets。审阅投影包含 `stage`、`inputsSummary`、来自 ledger 的 `progressLedger`、以及（修订计划时的）`divergence`；模块可声明签名绑定的 `reviewCriteria`/`documents`，每次审阅重新注入。每次审阅结束后 Host 重置 Reviewer 可见历史，评审标准不来自历史。详见 [Reviewer 协议](<review-protocol.md>)。
- Provisioner 只完成已批准的创建操作；建议、候选文本不能成为创建授权。
- Agent 只拿 consumed inputs、已核验的 skill instructions/工具和当前审签后的执行任务。派工单本身（审签过的 `steps` 与 plan 附加的 `data`）随任务一起投递；执行者收到的就是审阅过的工单，不是只剩一句 objective。`submission` 字段写明允许的输出端口和示例，单端口岗位的平铺提交会被自动包进该端口。
- Clerk 的 found 必须有 exact source 完整读取证据；损坏、截断或覆盖不全报告 incomplete。

普通文字不是 typed handoff。submit_plan/review/result/report 等程序提交与 afterTurn 的真实结束事件共同推进队列；陈旧或提交后的工具调用拒绝。

Agent、Reviewer 或 report-ready 的 Supervisor 回合没有 typed handoff（或 tool JSON 非法）时，运行时只做一次 **submission-only** 重投：Host 隐藏业务/原生工具，只放行 `submit_result`/`submit_review`/`submit_report`、`submit_request` 和 `inspect_assignment`，因此不会重跑已完成的工作。第二次仍失败时：Agent 的 work assignment 记为 `superseded`，以 `workFailed` 交回计划它的 Supervisor；Reviewer 的子 call 直接标记 `failed` 并以 `reviewFailed`（含 `failedChildCallId`）交回 Supervisor 重新下发。没有可接手的 Supervisor 或修订预算耗尽时才暂停该 call 并通知 Coordinator，root 不再因此冻结。Supervisor 在任何异步续接未结时结束回合都属于合法等待：子 call 未终态、已派 work 未结、Clerk 查询在跑、request 待答、实例在创建，或本轮只留下待审/待创建的实例。此时 delivery 记为 `acknowledged` 并记录 `waitingFor`，下一份结果会重新投递；只有"没有任何待续接、也没有提交报告"才算漏交。Supervisor 的补交重投只带提醒和当前 call 关联，不再重放原始整份目标。若失败回合的 `assistant/attempt` 仍保留原始 tool-call 参数，运行时会做保守诊断：只跟踪字符串外的 `{}`/`[]` 嵌套，若仅缺收尾括号则说明“追加哪个字符即可解析”，并附 parser 错误首行和末尾片段；未终止字符串、尾逗号、额外根内容不会被猜测修复。root 故障暂停会以 `root-paused` 系统通知主动告知 Coordinator 一次，tick 不会静默跳过。

`readOnly: true` 的 call 会在每份 Agent work order 中把 `executionTools` 收窄为 `read`/`glob`/`grep`。直接子 call 的 request 投递会带 `requestReminder`，提醒父 Supervisor 用 `resolve_request` 回答；新的 response 会作废旧 response delivery，避免报告侧被历史 retry 卡住。

`submit_report` 的 `outputs` 超过 4 KB 会被运行时直接拒绝；`submit_result` 的 `outputs` 超过 8 KB 也会被拒绝。单 object 输出端口可用 compact `report` / `result`（`summary`、`findings<=8`、`sections`、`sources`、`limits`、`artifacts`），它们与 `outputs` 互斥，且各自有 8 KB 上限；长正文仍走 work 结果、artifact 或证据引用。

`submit_report` 的大报告有两层引用：`workTaskIds` 附上本 call 中已 accepted 的 work 结果（在 Reviewer 投影中为 `definition.context.workResults`），`childCallIds` 附上已结算直接子 call（`childCallResults`）；`reportPath` 读取 workspace 相对路径的 JSON 文件作为 outputs，并把路径加入 artifacts。摘要留 `outputs`，全文留 work 结果或 artifact，避免再次生成超大 tool JSON；post Reviewer 必须把这些引用视为有效交付来源。

## Peer 不是任务或共享上下文

Host 可为确切 owner instance 注册 observe 或 message handle；两种模式不互相隐含。使用时还要求 handle 绑定到该岗位 consumes 的 typed input，且 target row 真实存活。

observe 只返回受限 Host 状态，不返回 transcripts、任意 assignments 或上下文。peer_message 只排队数据，在目标下一次已授权 assignment 时附带；不会启动新回合、创建任务、替代审签或给对方指令权限。消息内容属于不可信资料。

## 中断与真实完成

sent 在重开时转 unconfirmed，绝不自动退回 queued。恢复只能显式放弃不确定调用，或在 Host facts 清楚时继续 never-sent queued。放弃会保留 indeterminate 等真实终态，不声称外部操作未执行。

旧 context retirement/TTL、历史 task dossier 和旧工作台报告机制不属于当前 native 运行时的保证；真实模型和 GUI 验收需按实际环境另行确认。
