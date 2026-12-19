# Slot Agents 0.6 使用指南

## 1. 从新会话开始

在现有 DSH 中新建**尚未开始聊天**的会话，选 Slot Agents 预设和明确的权限预设。Custom/Auto 等不能安全继承的权限组合可能被 HostAdapter 拒绝；不要靠更换角色名扩大权限。

插件直接装配 native root ModuleSpec，entry 为 Coordinator，并保留 Clerk 岗位及根 Provisioner。初始化不需要资料库中有模块，也不调用模型。首个实际模型请求有初始化闸门，避免 preset 选择与工具 schema 收集竞态。

旧 live workflow 根不会就地迁移或改写。若遇到 legacy runtime 提示，保留原记录，创建新会话。不要删除 task-record 或写者锁来强行初始化。

## 2. 定义、实例、调用分别操作

1. 使用 `list_modules` 或通过 `query_clerk` 查候选；用精确 `{id,revision,hash}` 读取/检查模块。
2. `instantiate_module({module: exactRef, alias, bindings})` **只创建实例**，返回 instanceId。也允许传入临时 inline native ModuleSpec，不强迫临时任务先发布资料库。
3. 等 Provisioner 完成编组、实例为 idle 后，再 `call_module({instanceId, objective, inputs, constraints, acceptance})`。一个项目组始终只有一个头部 Supervisor，因此实例忙时新 call 默认**排队**（`status: "queued"` 和队列位置），当前调用结束后按 FIFO 启动。用户嫌等待太久时，可对 queued call 调 `promote_queued_call({callId, reason, alias?})` 提前并行：系统新建一个完整项目组（新的 Supervisor/Reviewer/Provisioner/Agent），取消旧 queued call，并在新组启动同 objective/inputs 的新 call；callId 会变，但关联同一个用户任务。受所在模块的 `maxAgents` / `maxSubordinates` / `maxAgentDepth` 约束；`maxAgents` 只统计当前 module 层级的 Agent，不递归累计下级组。未启动的 queued call 可 `cancel_call`，实例必须清空队列后才能退役。
4. Supervisor 规划，Reviewer 独立审核，Provisioner 创建获批岗位，Agent 执行并正式提交，Supervisor 核对后 `submit_report`。只读调用在 `call_module`/`call_children` 上传 `readOnly: true`；运行时会把该 call 的每份 Agent 工单收窄为 `read`/`glob`/`grep`，而不是只靠 objective 里的措辞。
5. 调用产生独立 callId 和 typed outputs；用 `inspect_call` 查看 evidence/artifacts。caller 通过 `accept_output` 接受或拒绝输出，不修改已完成调用历史。
6. 后续相关任务可复用同一 idle 实例发起**新调用**；同一实例不并发调用。需要隔离上下文则创建同一定义的另一实例。
7. 无 active call 的所属实例可 `dispose_instance` 退役。退役不是回滚，不删除历史，也不把其他实例的上下文复制过来。

成员显示名：ModuleSpec 的 position 可声明可选 `displayName` 作为该岗位成员的默认显示名；Supervisor 的 `hire` 可在 `input.displayName` 为单个新成员覆盖。Dashboard 成员卡的“改名”可设置或清除当前显示名。显示名仅用于区分，不参与身份、授权或派发，运行时仍以 `agentId` 和 position 为准。

普通聊天回复不等于 Agent 提交成功。Agent 要调用 `submit_result` 或 `submit_request`；Supervisor 用 `submit_report` 完成调用。遇到阻断应上报真实原因，不用空成功占位。

## 3. 输入绑定

端口用 `type / required / default / enum / schema / binding` 等描述。未知输入拒绝；缺 required 拒绝；default 会物化。`binding: instance` 在创建时固定，调用不能换掉；缺省 `binding: call`。

值有三类：inline、精确 reference、live handle。普通 scalar 可简写成 inline；资产引用不能只写“最新”或文件路径。引用的 hash 是**整个 package digest**。

