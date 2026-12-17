# Slot Agents

## 写在前面

<!-- 作者的话：请在这里写想对使用者说的话。发布前替换或删除这一节。 -->


Slot Agents 是 DeepSeek Harness（DSH）的原生多代理团队插件。它把**可复用的模块定义**、**拥有独立上下文的团队实例**和**一次可审阅的调用**分开：你先描述目标，Coordinator 会查模块、创建实例并安排调用，Supervisor 负责计划和验收，独立 Reviewer 审阅计划与交付，Provisioner 单独处理席位创建。

适合需要把一个目标拆给多个角色、同时保留审阅和审计记录的 DSH 会话。

## 主要能力

- 六种角色：Coordinator、Supervisor、Reviewer、Provisioner、Agent、Clerk。角色之间有独立的会话上下文和工具权限。
- 以 module 为团队定义，一个定义可以创建多个隔离实例；每个实例的调用默认按 FIFO 排队，也可以把排队调用提升为新的并行项目组。
- pre/post 两阶段审阅：计划发布前检查一致性、风险和执行能力，执行后核对报告、证据和输出契约；审批与模型自述分开记录。
- typed handoff、任务与调用账本、显式暂停/恢复/中止，以及不会假装成功的失败和中断处理。
- Web 工作台：任务看板、任务详情、实例分组、内部调用明细、请求待办、资产草稿的人类批准入口。
- 工作区资料库：module、skill、document 使用不可变版本；任务运行记录与可复用资产分开保存。

## 环境要求

- **DSH**：`0.3.0-rc.2` 及以上、`0.4.0` 以下。插件的 `engines.dsh` 为 `^0.3.0-rc.2`。
- **Node.js**：`24.22.3` 及以上。DSH 本身对 Node 有更具体的版本要求，以 DSH 的安装说明为准。
- 工作台页签需要 DSH Web；headless 环境会注册 `/module-load`、`/module-status` 和 `/module-off` 命令。

## 安装

从 npm 安装到指定 profile：

```sh
dsh plugin --profile <profile> add dsh-slot-agents
```

也可以从本地源码目录安装，便于试用尚未发布的快照：

```sh
dsh plugin --profile <profile> add /absolute/path/to/dsh-slot-agents
```

安装完成后启动或重启 DSH，并在 **Plugins** 页面确认插件已启用。

## 开始使用

1. 新建一个**还没有开始聊天**的会话。
2. 在预设中选择 **Slot Agents**，并选择一个明确的权限预设（如 read-only、workspace-write 或 danger-full-access）。不要用 custom/auto 来初始化需要复制权限的角色会话。
3. 直接描述目标。Coordinator 会检索并使用已发布的模块，或按当前可用能力创建临时团队。
4. 在会话的 **Slot Agents** 页签查看任务看板、实例组、内部调用和请求待办；任务完成后由你确认并归档。

当前版本只面向 native module 运行时。旧的 workflow/employee/roster 会话不会就地迁移；如果遇到 legacy runtime 提示，请保留原记录并新建会话。

## 示例模块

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
node "$DSH_HOME/profiles/<profile>/node_modules/dsh-slot-agents/scripts/seed-modules.mjs" \
  --destination-library /path/to/workspace/library --apply
```

如果 `DSH_HOME` 未设置，默认位于 `~/.dsh`；以实际安装位置为准。新建 Slot Agents 会话不依赖资料库中已有示例，示例只是便于试用和验证。

## 数据与权限

- 运行记录、队列、审阅和任务收支保存在工作区的 `library/task-record/` 下，并受外部锚点保护。它们不是可复用资产，不要手工编辑、提交到 Git、复制到发布包或删除写者锁。
- 资产草稿由模型或程序生成，但只能由人在工作台内按 exact hash 批准发布；模型没有发布工具。
- **包内工具不是沙箱**：它们以 Host 用户权限运行，可能读写文件、访问网络，并继承当前进程的环境变量（其中可能包含 API key、token 等凭据）。只安装并授权你审查过的包，尤其是包含自定义工具实现的 skill 或 module。
- 角色子会话在继承的权限预设和沙箱范围内运行；它们没有交互式审批入口，因此依赖权限范围作为边界。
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

- 目标是 DSH `0.3.0-rc.2`。DSH 0.3 的稳定版或后续版本如调整 Host API，需要相应更新插件。
- 只支持当前 native module 定义；旧 workflow/employee/roster 根不会自动转换。
- 不做通用任务调度器的外部副作用回滚，也不把“调用成功”等同于“人类已经接受结果”。

## 许可

MIT。见 [LICENSE](LICENSE)。
