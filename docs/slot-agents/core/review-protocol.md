# Reviewer 协议（pre/post 双阶段）

本页描述 `slot-agents` 当前 Reviewer 的运行时契约：它不再是“每个动作都必须 LLM 审批”的统一网关，而是**按风险触发的 pre 阶段门禁 + 默认开启的 post 阶段交付核验**。实现入口是 [module-runtime.js](<../../../src/runtime/module-runtime.js>) 的 `reviewGate` / `requestReview` / `review` / `settleApproved` / `settleRejected`，词汇表与策略在 [review-policy.js](<../../../src/module/review-policy.js>)。

## 1. 两个阶段与两把尺子

| 阶段 | operation | 评判标准 | 不允许的拒绝理由 |
|---|---|---|---|
| `pre` | work / hire / release / instantiate / call | 一致性与安全性：是否服务父目标、是否违背硬约束、工具是否越权、目标能否满足、修订是否处理了已证实偏离 | 单个局部步骤无法独立满足父级全部 acceptance/outputContract |
| `post` | report | 完整性与真实性：验收项、输出契约、证据与 Host 事实是否矛盾、已接受的调整是否兑现 | 风格偏好、实现路径 |

`submit_plan` / `call_module` 可用 `scope: partial | final` 与 `subgoal` 声明步骤只推进一部分；`scope=partial` 的步骤只在 pre 阶段按“安全与一致”审，完整性留到 `final`/post。

## 2. 否决白名单（clause）

`submit_review.blockingIssues[]` 应带 `clause` 与 `detail`。阶段不匹配的 clause 会被拒绝。

- pre：`objective-drift`、`constraint-violation`、`tool-overreach`、`invalid-target`、`ignored-divergence`、`scope-drift`
- post：`missing-acceptance`、`contract-mismatch`、`evidence-contradiction`、`unverified-claim`、`unaddressed-adjustment`

`blockingIssues` 只允许指出“违背了哪条契约”；实现偏好、拆分方式、措辞只能进 `suggestions`，Supervisor 有权忽略。为兼容旧客户端，无 clause 的自由文本阻断仍然接受。

## 3. 确定性策略签名（policy-approval）

`limits.reviewPolicy`：

| 值 | 行为 |
|---|---|
| `strict` | 所有操作都交给模型 Reviewer |
| `standard`（默认） | `hire` 与 `release` 由确定性策略签名，其余走 Reviewer |
| `aggressive` | 额外允许“精确 uses/wiring 匹配的 instantiate”和“纯只读工具集的 work”走策略签名 |

`limits.reviewMode`：

| 值 | 行为 |
|---|---|
| `gated`（默认） | pre 阶段审阅 + post 阶段报告核验 |
| `verify-only` | 跳过 pre 模型审阅（策略签名），保留 post 报告核验 |
| `off` | 两阶段都不做（仅用于测试/历史导入） |

策略签名是独立审计记录，绝不冒充 Reviewer：

```json
{ "kind": "policy-approval", "signerId": "policy:declared-hire", "policyId": "declared-hire", "policyVersion": 1 }
```

Reviewer 的签名统一带 `"kind": "review"`；`task.reviews[]` 另外记录 clause、verificationFocus 与时间。

## 4. 事实投影：Reviewer 看到什么

`requestReview` 由 Runtime 组装，不采用 Supervisor 的自由文本：

- `original`：父 call 的 objective / constraints / acceptance / outputContract；
- `definition`：本次待审任务（脱敏 `inputs`/`bindings`，但保留 `artifacts`/`evidence`/`scope`/`subgoal`）；
- `inputsSummary`：端口名、声明类型、inline/reference/handle 载体；reference 显示精确 `{id,revision,hash}`，inline 不暴露值；
- `progressLedger`：本 call 已接受/被拒/被废弃的 work、子 call 状态与摘要、`planRevisions`、`reviewRejections`、`adjustments`、`verificationFocus`；
- `divergence`：当前未决或最近一次执行期偏离；
- `executionToolContracts`：Host 提供的只读工具契约元数据。

`inspect_artifact({path, maxBytes})` 仅允许 post 阶段报告核验读取**本次声明过**的 artifacts/evidence 路径，按字节上限返回并标记 `untrusted: true`；路径越界或未声明即拒绝。

## 5. 执行期偏离与计划修订

Agent 发现现场与计划不符时使用：