随附 `validate-with-loaded-skill` 模块的例子：

```js
// SKILL_REF / MODULE_REF 必须用实际查询返回的 exact ref，不手写占位 hash。
instantiate_module({
  module: MODULE_REF,
  alias: 'file_validation',
  bindings: { validationSkill: SKILL_REF }
})

// 等上一步实例为 idle 后：
call_module({
  instanceId: INSTANCE_ID,
  objective: '使用所选 skill 校验目标目录下的每个文件并报告真实结果',
  inputs: { target: 'path/to/dir-or-glob' }
})
```

`sum-check` 的该样例要求每个被校验文件恰好五行、每行八个十六进制字符；`sum-inverse-check` 的第五行是前四行按位取反。二者是普通 package 工具，不是运行时专用校验分支。`verdict: fail/error` 是真实业务输出，不应冒充 subprocess 执行异常或成功验收。

模块 worker 只消费声明的 skill/target，Reviewer 不继承 skill 指令。skill context 与工具实现一起传入，但实现本身不允许使用未获批工具；Host 当前 assignment 和批准执行列表仍是上界。

## 4. Clerk 检索与覆盖

`query_clerk({scope:'modules'|'skills'|'documents'|'tasks',query,ids?})` 创建独立只读查询。Clerk 使用 `clerk_search`、`clerk_read`、`clerk_task_search`、`clerk_task_read` 和 `submit_clerk_report`；不能执行包工具、发布资产或替 Reviewer 批准任务。

- 明确 id 独立召回，不依赖关键词恰好命中。
- 读取 exact ref 不替换为最新版；新版本损坏不能退回旧版后声称找到了最新。
- 正文可分页，完整读取由程序记录字符区间，不能只看 card 就声称已读全文。
- `found` 必须引用完整读过的来源；`not_found` 需要真实完整覆盖；损坏、未读完或查询异常为 `incomplete`。

关键词召回不是全库语义证明。coverage/errors 必须随结论保留，程序不保证模型每一句相关性判断正确。

### 4.1 session 历史（`history` / `witness`）的可见范围

- `scope:'history'` 只扫描**当前 root 自己的会话**：Coordinator 会话 + 该 root 创建的角色会话（含已退役、仍被 delivery/witness/request 引用的会话）。工作区里同 cwd 的**其它 root/任务会话一律不可见**，`read` 也会再次校验归属。
- 默认时间窗从 **root 记录创建时间** 开始，而不是固定最近 24 小时；仍受 200 sessions / 500 matches 上限约束，超出时 coverage 标 `truncated`。
- `scope:'witness'` 读取指定 call 的**执行 worker** 会话（`witnessSessionId`），不返回 Supervisor 的编排会话；要追溯 Supervisor 的 `call_children` / `accept_work` 时间线，用 `scope:'history'` 在 root 范围内按关键词查。
- `history` 是 legacy 召回路径：任务已归档时优先 `clerk_task_search` / `clerk_task_read`；历史命中后用 `clerk_history_read` 精确读。

### 4.1 归档任务与项目组追回

归档任务时写入结构化摘要：`title / objective / tags / outputs / instanceAliases / moduleRefs / callIds / instanceIds / archivedAt / provenance`。Coordinator 上下文在下一次 Coordinator 模型请求打开的 step 内、请求组装前移除；归档本身不改写空闲会话日志。

- `clerk_task_search({query,since?})` 只扫本 root 的归档摘要，**不扫 session 内容**；无 `summary` 的旧归档任务保留，不再自动删除；旧 root 如无法加载，建议新建 Slot Agents 根会话。
- `clerk_task_read({taskId})` 返回任务、调用、实例、内部轮次（含 `boundAgentId`）和 `transcriptRefs`。它只读，不激活、不执行。
- 原始证据按精确 id/seq 读取：root 侧用 `taskContext.turns[].seqs`，成员侧用 `boundAgentId`/`retiredSessions` 的 session id；不再使用 200 会话历史扫描。
- 归档任务不会因为业务完成或输出验收自动移出；仍由人在面板确认归档。

