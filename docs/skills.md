# Native skills

skill 是 `slot-agents/skill` v1 的数据定义，包含 `id/title/description/tags/context/tools`。native 包位于 `<id>/<revision>/`，不是旧的 `<revision>.json` slot 信封。

skill 同时提供：

1. **上下文**：本次任务所需的说明；它是资料，不改变角色或宿主授权。
2. **可选实现**：包内相对 `entry`，以及 `inputSchema`、`outputSchema`、`timeoutMs`。只声明实现不会自动允许执行。

[工具 materializer](<../src/module/tools.js>) 把实现变成 DSH ToolDefinitions：工具名称有稳定命名空间；每次执行要求实时 `authorize(name, exec) === true`，验证输入和输出，并在真实 packageRoot 中启动 Node 子进程，以 JSON stdin/stdout 通信。有超时、取消及 1 MiB 输入/输出边界；不使用 shell 命令拼接，不把输入文本当文件路径。

声明 schema 使用 [ports.js](<../src/module/ports.js>) 支持的有界子集；不支持任意 `$ref`、可执行表达式或插件校验器。入口必须是 manifest 登记的包内普通文件，读取会检查包摘要与代码字节摘要，拒绝符号链接和越界路径。

**工具实现不是沙箱**：脚本具有 Host 用户能提供的权限，会继承当前进程的环境变量（其中可能包含 API key、token 等凭据），也可能产生外部副作用。超时/取消只终止本次子进程，不保证回滚文件、网络或后代进程的影响。只安装和授权可信代码。

## 随附求和示例

`sum-check` 与 `sum-inverse-check` 都提供 `check` 工具，输入为：

```json
{"text":"00000001\n00000002\n00000003\n00000004\n0000000A"}
```

- 精确五行，每行八位十六进制，无 `0x` 前缀；支持 LF/CRLF 和一个可选末尾换行。
- `sum-check` 比较第五行与前四行加和 modulo 2^32。
- `sum-inverse-check` 比较第五行与上述加和的 32 位按位取反。
- 输出为 `{verdict, errors, evidence}`。数值不匹配和行数不符为 `fail`；非法 hex 行为 `error`；不是子进程执行失败。

两个算法完全位于各自 native 包内部。通用运行时不识别求和模式、不加载旧 CLI，也不替模型伪造结果。`validate-with-loaded-skill` 模块通过 instance-bound 的精确 skill 引用和 call-bound 的 target 使用它们：先只读枚举文件，再逐文件调用 skill 工具。

新增或更新包使用 [AssetLibrary](<../src/module/assets.js>) 发布新 revision；不会自动执行工具。完整布局与 seed 命令见[资料库说明](<../library/README.md>)。
