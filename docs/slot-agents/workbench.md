# Slot Agents 工作台

工作台页签只出现在原生 Slot Agents 根会话；它现在是一个**运行监控 + 人类确认**界面，不再承担实例、调用、草稿或模块定义的创建与编辑。

## 运行工作台

- **任务看板**：人类只接受/确认任务；call 是内部拆解。暂停只停止该任务的新派发，在途调用继续，未启动的排队调用挂起；中止会取消可安全取消的排队调用，在途调用留给用户显式处理，且不承诺回滚。点击“确认完成”会先接受该任务中仍在等待验收的内部输出，再归档；服务端仍校验任务状态。
- **实例分组**：按 owner-group 缩进展示，已退役项目组集中在末尾的“已退役项目组”折叠区，展开后再逐组展开，不计入团队实例数量；显示活动/排队调用、所属项目组、关联任务、上下文压力。Coordinator 负责实例创建、调用、重激活；工作台只保留故障处置（重试编制、退役）。
- **内部执行明细**：默认折叠的只读调用看板，显示 succeeded/accepted、四泳道阶段和嵌套标记；call 级故障处置暂停/恢复/取消、检查并继续仍在高级操作。
- **请求待办**：下属向用户提出的问题；答复不会授予新权限。
- Hero 的「暂停/恢复团队」是用户级软刹车，只阻止 Coordinator 开始新任务/新调用/新实例/重激活，在途 work 继续；不是故障恢复。故障暂停没有一键恢复，先看“查看恢复依据”（只读事实），再显式恢复从未发送的工作或放弃结果不确定的调用/投递。

## 资产工作区

资产工作区是**只读目录 + 唯一的人类草稿批准入口**：

- 目录：modules / skills / documents 搜索、retained 版本、精确版本定义分页、显式点击的依赖图。
- 版本：按 exact `{id, revision, hash}` 查看；依赖解析不等于获得权限或编译有效；环、缺包、深度/节点上限保持 incomplete。
- 待批准草稿：只列出 `status=pending` 的草稿；草稿由 Coordinator/Supervisor 的 `draft_asset`、`derive_module` 或程序/seed 产生。人类只能：
  - 预览 exact contentHash、diff、provenance、文件字节/SHA-256、检查结果、错误；
  - **批准并发布**（`POST /publish`，exact hash）；
  - **删除此版本**（`POST /asset-quarantine`，exact ref/hash，把包移入 `library/.trash`，不立即永久删除）；
  - **拒绝/丢弃**（`POST /discard`，写审计理由）。
- 人类没有新建、编辑、派生草稿的入口；也没有可视化编辑器。模块变体由 agent 起草新的 module 草稿，人类批准后发布。

## 允许的 workbench 流程

1. 在聊天里让 Coordinator 用 exact module ref 创建/调用实例（包括 `deep-team`）。
2. 需要新的模块形态：让 Coordinator/Supervisor 用 `draft_asset` 起草 module 草稿（可 `extends` 一个 exact base），再在资产工作区批准/拒绝。
3. 需要新的 skill/document 资源：由程序/seed 或 agent 起草，人工批准后进入 library。
4. 任务完成后在任务看板确认并归档；只服务已归档任务且无活动引用的实例组会自动退役。
5. 需要复用已退役团队时，由 Coordinator `reactivate_group`，不通过工作台重建。

## 不再提供

- “使用预设创建实例”和 archetype 路由；
- 模块库/实例上的“创建实例”“新建调用”“另存为草稿”；
- 拖拽编排编辑器及其保存/检查路由；
- 人才库/候选推荐；
- agents 资产类型和 AgentSpec position 引用；
- 资源与统计折叠区（已并入资产工作区）。

## 边界

- 模型没有 publish 工具；发布必须由人类在资产工作区按 exact hash 确认。
- 程序/seed 直接写入 library 是运维部署路径，不属于应用内人类批准流程。
- 资产草稿只收 modules / skills / documents；不收运行时会话、调用结果、talent 或临时笔记。