### 4.2 Secretary（只读微任务）

`ask_secretary({objective,inputs?,constraints?,acceptance?,hints?})` 把只读微任务交给一个短生命周期的 Agent 服务；它不复用模块团队，也不写文件。

- 工具只有 `read/glob/grep/now`；`now` 返回当前时间、IANA 时区、ISO 日期和星期，用于“今天周几”这类确定性时间问题。结束必须调用 `submit_secretary_report`（`status / reason / summary / evidence / partial / suggestedNext`，报告 ≤4096 字节）。
- 预算只有两条：累计 prompt **500k tokens**（input + cache，不含 output）和当前上下文 **0.5 × contextWindow**。命中后禁用读取工具、注入“提交简短报告”的提示、允许最后一步；最后一步仍未提交则 `insufficient/budget`，不暂停 root、不重试。
- 可用 `SLOT_AGENTS_SECRETARY_TOTAL_LINE` / `SLOT_AGENTS_SECRETARY_CONTEXT_RATIO` 覆盖预算，便于验证。
- 报告回到 Coordinator 后，Coordinator 自行决定继续、建 module 或换问题。

### 4.3 项目组复原

`reactivate_group({instanceId,reason?})` 只恢复 **retired** 实例组：

- 按 `retiredSessions` 逐个 `resumeRole`，恢复整棵子树；不 reset、不追加边界提示、不改 prompt，恢复后的角色与未退役时看到的上下文完全一致。
- 缺少任何 session 时**原子失败**，返回 `{status:'resume_failed',missingSessions:[...]}`，不恢复任何实例；Coordinator/用户决定新建项目组或放弃。
- 旧任务保持 archived，新任务是新 task；旧 approvals/outputs 不复用，新调用仍走 plan/review/provision。
- 复原在同一 serial 内把当前活跃任务链接到实例，避免被自动退役逻辑立刻再次退役。

## 5. 暂停、取消与显式恢复

`pause_call` 停止后续调度，不保证已在途角色立即停止；`resume_call` 恢复该 owned call 的排队工作。`cancel_call` 请求取消并撤销后续可执行授权，已产生的外部效果不会回滚。

### 5.1 任务级暂停、恢复与中止

任务详情对**单个用户任务**提供暂停/恢复和中止，不影响其他任务：

- **暂停任务**：阻止 Coordinator 为该任务发起新的调用、查询、实例、重激活或新建项目组并行；在途 call 及其内部 handoff 继续；尚未启动的排队 call 挂起（不占 active 容量），恢复后按原队列继续。与其他活动任务共享的 call 仍会继续推进。
- **恢复任务**：清除暂停并让挂起的排队 call 重新可启动；已经结束或已发送的工作不会重放。
- **中止任务**：停止新派发；取消未启动且不与其他活动任务共享的排队 call；在途 call 不自动取消，由用户在调用明细中显式处理；不承诺回滚外部副作用。任务进入“已中止 · 待归档”，收敛后可显式归档。
- 中止不可恢复；要继续请在主会话新建任务。暂停可随时恢复，但不会自动恢复。
- 这些动作是人工生命周期操作，记录在任务 `control` / `lifecycle` 与原始档案中；Coordinator 的 `list_active_tasks` 会显示 `paused` / `cancelled` / `dispatchAllowed`，运行时仍会强制拦截新派发。

### 5.2 用户软暂停

工作台 Hero 的「暂停/恢复团队」是用户对整只 slot-agent 的软刹车，和故障暂停分开：

