# Markdown 文档导入与导出

在插件目录运行。`LIBRARY` 指向工作区的资料库根目录（例如 `../workspace/library`），不是其中的 `document` 子目录。相对路径按当前工作目录解析。

## 导入

准备一份普通 UTF-8 Markdown 文件。先预检，再用相同参数加 `--apply` 发布：

```sh
node scripts/document.mjs import ./brief.md ../workspace/library brief --title "项目简报" --description "交接材料" --tag qa --tag review
node scripts/document.mjs import ./brief.md ../workspace/library brief --title "项目简报" --description "交接材料" --tag qa --tag review --apply
```

三个位置参数依次为源文件、资料库根目录、文档 ID。标题默认使用 ID，描述和标签默认为空；`--tag` 可重复。不会从正文提取标题或解析 YAML 文件头，也不会复制图片或其他关联文件。源文件须为普通文件，不能是符号链接。无效 UTF-8 会被拒绝；BOM、换行符、行尾空格和文件末尾均按原文保留。

预检仅输出目标路径、元数据、字节数和正文摘要 `textDigest`，不创建资料库。`--apply` 会重新读取文件，**直接发布不可变版本，不经过工作台审批**。请确认源文件和目标库无误，尤其是共享库。重复导入与当前版本完全相同的内容和元数据可复用版本；修改后重新发布，不要直接编辑库中的文件。

## 查找与导出

```sh
node scripts/document.mjs list ../workspace/library
node scripts/document.mjs export ../workspace/library brief REVISION HASH ./brief-copy.md
```

将 `REVISION`、`HASH` 换成发布结果或 `list` 中同一条记录的 `revision` 和完整 `hash`。这是包摘要，**不是**预检的 `textDigest`。列表有异常时检查 `errors`；`coverage.complete` 为 `false` 时退出码为 1。

导出先校验指定版本和摘要，不自动选择最新版。仅写出正文，不插入资产元数据。请使用资料库外已存在的父目录和一个新文件名；已有文件不会被覆盖。要修改后再发布，请编辑导出的副本，导入时再次传入所需的标题、描述和标签。
