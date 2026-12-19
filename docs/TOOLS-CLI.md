# 独立 Tool：从本地草稿到精确版本

在插件目录运行以下命令。草稿目录必须尚不存在，父目录须存在；`LIB` 是目标工作区的资料库根目录，不是其中的 `tool` 子目录。

```sh
LIB=/path/to/workspace/library
node scripts/tool.mjs init ./count-draft counter
node scripts/tool.mjs validate ./count-draft
node scripts/tool.mjs publish ./count-draft "$LIB"
# 完成人工审阅后才显式发布：
node scripts/tool.mjs publish ./count-draft "$LIB" --apply
node scripts/tool.mjs list "$LIB"
```

示例按 Unicode 码点统计文本长度。修改草稿的 `definition.json`（`slot-agents/tool` v1）和 `bin/count.mjs` 即可换成自己的实现。`entry` 是包内相对路径；CLI 只收录声明的单个 UTF-8 Node.js 入口（`.js`、`.mjs`、`.cjs`）与规范化定义，不复制其他文件。使用自包含代码，不依赖未打包的辅助文件。程序从 stdin 读一个 JSON 对象，stdout 仅写一个符合 `outputSchema` 的 JSON 值。`inputSchema` 顶层必须为 object，`timeoutMs` 以毫秒为单位。

`validate` 和无 `--apply` 的 `publish` 只检查定义及入口文件，不执行或推断脚本行为，也不创建资料库。检查显示的定义、入口摘要及实际代码，确认草稿可信且未被并发修改。`--apply` 直接发布不可变版本，不经过工作台草稿审核。重复发布相同内容复用版本。保存返回的 `{id, revision, hash}`，分别用于绑定和核验；不同版本不能共用 hash。发布不代表自动授予席位执行权限。

## 可选：执行已审阅版本

**测试会以当前本机用户权限运行真实 Node.js 代码，不是沙箱，可能访问环境变量、文件和网络。** 仅对可信工具使用。不要把密钥写入命令行。以下 `REV`、`HASH` 替换成发布结果中的真实版本号和完整摘要：

```sh
node scripts/tool.mjs test "$LIB" counter REV HASH '{"text":"早读"}' --execute-trusted-code
```

测试需要精确引用和显式执行标志；运行前校验包和输入，运行后校验输出。示例返回 `result: {"count":2}`。测试不代表该工具在任何特定会话中已获授权。