- 暂停只阻止 Coordinator 为**新用户任务派发工作**（新调用、新查询、新实例、重激活、新建项目组并行）；已经接受的 call 及其内部 handoff 继续跑完。
- 它不要求填写恢复原因，也不是故障恢复；点「恢复团队」直接清除用户暂停，不会重放已发送工作。
- 故障暂停（例如遗漏 typed handoff）没有一键恢复按钮：「查看恢复依据」只读展示事实；「仅恢复从未发送的工作」或放弃结果不确定的调用/投递都需要用户显式决定。
- 在途模型回合仍可能继续消耗 token；它是软刹车，不是硬停。需要立刻停止某个 call 时使用取消/放弃。
- root 因 Supervisor/Reviewer 等角色的遗漏 typed handoff、Host 异常等进入故障暂停时，仍按下面的显式恢复流程处理；两种暂停可以同时存在，先处理故障，再继续用户暂停。Agent 自己的交接失败先按 5.3 在 call 级处理，不再直接冻结 root。

root 因遗漏 typed handoff、Host 异常或恢复时发现 sent 工作而暂停时：

1. Coordinator 调 `inspect_recovery`，核对 unconfirmed deliveries、active calls、owner 和暂停原因。
2. 如果只剩可证明 never-sent 的安全 queued 工作，明确调用 `recover_root({decision:'resume-queued',reason:'...'})`。
3. 如果一个 root-owned call 的执行效果无法确认，只能在用户明确决策后 `recover_root({decision:'abandon-call',callId,reason:'...',confirmUserDecision:true})`，连同 active descendants 终结/取消后续工作；保留不确定结果和审计。缺少 `confirmUserDecision:true` 时运行时直接拒绝；Coordinator 不得自行决定放弃。
4. 与选定 call 无关的不确定工作、未落定编组和结构性损坏仍阻止恢复。不得把 sent/unconfirmed 改成 queued 或默认重试。

### 5.3 执行/审阅交接失败与等待子调用的分级处理

