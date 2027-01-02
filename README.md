# Slot Agents

[![npm](https://img.shields.io/npm/v/dsh-slot-agents)](https://www.npmjs.com/package/dsh-slot-agents) [![DSH](https://img.shields.io/badge/DSH-0.4.0--rc.2-3157CB)](#兼容性与已知边界) [![License: MIT](https://img.shields.io/badge/license-MIT-287856)](LICENSE)

中文 · [English](README.en.md) · [Firestar-S](https://github.com/Firestar-S) · [问题反馈](https://github.com/Firestar-S/dsh-slot-agents/issues)

**把反复使用的分工保存成团队，下次换个任务就能复用。** Slot Agents 是 DeepSeek Harness（DSH）的第三方开源插件，独立开发，未经 DeepSeek 官方认证或背书。

例如，每次发版都需要有人核对安装步骤、有人检查版本号、有人复核证据。你只需向 Coordinator 描述目标，就能在工作台跟踪各个角色的独立会话、审阅意见和待确认事项。简单的一次性问题通常不需要组建团队。

[快速安装](#快速安装) · [第一次协作](#第一次协作) · [数据与权限](#数据与权限) · [作者前言](#写在前面) · [更新日志](CHANGELOG.md) · [MIT](LICENSE)

## 快速安装

目标环境为 **DSH `0.4.0-rc.2` Web**，Node.js 至少 `24.22.3`，同时须满足 DSH 自身要求。以下命令以 `demo` 为例，请换成你实际使用的 profile，任选一种安装方式。

```sh
# 从 GitHub Releases 下载本版安装包后，在下载目录执行
dsh plugin --profile demo add ./dsh-slot-agents-0.12.0.tgz

# 开发试用：替换为本机源码目录的绝对路径
dsh plugin --profile demo add /absolute/path/to/dsh-slot-agents
```

启动或重启同一 profile 的 DSH，在 **Plugins** 页面确认插件已启用。安装本地压缩包时仍可能需要联网下载依赖。

## 第一次协作

1. 选择一个有 README 和 `package.json`、不含敏感信息的测试项目。新建**尚未开始聊天**的会话，选择 **Slot Agents** 预设。
2. 为这次检查选择明确的 **read-only** 权限预设。不要用 custom/auto 初始化需要复制权限的角色会话。无需先导入示例模块。
3. 把下面的示例发给 Coordinator。它可以检索已发布模块，也可以按当前可用能力创建临时团队。

> 请组织一次只读的发版检查。一位成员核对 README 中的安装命令与 package.json 中的包名、版本，另一位成员核对文档里的 Node.js 要求与 engines。请独立复核发现，按“结论、文件位置、证据、待确认项”汇总。不要联网、安装依赖或修改项目文件。

4. 打开会话的 **Slot Agents** 页签，查看任务看板、实例组、内部调用和请求待办。对照原文复核结果，再决定是否接受并归档。即使调用成功，也不代表结论正确。

**日常不用逐条确认。** 看板把相关工作按话题折叠，优先显示异常、待处理请求和进行中的工作。普通工作收尾后进入最近记录，之后自动休眠；没有其他依赖的空闲项目组可自动退役。休眠不表示验收，也不会删除证据。需要保留在看板上的工作可以固定，分错话题可在详情中拆出或并入。

继续在原会话提问即可。系统用本会话的任务摘要、产物路径等自动找回相关背景，不自动恢复团队、重跑任务或沿用授权。也可点「搜索所有工作」直接查找。详见[工作集和召回规则](docs/slot-agents/workbench.md)。

**费用提示：** 协调、执行、审阅和重试都可能产生模型调用。总费用取决于模型、上下文和调用次数，可能高于单 Agent。建议从小任务开始，先观察用量再扩大团队。

## 写在前面

首先需要说明的是，本插件基本完全由Vibe Coding制作完成，因此，对于其中的许多实现细节，我是完全不了解的，所以需要提前在这里开辟一段，来叙述一下我作为一个设计者，对这个插件的一些最初构想。我会从比较大的框架上说明一些我最早设计这个插件的动机，和希望它实现的一些功能，至于具体怎么操作则不会提及，我相信你把这个插件丢给你的任意一个 Agent，它会有更清楚的理解和介绍。

首先，最初的动机源于我发现上下文窗口的占用情况会极大程度地影响模型最终输出的智能效果，这方面目前的方案其实也已经有很多，从最基础的建立子代理到dsh-agent-teams，都已经能比较好地缓解这一点。但我希望在这个基础上更进一步，因为在我的实际工作环境中存在这样一种情况：很多任务流程其实具有某种特定结构，并且是半重复性的，所以我希望将某些特定的Agent组织结构固定下来，方便在之后反复复用。一种更抽象的理解方式是我想将 skill 转化为 Agent 组织结构层面的内容，但是耦合度更深。我可以随意地将这个固化的 Agent 团队加入或移除我的活跃 Agent 区，这也是插件名称中 slot 的来源，即像插槽一样可以随意地进行载入和替换。

而对于用户来说，随着时间的积累，要管理这么庞大的团队是非常困难且麻烦的。所以我又借鉴了一点 DeepSeek 官方提到的 super agent 的想法，设立了一个顶层专门用来调度的 Agent，名为 coordinator。用户将通过这一窗口发布自己的任务，并进行绝大多数的项目组与调度，降低使用复杂度。

目前项目还处于早期开发阶段，所以必然存在许多 bug。下一阶段准备开发的方向有两个：一是希望能让插件在工作过程中基于本次工作的反馈，对自己所使用的项目组进行某种自进化和迭代，以此来实现某种长期记忆的固化保存。二是可能会尝试增加 super agent 概念中提到的 trigger 概念，扩展整体的触发源。

然后是一些可能的QA

Q：为什么不采用子代理的形式，而是建立大量的新 Session 来组建 Agent 团队？
在开发的早期阶段，其实是有尝试过使用子代理这条技术路径的，然而在实际使用过程中遇到了一些兼容性的问题。同时，如果出现了多层次的组织架构，当前的子代理系统并不能很好地展示这种层级关系，所以干脆就一口气把它们转化为独立的个体了。如果用户希望查看自己当前 Agent 团队的状况，可以通过上边栏的 slot agent 管理页当中选择运行工作台，双击想要跳转的对应 Agent 即可前往对应对话。

Q：为什么不从一开始就把trigger功能加进来？
因为我的工作环境中实际上并不存在这样的需求，为了减少工作量，就把它作为之后的规划了。视实际需求情况而定，可能会考虑把它提前或延后。

Q：多Agent协同后是否会带来缓存命中率下降的问题，导致费用增加？
我的想法是，有一些上下文内容不是缓存是否命中的问题，而是它根本就不应该存在于上下文空间中。多Agent协同可以很好地将它们区分开来，直接将这一部分不必要的内容从推理中剪除。

## 主要能力

模块定义描述团队如何分工，实例保存一支团队的独立上下文，调用则对应一次可审阅的请求。Coordinator 安排调用，Supervisor 负责计划和验收，Reviewer 独立审阅计划与交付，Provisioner 处理席位创建。

- 六种角色：Coordinator、Supervisor、Reviewer、Provisioner、Agent、Clerk。角色之间有独立的会话上下文和工具权限。
- 以 module 为团队定义，一个定义可以创建多个隔离实例；每个实例的调用默认按 FIFO 排队，也可以把排队调用提升为新的并行项目组。
- pre/post 两阶段审阅：计划发布前检查一致性、风险和执行能力，执行后核对报告、证据和输出契约；审批与模型自述分开记录。
- typed handoff、任务与调用账本、显式暂停/恢复/中止，以及不会假装成功的失败和中断处理。
- Web 工作台：任务看板、任务详情、实例分组、内部调用明细、请求待办、资产草稿的人类批准入口。
- 工作区资料库：module、skill、document、tool 使用不可变版本；任务运行记录与可复用资产分开保存。

### 长任务协作（当前源码）

- 明确续作且任务归属唯一时，Coordinator 可用 `call_module` 的 `continuation: true`。单凭组名不绑定任务；同轮涉及多任务时先明确归属再派发。
- Supervisor 可用 `publish_preview` 提前交付已登记的工作区预览，不结束调用；报告可附 `verificationGap` 和 `nextAction`。预览、正式通过、用户定稿是不同事件。工作台可以复制预览路径，不自动执行文件。
- Reviewer 仍执行统一的 pre/post 审阅。可按审阅范围抽查文本与相关反馈，不能凭二进制文件存在就声称检查了画面或演出节奏。必要证据不足时请求补证。
- 同一任务、同一原组的排队项若必须等待前项通过验收，用 `promote_queued_call` 指定 `waitForAcceptedCallId`。新组就绪不等于立即开工。拒绝、暂停、关联异常时请先检查原调用，勿重复派发。
- 工作台不再按事件数提醒，旧模块的 `maxContextEvents` 仍可读取。实际窗口占用看「角色上下文」。普通调用的 Token 和请求数保留统计，不作为异常提示。
- 「工具重复失败」只看同一成员、同一调用和回合内，宿主明确标为错误的单工具步骤。最近 32 次中，完全相同的 1～8 步失败序列连续出现 3 遍才提示。成功、并行批次、已知轮询及模型退避会打断累计；证据不完整或过长时跳过。不分析成功结果的语义，不认定死循环。提示仅在当前成员卡片及实例上显示，不唤醒模型、不自动暂停或重试，不写入任务档案。原有停滞与工具保护独立生效。
- 放弃不确定调用或投递须在工作台预览影响并由用户确认；过期后重新预览。不会回滚外部效果。不要对有未结接替的记录使用旧版写端。
- 修改现有资产时用当前精确 `base` 与 `draft_asset.patch`（JSON Merge Patch：对象合并、数组替换、null 删除字段），核对附件和权限差异后人工发布。完整定义与 patch 二选一。

### 运行保护与恢复

- **工具失败**：每次真实回合开始清零。受保护的管理工具在同一回合以相同参数、相同错误连续失败 5 次后，只拦截相同尝试；改参数仍可尝试。必要的交付、求助和恢复工具不受此项封锁。单回合工具总量限制独立生效。
- **计划修订**：正常额度用完且有待处理偏差或待替换结果时，Supervisor 用 `submit_request({type: 'plan-revision-budget', reason: '…'})` 请求直属负责人裁决。`approve` 只追加一次，仅对当前工作项生效，每次调用最多获批一次；`reject` 取消该调用。审阅死锁仍用 `review-deadlock`，两种额度不互相重置。
- **停滞判定**：排队不计入执行停滞，启动、恢复、答复投递和配对的工具结果刷新计时。默认静默窗口为 180 秒；只有两次监督检查相隔至少 30 秒且仍无新活动才会暂停运行中的调用。工具批次在途保护、模型单步流式保护、内部计划修订和审阅死锁审批等待保护各有 30 分钟上限。模型需有有效的新输出，单凭忙碌标记不能保活。等待根负责人答复、等待子调用时不按普通静默暂停。
- **任务归属**：Coordinator 新工作仍受 50% 限制，按实际 Token 比例判断。明确续作、已有任务创建下级团队、重试编制按实际归属判断，复用实例名称不会自动把新任务变成续作。
- **文件修改**：`dsh-slot-agents/core` 的 `createFileEditingModuleSpec()` 和内联编辑模板默认提供 `read/glob/grep/write/edit`，没有额外命令执行权限。通用空白模板、显式工具清单、只读及已发布模块不变。修改现有大文件优先局部 `edit` 并复核，勿用截断的读窗口覆盖原文件。
- **一次性参数修正**：只有已审签 Worker 首步、单个原生 `read/write/edit`、宿主明确记录 `INVALID_TOOL_ARGUMENTS`，且完整证据证明没有执行、仅缺最末一个 `}` 时，才允许按原工具与完全相同的参数修正一次。不会代为执行，不允许换路径、换内容或提权。重启不恢复修正权限。模型输出被截断、已执行、证据不全或并行批次均不据此重放；交付格式错误仍按受限补交处理。

## 可选：独立首读和原始交付引用

普通调用不填 `isolation`，现有 Module 无需迁移。Coordinator 用 `call_module`，Supervisor 也可在 `call_children.calls[]` 上逐项指定。仅支持 **Agent 入口**；团队需要独立审阅时请派给独立的叶子 Module，而不是把内部治理 Reviewer 改成业务执行者。

以示例 `inspector` 为例，先实例化并等候就绪。首读只开放原文和成品：

```json
{
  "instanceId": "替换为已就绪的实例 ID",
  "objective": "从首次体验者角度评价场景，列出判断依据",
  "inputs": { "scope": "当前场景" },
  "isolation": { "materials": ["原作/第三章.txt", "成品/第三场"] }
}
```

- 只想换新会话：用 `isolation: {requireFreshSession: true}`，不改变普通工具及岗位上下文。临时席位占用一个额外 Agent 名额，结束释放；原席位保留。可用 `inspect_call` 的 `witness.sessionId` 核实。缺少容量或宿主无法确认新会话时不回退。支持 FIFO，禁止提升为并行组。
- 只想用本次提供的文字：用 `isolation: {contextMode: "explicit"}`。指定 `materials` 或 `resultRefs` 也自动启用这个模式：新会话、只读，不挂载原生业务工具、脚本、成员通信、岗位自定义上下文和固定资源。只投递本次目标、约束、验收、输出契约、岗位消费的显式内联输入（`inputs.supplied`）、获准资料和交付。自动默认值、实例绑定、引用型输入和句柄不兼容，改用简洁的叶子模块。资料不足提交 `blocked`，不要猜测；上级可另开调用。
- `materials` 为 1–128 个工作区相对路径，目录含其全部安全后代。不要授权混放禁止资料的父目录。按岗位原有 `glob/read/grep/read_image` 的允许与拒绝列表分别提供 `material` 的 `list/read/search/image`；额外策略接管的原生操作不借道开放。图片还要求模型和宿主附件支持。`list` 省略路径列出授权入口，`search` 省略路径检索全部入口，区分大小写、单行字面匹配；用 `nextOffset` 翻页。单文件上限 8 MiB，检索跳过超限和非 UTF-8 文本；遍历预算 4096 项、32 MiB，超过预算请缩小范围。
- 首读完成后，调用者先 `accept_output` 验收，再从 `inspect_call.resultRefs` 选取引用，后续调用传 `isolation: {resultRefs: [{callId: "首读调用 ID"}], materials: ["成品/第三场", "设计/解释.txt"]}`。入口 Agent 用 `callId`，受监督的原始工作另指定 `taskId`。只接收同一调用者拥有的成功、已验收交付，最多 16 项；可指定 `resultHash`，省略则派发时固定。下游在 `inputs.deliveries` 获取账本结构化原件，不是 Supervisor 转述或内部推理。原件不可取或摘要不符则拒绝，不用汇总替代。每次独立调用新开会话，阶段间靠引用衔接，不自动开放其他历史或附件文件。

范围由可信派发者选择，不是用户级安全授权。调用者仍需审查目标、契约、获准文本和文件名是否暗示答案。哈希固定交付数据，不冻结路径所指的文件；需同版复核时使用不可变材料副本。宿主必要约束仍保留，插件不能排除第三方中间件注入或防御恶意并发文件系统替换；不等同于操作系统沙箱。停止使用时，新调用省略该选项即可，已有受限调用不可降级。

### 严格双读：让两位读者先独立看同一版文字

适合需要保留不同观点的短文本。**这不是两张赞成票**：读者分别给出观察，主管判断各自是否有依据；最后的取舍仍由人决定。普通模块不启用此流程，也不需要改定义。

在本包目录运行以下命令，把路径换成**试用工作区的资产库目录**。第一行只预检，第二行才发布 `parallel-read-reader` 和 `parallel-read` 两个模块，不启动模型。已有同内容模块会复用，同名冲突会停止；两次写入不是跨包事务，中途失败可核对后重跑。

```sh
node scripts/seed-parallel-read.mjs --destination-library /path/to/workspace/library
node scripts/seed-parallel-read.mjs --destination-library /path/to/workspace/library --apply
```

在已加载此版插件的 Slot Agents 会话中，可直接给 Coordinator 这句话：

> 使用 parallel-read 模块，对下面的文字做双人独立首读。把冒号后的原文逐字放入 inputs.material，对照两份观察的依据与分歧，不替我定稿：窗台上放着一张折好的纸。风吹过，纸的一角轻轻抬起，又落了下去。

Coordinator 取得确切模块引用，按原流程 `instantiate_module`，就绪后 `call_module`（必填 `instanceId`、`objective`、`inputs.material`）。现有工作台展开**内部执行明细**，父调用卡显示验收数、各路轮次和材料指纹前 12 位；`inspect_call` 的 `parallelRead` 可查完整指纹和当前两路调用 ID。这里没有新审批按钮。

1. 程序按模块 `parallelRead.objective` 自动建组并一次提交两份派单。实例和调用仍走原有审签，审签通过后才启动读者，不保证同时开始。两个读者各用全新只读会话，只收到统一阅读要求、输出契约和相同的内联文字；不转发父目标、另一份结果或驳回理由。指纹是规范化输入绑定的 SHA-256，不是文件哈希。首版不读取路径，也不保证调用方转录前的原文未变。
2. 主管逐份 `accept_output`。若必须重读，在驳回时传 `decision: "reject"`、非空 `reason` 和 `retry: true`。两路**合计一次**，只重做该路，换新会话和调用 ID，原记录留存。直接拒绝则停止并向 Coordinator 上报；不能追加次数。可取消该父调用或用 `resolve_request` 的 `decision: "cancel"` 收尾。审签失败、读者受阻或缺少新会话时不能拿单份结果冒充双读。
3. 两份当前原件均通过主管验收并与账本一致，才允许提交对照。两份原件自动附在报告上，再经独立复核，交回 Coordinator 待验收。改材料须另开父调用，不能沿用旧验收。会话隔离不保证不同模型、不同结论，也不替代人工核查。

自定义组合可参考 `scripts/seed-parallel-read.mjs`。仅支持 Coordinator 直接拥有的三岗位父组（Supervisor、Reviewer、Provisioner），`gated` 审签、非 `aggressive` 策略、允许委派、深度和并发子调用上限均至少 2。两个精确引用的单 Agent 叶子各预留常驻与临时席位，`maxAgents` 和 `maxSubordinates` 均至少 2。父子均只消费一个必填、无默认值的调用期字符串 `material`，两条接线均直接来自父输入，不挂业务工具或固定资源。请检查模块的阅读要求与输出契约，避免暗示答案。

## 按岗位设置权限

只有 `role: "Agent"` 的岗位能声明 `permissions.preset`。省略或填 `inherit` 沿用原来的根会话权限继承逻辑。以下是已有模块的局部修改示例；为实际岗位保留所需的上下文、端口与工具，别用示例覆盖整份定义。

```json
{
  "positions": {
    "simulation": {
      "role": "Agent",
      "permissions": { "preset": "danger-full-access" },
      "tools": { "allow": ["read", "glob", "grep", "bash"] }
    },
    "analyst": {
      "role": "Agent",
      "permissions": { "preset": "read-only" },
      "tools": { "allow": ["read", "glob", "grep"] }
    }
  }
}
```

1. 在目标主机选择明确的根会话预设，例如 `workspace-write`。向 Coordinator 要求修改已有模块时，可直接说：「只把 simulation 岗位的 permissions.preset 改为 danger-full-access，保留其他定义，提交草稿。」审核后发布，旧实例不自动换版本。
2. 在 **资产工作区 → 模块 → 查看 → 精确版本 → 岗位权限** 核对岗位、权限和声明工具。超出根会话权限的岗位需要用户点击 **允许并记住**。发布模块不等于批准提权。未获批会在创建实例前拒绝；批准后请重新发起之前被拒绝的操作。用已发布版本的精确引用创建项目组，不要改成内联定义。
3. 同一 DSH 配置档、同一实际工作区、同一模块精确版本及编译后定义、同一岗位可跨实例和新会话复用。版本、定义、岗位或工作区改变均不沿用旧授权。新权限不会自动给其他岗位，也不允许内联临时模块提权。
4. 在 **本工作区岗位授权** 查看或撤销，即使版本已从目录删除也能撤销。撤销后同一宿主进程的匹配岗位不能再凭该授权执行新操作；不降低根会话本已有的权限、不终止在途进程，也不回滚外部操作。不同宿主进程不实时同步，勿用多个进程并发管理同一配置档。

**安全边界**：`read-only` 也会过滤命令、非只读宿主工具及所有包脚本。`workspace-write` 和 `danger-full-access` 需要宿主提供同名、同模式的预设。岗位声明不会新增工具，不替代工单审签、调用级 `readOnly` 或其他宿主策略。`danger-full-access` + `bash` 允许该岗位在宿主账户权限内执行任意命令，不限于仿真程序，且不逐次询问。只对可信模块、工作区、输入和工具授权。程序包工具仍是 Host 代码，不受这套文件沙箱隔离。

## 增加自己的工具

无需修改插件源码。已有 DSH 工具用插件配置 `hostTools` 显式登记，再让指定 Agent 通过 `tools.allow` 选用；自己的程序可作为独立工具包发布，通过精确版本供多个模块引用。参见 [工具管理与授权](docs/TOOLS.md) 和 [独立工具命令行](docs/TOOLS-CLI.md)。领域策略可通过独立安装的扩展插件注册到 `slotAgents.capabilities`；Slot Agents 核心不定义该领域的权限词汇，只负责调用级编译、工具交集、预检与执行前拦截。参见 [能力策略扩展](docs/CAPABILITY-POLICIES.md)。

**兼容性变化**：`readOnly: true` 不再允许执行 Skill、Module 或独立工具包中的脚本，包括仅声称自己只读的脚本。只读要求会传给子调用。不要通过取消只读来运行未审查的代码。

## Markdown 文档

新发布的文档将正文保存为普通 UTF-8 `document.md`，标题、描述和标签存入 `definition.json`。可以直接阅读[简报示例](library/document/slot-agents-test-brief/2/document.md)，但请不要在发布目录中修改原件。旧版内联正文和已有的模块绑定继续可用。

在工作台的资产区可以导入 Markdown 或选用模块输出，编辑、预览并保存为文档草稿。审核发布后，在模块的 document 输入端口选择该版本。后续更新不会自动替换已有绑定。批量处理或离线使用见 [Markdown 导入导出命令](docs/DOCUMENTS-CLI.md)。

## 示例模块

默认只读写会话工作区的 `library/`。如需跨工作区复用，在插件配置中设置 `globalLibrary` 为可信共享库的绝对路径，例如 `{"globalLibrary":"/path/to/shared/library"}`。该配置会让此插件管理的其他工作区也能发现并读取共享内容。请勿把其他项目不应看到的资料或不可信程序放进去。

同类同名资产在目录中工作区优先，已固定的引用按版本和完整摘要解析。全局层仅供读取，发布、回收和任务记录只写本工作区。若当前工作区自己的库正是共享路径，则按本地库管理。插件不自动扫描父目录，也不会将用户库复制进发布包。

包内的 `library/` 附带一组可直接检索和引用的示例：

- module：`supervised-team`、`deep-team`、`validate-with-loaded-skill`、`inspector`、`document-qa`
- skill：`sum-check`、`sum-inverse-check`
- document：`slot-agents-test-brief`、`slot-agents-test-brief-alt`

这些示例**不会自动复制到你的工作区**。需要时，用包内的 seed 脚本写入工作区资料库。脚本默认只打印计划，检查后再加 `--apply`：

```sh
# 在源码目录中
node scripts/seed-modules.mjs --destination-library /path/to/workspace/library
node scripts/seed-modules.mjs --destination-library /path/to/workspace/library --apply
```

如果插件已安装到 DSH profile，脚本位于该 profile 的包目录中，例如：

```sh
node "${DSH_HOME:-$HOME/.dsh}/profiles/demo/node_modules/dsh-slot-agents/scripts/seed-modules.mjs" \
  --destination-library /path/to/workspace/library
```

如果 `DSH_HOME` 未设置，默认位于 `~/.dsh`；以实际安装位置为准。新建 Slot Agents 会话不依赖资料库中已有示例，示例只是便于试用和验证。

## 数据与权限

- **上下文隔离不等于系统隔离。** 独立会话不代表独立容器或系统账号。先审查模块和工具来源，再按任务授予最小权限。
- **隐私与清理：** 任务记录可能包含项目内容和工具输出。请限制工作区访问，并将运行记录排除在版本控制之外。不要把卸载插件当作清理工作区数据的方式。清理前请停止相关会话、确认没有写入并备份需要保留的资料。
- 运行记录、队列、审阅和任务收支保存在工作区的 `library/task-record/` 下，并受外部锚点保护。它们不是可复用资产，不要手工编辑、提交到 Git、复制到发布包或删除写者锁。
- 资产草稿由模型或程序生成，但只能由人在工作台内按 exact hash 批准发布；模型没有发布工具。
- **包内工具不是沙箱**：它们以 Host 用户权限运行，可能读写文件、访问网络，并继承当前进程的环境变量（其中可能包含 API key、token 等凭据）。只安装并授权你审查过的包，尤其是包含自定义工具实现的 skill 或 module。
- 角色子会话默认继承根权限；Agent 可按上文声明单独的沙箱预设。下属没有交互式审批入口。
- 取消、超时、退役和归档都不是回滚。Slot Agents 不提供通用外部副作用回滚或自动补偿。

## 文档

- [文档索引](docs/README.md)
- [使用指南](docs/slot-agents/guides/usage.md)
- [工作台说明](docs/slot-agents/workbench.md)
- [总体架构](docs/slot-agents/core/ARCHITECTURE.md)
- [Native skills 与包工具](docs/skills.md)
- [资料库布局与示例](library/README.md)

## 开发

```sh
npm ci
npm test
npm run build
npm run verify
```

`npm test` 使用模拟 Host 和真实本地工具子进程覆盖运行时边界；`npm run verify` 会执行依赖方向检查、打包内容检查和完整测试。修改 `src/dashboard/module-client.js` 后必须运行 `npm run build` 更新 `dist/client.js`。真实 DSH、真实 GUI 和真实模型的行为会随 DSH 版本变化，升级后请在独立 profile 和新会话中重新验证。

## 兼容性与已知边界

- `engines.dsh` 声明为 `^0.4.0-rc.2`，不包括 `0.3.x` 或 `0.5.x`。`0.8.x` 继续服务 DSH 0.3；`0.12.x` 以 0.4 的新会话创建、Workspace 和生命周期接口为基础，不做跨两条版本线的同一安装包兼容。
- **DSH 自动续跑不能直接与 Slot Agents 混用。** 角色是普通顶层 Session，会被 `session-auto-resume` 标记；该实验 bundle 的自动恢复可能绕过 Slot Agents 对“不确定结果”的保护。插件默认拒绝在已加载该服务的配置档中启用；只有明确接受风险并设置 `allowUnsafeSessionAutoResume: true` 才放行。建议保持该 bundle 关闭。
- **Team 默认模式不会应用到 Slot Agents 角色。** 新角色通过前置的 `agent/created` 监听器先于 Team 默认逻辑显式写入 `team/mode:false`，即使宿主把 Team 设为新根会话默认值，也不会给角色注入 Team 政策。原生 Coordinator 根会话的 Team 选择不受 Slot Agents 接管。
- **归档与永久删除需要释放角色。** 插件会声明运行中的任务、在 DSH 请求时取消角色并释放句柄，将对应根记录标记为用户暂停。DSH 归档/删除 Coordinator 不会自动删除 Slot Agents 的独立角色 Session 或签名任务记录；它们按审计资料保留，恢复任务前需要显式恢复并检查缺失的角色会话。
- 工作台需要 DSH Web。headless 环境会注册 `/module-load`、`/module-status` 和 `/module-off` 命令。这里不承诺 Desktop、Windows 或 macOS 的完整兼容性。
- 只支持当前 native module 定义；旧 workflow/employee/roster 会话不会就地迁移。如遇 legacy runtime 提示，请保留原记录并新建会话。
- 不做通用任务调度器的外部副作用回滚，也不把“调用成功”等同于“人类已经接受结果”。

## 许可

MIT。见 [LICENSE](LICENSE)。
