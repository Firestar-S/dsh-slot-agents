# Native asset library

可复用资产与任务运行记录分开存放。运行时默认使用工作区下的 `library/`；在开发用的源码 checkout 布局中，[library-paths.js](<../src/store/library-paths.js>) 也可以定位到旁边的 `dsh-slot-agents/library/`。

```text
library/
  module/<safe-id>/<revision>/
  skill/<safe-id>/<revision>/
  document/<safe-id>/<revision>/
  task-record/<root-id>/
```

三类资产的 API kind 为 `modules`、`skills`、`documents`，磁盘目录用单数。每个 native revision 是一个目录，包含 `definition.json`、`manifest.json` 和可选附加文件。三个资产类别只放包：项目说明和指南在 [docs](<../docs/README.md>)，不要混入 `library/document`，否则目录列举会报告非法包并让覆盖范围变成 incomplete。

## 不可变包

[PackageStore](<../src/store/package-store.js>) 负责原子 staging → rename 发布、按 id 串行写入、跨进程合作锁和版本不可覆盖；[AssetLibrary](<../src/module/assets.js>) 在其上做资产定义校验。

- manifest 声明格式 `slot-agents/package` v1、kind、id、revision、definition 路径，以及每个文件的原始字节 SHA-256。
- `digest` 是不含 digest 本身的 canonical manifest payload 摘要；manifest 不递归哈希自己。
- 精确引用为 `{id, revision, hash}`，其中 `hash` 是整个包的摘要，不是只对 definition 计算的摘要。
- 读取时会验证全部包文件，拒绝未登记文件、路径逃逸、符号链接和非普通文件。同内容定义和文件可以复用已经存在的包版本。
- `list` 返回 `entries / errors / coverage`；损坏不会变成“没有找到”，`latest` 也不会静默回退到旧版本。
- 旧的 `<revision>.json` 单文件记录不是当前 native 包，遇到时会明确报告不支持。
- 定义只持久化显式写出的 `limits`；新增默认值由运行时合并，不会反过来改写已发布包。

文件摘要是完整性检查，不是针对任意 Host 或磁盘写权限攻击者的签名沙箱。包内工具会以 Host 用户权限运行；只安装和授权你审查过的包。

## 随附示例

- module：`supervised-team`、`validate-with-loaded-skill`、`inspector`、`deep-team`、`document-qa`
- skill：`sum-check`、`sum-inverse-check`
- document：`slot-agents-test-brief`、`slot-agents-test-brief-alt`

这些示例由 [seed-modules.mjs](<../scripts/seed-modules.mjs>) 生成。它们不会自动写入工作区。显式指定目标目录后运行；不带 `--apply` 时只输出计划：

```sh
node scripts/seed-modules.mjs --destination-library /absolute/path/to/workspace/library
node scripts/seed-modules.mjs --destination-library /absolute/path/to/workspace/library --apply
```

不要向包含同名旧 revision 的目录直接覆盖 seed。示例只是可选的起始内容，新建 Slot Agents 会话不依赖资料库中已有包。

## 任务运行记录

任务运行记录由 [ModuleStore](<../src/runtime/module-store.js>) 和签发账本维护在 `task-record` 类别中。它们不是可复用资产：不要手工编辑、提交到 Git、复制到发布包，或在仍有写者时删除 `.writer.lock`。