- **第一次遗漏 typed handoff**（回合没有终态提交，或模型给出的 tool JSON 非法）：同一份已完成的结论只再投递一次，并进入 `submission-only` 模式——宿主隐藏全部业务/原生工具，运行时只放行 `submit_result` / `submit_review`、`submit_request` 和 `inspect_assignment`。重试因此不可能重跑工作，只能重新提交或上报。Reviewer 同样适用，避免一次序列化失误把整条 pre-review 打掉。
- **Agent 第二次仍失败**：不再暂停整只 root。该 work assignment 在 ledger 中记为 `superseded`，`call.planRevisions` 加一，并以 `workFailed` 交回计划它的 Supervisor，由它提交新的 reviewed plan；没有 Supervisor 可接手（叶子 call）或修订预算耗尽时，只暂停**该 call**，并通知 Coordinator 走 `inspect_recovery` → `recover_root`。
- **Reviewer 第二次仍失败**：只终结这次 review 对应的子 call（它本来就没启动，标记为 `failed` 并释放席位），以 `reviewFailed`（含 `failedChildCallId`）交回 Supervisor 重新下发，不暂停 root。
- **迟到的 review**：目标 call 已被取消/失败时，`submit_review` 返回 `status=late` 且不记录 verdict，不再抛出 `Task is not dispatchable` 这类账本错误；排队中的 review 投递在目标终结后直接取消。
- **Supervisor 等待子调用**：子 call 仍在运行、Supervisor 本轮没有可提交的终态时，结束回合并把该 delivery 记为 `acknowledged`（`supervisorYields`），不按遗漏 handoff 暂停 root；下一份子结果会重新投递。
- **blocked 叶子子 call**：叶子 entry Agent 报 `status=blocked` 时，子 call 立即变为 `failed`，父 Supervisor 收到 `childBlocked`（含 `status: failed` 与 divergence）。父级不再等一个非终态子 call：把 divergence 写进 `deviations`，或替换该分支后 `submit_report`。
- **stall 与 resume**：有 live 子 call 的父 call 不按“无宿主活动”暂停；子 call 被 stall 暂停时，父 Supervisor 收到 `childCallStalled`，应检查后 cancel/resume 或替换分支。`resume_call` 会清除 stall 标记并刷新监控时间，恢复后不会下一次 tick 立刻再暂停。
- **Provisioner 授权**：`inspect_assignment` 对 `purpose=provision` 暴露只读 `taskId`，Provisioner 可区分两个合法 instantiate 轮次与同一授权的重放。Provisioner/Reviewer 的 `submit_request` 路由到本组 Supervisor，而不是 root Coordinator；Supervisor 批准后会重新投递原 provision task，`fulfill_provision` 可继续。
- **Supervisor 报告交接**：所有 work 都已接受、没有在途子 call（report-ready）时，若 `submit_report` 的 tool JSON 非法或回合无终态结束，同样只重投一次 submission-only（只放行 `submit_report`/`submit_request`/`inspect_assignment`）。第二次仍失败只暂停该 call 并通知 Coordinator（`reportFailures`），root 保持运行。重投提醒会带上精简的 parser 诊断、失败工具名、未闭合结构数量和末尾片段；不会回放整段失败参数。
- **子级 request 与响应**：直接子 call 的 request 发给父 Supervisor，父级必须用 `resolve_request` 回答；错误地使用 `bind_peer`/`peer_message` 不会送达。open request 超过 stall 窗口会被重新投递一次（最多两次）并附带 `requestReminder`。新的 response 会作废旧 `queued`/`sent` response，避免 `Cannot report with unsettled call deliveries` 死锁。
- **大报告引用**：`submit_report` 的 `outputs` 只放短摘要；已 accepted 的 work 结果用 `workTaskIds` 引用，直接子 call 用 `childCallIds` 引用；完整报告可由执行者写成 workspace 相对路径的 JSON 文件，用 `reportPath` 提交。`reportPath` 会自动加入 `artifacts` 供 post 阶段 `inspect_artifact` 抽检，单文件上限 512 KB。不要把阶段全文塞进 `outputs`。
- **8 KB 预警**：`submit_plan`/`submit_report`/`call_children` 的完整参数超过 8 KB 时，工具结果会附带 `handoffWarning.bytes`；16 KB 是硬上限，超限在同回合以 `HANDOFF_TOO_LARGE` 退回，并按工具给出引用建议。
- **小信封硬限**：`submit_report` 的 `outputs` 超过 4 KB 直接拒绝；必须改用 `workTaskIds` / `reportPath` / `childCallIds`，或改用 `report` 紧凑结构。`submit_result` 的 `outputs` 超过 8 KB 直接拒绝；单个 object 输出端口优先用 `result` 紧凑结构（`outputs:{}` + `result:{summary, findings<=8, sections, sources, limits, artifacts}`），`result` 与 `outputs` 互斥。紧凑结构也各自有 8 KB 上限，长正文仍应留在 work 结果或 artifact。
- **其他 Agent/Reviewer Host 异常**（例如 provider/model 不可用）不自动重试，仍按故障暂停处理，避免基础设施故障被反复重放。
- root 一旦故障暂停，运行时会主动把暂停原因通知 Coordinator 一次（`root-paused` 系统通知）；tick 也会为尚未通知的暂停原因补发，不再静默等待用户先开口。

恢复不是重新启用已 `module-off` 的根，也不是自动修复任意记录。无 epoch、无补偿、无通用外部 rollback。

## 6. 当前界面与 headless 命令