```
submit_result({ status: 'blocked', divergence: { observed, expected, impact, proposedAdjustment, evidenceRefs } })
```

- 结果写入 ledger（`status: 'blocked'`），assignment 进入 `awaiting-decision`，seat 释放，Supervisor 收到 `workBlocked`；
- Supervisor 必须 `revise_work({ taskId, reason, adjustment })`：旧 assignment 与 ledger task 置 `superseded`（不消耗 Reviewer 拒绝预算），`planRevisions + 1`，写入 `planHistory`，然后提交新的 review 计划；
- 新计划的 review 投影自动携带 `divergence` 与 `progressLedger`；Reviewer 用 `ignored-divergence` / `scope-drift` 检查“是否真的处理”和“是否借机扩权”；
- `maxPlanRevisions`（默认 3，0..10）耗尽后必须升级，不能继续修订；
- 若偏离会改变父级 acceptance/工具/目标，Supervisor 不得自行 re-scope，必须 `submit_request` 上抛。

## 6. 最终报告核验（默认开启）

`submit_report` 通过前置检查后不再直接结算：

1. 先按输出契约预校验 outputs；
2. 创建 `report` 审阅任务并写入 `call.pendingReport`；
3. 返回 `{ status: 'verifying' }`，Reviewer 收到 post 阶段审阅；
4. 批准 → `finalizeReport` 结算 call；拒绝 → 清空 `pendingReport`，Supervisor 收到可执行的反馈并需重新提交。

`report.deviations[]` 会随最终结果保存，用于核对“调整—兑现”链。

对于 `readOnly: true` 的 call，运行时已经把每份 Agent work order 的 `executionTools` 收窄为注册中心允许的只读宿主工具（内置 `read`/`glob`/`grep`/`read_image`），排除所有包脚本，并写入 reviewed plan；Reviewer 不应再以“模块定义里的 worker 仍声明 write/edit/bash”为由拒绝，模块定义的宽工具集不是本次调用的实际授权。反过来，如果 reviewed plan 的 `executionTools` 仍含写工具，Reviewer 仍应按 constraint-violation 阻断。

post 阶段的有效交付来源包括 `outputs`、`evidence`、`artifacts`、`definition.context.childCallResults`、`definition.context.workResults` 和 `reportPath` 指向的 artifact。`workTaskIds` 引用的已 accepted work 结果就是完整正文的一部分；报告用摘要 + 引用交付时，Reviewer 不得要求把同一正文重复内联。只有声明/索引在任何来源都找不到，或已结算结果未以任何形式交付，才按 `missing-acceptance` / `contract-mismatch` 拒绝。

## 7. 预算、升级与故障隔离

- `reviewRejections` 达到 `maxReviewRounds` → 写入 `call.reviewDeadlock`，Supervisor 再 `submit_plan` 会被拒绝并提示升级；
- `submit_request({ type: 'review-deadlock' })` 逐级转发给 owner：任一 Supervisor 可 `grant-revision`（消耗父 call 一轮拒绝预算）或 `escalate`；到达 Coordinator 后必须由用户决定（`ask_user_question`），再以 `grant-revision` / `abandon` 解决；
- Reviewer 是被证明无外部副作用的只读角色：连续失败的审阅只记录 `reviewFailures` 并通过 `reviewFailed` 通知 Supervisor，**不会暂停整个 root**；
- 每次成功审阅后调用 Host `resetRoleContext`，但重置**延后到下一次 Reviewer 回合的 pre-step**：`submit_review` 的 tool/result 由 Host 在处理函数返回后才追加，若在提交时就替换可见历史，会留下“有结果、无对应调用”的孤儿 tool_result，provider 之后每一次请求都会以 `tool result has no matching call` 拒绝该会话。Reviewer 历史因此不累积；模块可在 Reviewer 岗位声明签名绑定的 `reviewCriteria`（≤8KB）和 `documents`，每次审阅重新注入。`context`、`skills`、peer 消息仍不注入。
- Reviewer 被拒的 `instantiate` 会把仍处于 `creating` 的实例标记为 retired，避免僵尸实例。

## 8. 状态与投影

work assignment 状态：`planned → working → awaiting-work → accepted/rejected`，偏离分支 `working → awaiting-decision → superseded`。`superseded` 不阻塞 report，但会要求先提交新的 work。`callView`/`inspect_call` 暴露 `planRevisions`、`reviewRejections`、`reviewGrants`、`pendingReport`、`divergences`、`planHistory`。
