# Changelog

## 0.9.0 - 2026-12-22

- `call_module` 和 `call_children` 可选 `isolation`：Agent 入口支持独立新会话、显式业务输入及限定资料范围，普通调用无需迁移。
- `material` 在指定文件或目录中列举、阅读、检索和看图；按岗位授予操作，拒绝越界及不安全链接。显式模式只读，不等同系统沙箱。
- `inspect_call.resultRefs` 提供同一调用者已验收的 Agent 原始交付引用，按账本和结果摘要复核，不冻结附件文件内容。
- 增加 FIFO、撤权、恢复和跨轮隔离测试；包含角色写入冲突重试和只读工作台修复。

## 0.8.0 - 2026-12-21

- 新增 `slotAgents.capabilities` 私有扩展接口：领域以命名空间拥有自己的授权词汇和受管工具；核心只做工具集合交集与调用拦截，不内置 Updream 或其他领域字段。
- `call_module` / `call_children` 支持随调用持久化的不透明 `authorization`。未知扩展、无效请求/授权和抛出异常均明确失败关闭；受管工具在投影、审阅工单、实际挂载和 Host guard 使用同一有效能力集合。
- 新增 Coordinator 只读工具 `preview_capabilities`，在派发前报告每个岗位的可用工具及拒绝原因。`readOnly` 保留为旧的保守离线基线，不扩展成通用领域枚举；被其过滤的工具现在明确报告 `LEGACY_READ_ONLY_FILTERED`。
- Host 授权 guard 不再吞掉底层异常文本；`list_active_tasks` 同时报告根级暂停/用户暂停，并在根暂停时令任务的 `dispatchAllowed` 为 false。
- 兼容 DSH 0.3.0-rc.4 GUI 在角色创建后异步挂载 `cua_run_code` 的行为：非委派类外来工具保持在预期集合之外并由 Host guard 拒绝，不再因此隔离所有角色、导致首次实例化失败；通用委派工具仍立即失败关闭。
- 可写宿主工具的运行时检查改用 DSH `sandboxPolicy.resolve({ session }).mode` 读取有效沙箱模式。DSH 0.3.0-rc.4 给角色固定 `approval:never` 后，展示用 `permissionPresets.current()` 会派生为不可解析的 `custom`；现在仍严格执行 workspace-write/danger-full-access 要求，不再把有效写权限误报为 `unknown preset "custom"`。
- 修复 Windows 下包目录创建只按 `/` 切分导致嵌套 module/skill 发布失败的问题。
- 新增自动化测试覆盖两个互不相关命名空间的能力组合、预检、实际 guard、错误详情和根暂停可见性。
- 测试套件补齐 Windows 可移植性：前端源码测试先统一 CRLF/LF 再剥离 ESM 导入；路径断言按平台规范化；目录别名测试使用无需特权的 junction；仅在没有 Developer Mode/符号链接权限时跳过 4 个真正的文件符号链接用例，并保留 POSIX 上的原断言。Windows 完整测试从 339 项基线失败收敛为 0 失败。

## 0.7.1 - 2026-12-20

- 统一 npm 包、运行时和中英文安装说明的版本号，便于区分早期 0.7.0 开发副本。与 GitHub v0.7.0 正式版相比没有新增行为变更。

## 0.7.0 - 2026-12-20

- 修复子调用审核遗漏入口执行者工具契约的问题；根据目标子实例展示只读限制及实际能力，区分直接执行与团队委派。
- 正常停机时独立清理各根会话，避免一个成员关闭过慢或失败阻塞其他空闲根释放写锁；未完成安全清理的根仍保留锁。
- 补充 Coordinator 上下文达到 50% 时混合任务、归档与占用回落后恢复接单的回归验证。
- 加强合并结果时的源规则传递与终审：去重不改变原始分类，保留排序依据、全部来源和证据。

- 新增工具管理页和 `hostTools` 配置，可发现、授权宿主工具并分配给 Agent，无需修改插件源码。
- 新增独立 Tool 资产、草稿审核和命令行工具，支持通过精确版本跨模块复用 Node.js 程序。只运行已审查的可信代码；包脚本不是沙箱。
- **兼容性变化**：`readOnly: true` 传递到子调用，并禁用全部 Skill、Module 和独立工具包脚本。升级前请检查依赖脚本的只读流程。

## 0.6.1 - 2026-12-19

- 收紧示例资料库的打包白名单，拒绝额外资产和符号链接。
- 补充首次协作示例、权限及费用说明、发布验收与回退流程。

- 修复任务归档在 Coordinator 空闲时写入 `developer/message`，导致 DSH 重载会话时报 `developer/message does not match an open turn and step` 并拒绝恢复的问题。归档现在只保存任务状态与回执；上下文替换推迟到 Coordinator 下一次真实模型请求的打开 step 内提交。

## 0.6.0 - 2026-12-17

首个公开版本。

- 使用 native module 定义模块化多代理团队；同一模块定义可以创建多个隔离实例。
- 六种角色保持各自独立的会话上下文、工具范围和交接责任。
- 支持 pre/post 审阅、typed handoff、任务与调用账本、调用排队与显式子调用。
- 增加 Web 工作台：任务看板、任务详情、实例分组、内部调用明细、请求待办与资产草稿批准。
- 工作区资料库支持不可变 module、skill、document 包，并附带一组可 seed 的示例。
- 任务运行记录使用带签名与锚点的版本化存储；保留工作台内的恢复、归档和存储维护入口。
- 兼容 DSH 0.3.0-rc.2，使用 React 19 客户端构建。
- 修复 DSH 0.3 启动阶段工具注册表尚未就绪时根会话初始化失败的问题；Host 预检会等待异步根初始化完成。
- 运行时资料库固定使用 `<workspace>/library`，不再自动识别旁边的 `slot-agents` 或 `dsh-slot-agents` 源码目录，避免运行记录意外落入插件仓库。