工作台页签只出现在原生根会话。实例分组会显示每个实例所属的项目组、关联的用户任务、活动/排队调用数；排队中的实例提供“新建项目组并行”按钮（新组、新 call、旧 queued call 取消；仍关联同一个用户任务）。Slot Agents conversation 页签采用任务优先结构：顶部 Hero 给出等待确认/请求/异常/暂停/禁用，以及活动任务、待你确认、团队实例（不含已退役）、待处理请求、任务异常五项指标；主列首屏是任务看板（进行中 / 已暂停 / 等待你确认 / 已中止待归档），下面是实例分组（双击成员卡打开角色会话）、默认折叠的“内部执行明细”；右列是请求待办。点击任务卡进入任务详情：默认是只读回合对话（一页一个回合，默认最新，可更早/更新），只显示精确归入该任务的单任务回合；下方原始档案默认折叠。人类只接受/确认任务，call 是 slot-agents 的内部拆解。“确认完成”会先接受该任务中仍在等待验收的内部输出，再一键归档；服务端仍会校验任务状态，输出接受失败或内容变化时停止并报错，不再要求用户浏览归档预览。call 级接受/拒绝不再出现在界面，任务确认统一接受该任务的待验收输出；任务详情提供暂停/恢复、中止和归档，call 级的暂停/恢复/取消、检查并继续等仍在“内部执行明细 → 高级操作”里，仅用于故障处置。任务确认后，只服务于已归档任务且没有任何进行中/待确认任务的实例组会自动退役；仍被活动任务、busy 调用或未落定投递/请求占用的组保持不变。**Accept output 不等于替 Reviewer approve 工作计划。** 原始详情默认折叠；可手动刷新或开启 5 秒自动刷新。

- **Paused · explicit recovery required**：根暂停时页面显示暂停原因，并提供“Inspect recovery facts”“Resume never-sent work only”，以及针对具体非终结调用的“Abandon as uncertain”。两者都会要求填写原因并二次确认；已发送/未确认工作永不重放，外部副作用声明为不回滚。若暂停来自一条**不属于活动 call** 的 pending delivery（例如失败的 Clerk 查询），面板会在 Pending deliveries 下列出它，并提供同样的显式 **Abandon delivery** 操作。
- **Asset drafts · human approval**：草稿只由 Coordinator/Supervisor 或程序产生；人类在资产工作区查看 exact hash、diff、provenance、文件字节/SHA-256 与检查结果，然后批准发布或拒绝/丢弃。模型侧没有发布工具；人类没有新建/编辑草稿入口。
- **任务看板 / 任务详情 / Instance groups / Internal call detail**：任务卡显示内部调用计数、成功/进行中/异常、参与团队和“确认完成”，点击卡片进入只读任务详情；任务详情按回合分页，原始档案折叠且不提供追问发送；实例按 owner-group 缩进展示，已退役组默认折叠且不计入“团队实例”数量；超过 `maxContextEvents` 的实例显示上下文压力并建议“退役后重建”；内部调用明细默认折叠，给出 succeeded/accepted 计数、四泳道阶段和嵌套标记，call 级操作仅在高级故障处置中出现。
- **Cancel during review**：审核阶段卡住时，可在内部调用明细的“高级操作”中填原因取消该 call（`cancel_call`）；这是故障处置 override，正常流程由 Coordinator 处理。不存在绕过 Reviewer 的 approve 按钮。
- **根角色工具边界**：Coordinator 没有直接文件工具；只读微任务交 Secretary（受限 `read/glob/grep/now` 服务），文件或状态变更必须走经过审阅的 module call。bash/write/edit 等会改变状态的宿主工具不由 Coordinator 直接执行。

路由沿用现有 Host Connection 认证：`/plugins/slot-agents/{roots,state,assets,asset,instance,call,action,setup,load,drafts,draft,publish,discard}`。写操作只复用 exact live root Coordinator 的授权、schema、serial 和持久化路径，不提供浏览器权限绕过。

无 Web server 的 headless 环境只注册：

```text
/module-load [native ModuleSpec JSON file]
/module-status
/module-off
```

默认 load 使用内置 root 定义；不是加载旧 flow。off 禁用并暂停根、保留任务记录和拒绝执行的工具边界。旧 `/flow-*`、`/super-agent`、一次性 bound-validation 命令不再是当前入口。

## 7. 更新与验证边界

```sh
npm run build
npm run verify
```

构建产物供现有 DSH Web 加载，不能用另起 Vite/替代服务器“更新当前页面”。服务器插件按实际 Host 生命周期重载或重启后，再刷新原 GUI；没有实际 watcher 验证不承诺自动热更新。

自动化测试通过不代表所有真实 GUI 和模型环境都已验证。升级 DSH 或更换模型后，建议在独立会话中重新走一遍关键流程。
