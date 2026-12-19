# 参与贡献

先阅读 [使用说明](README.md) 和 [开发文档](docs/README.md)。安全问题请按 [安全报告说明](SECURITY.md) 处理，不要放进公开补丁或讨论。

使用符合 `package.json` 要求的 Node.js，在源码根目录运行：

```bash
npm ci
npm test
```

每次改动集中解决一个问题。修复缺陷时添加回归测试，使用虚构数据。修改工作台源码后运行 `npm run build`，同时提交更新后的 `dist/client.js`，不要手改产物。改变用户行为或数据格式时补充说明、兼容边界和迁移步骤。

提交前运行 `npm run verify` 和 `git diff --check`，检查 `git status --short`，排除凭据、私人资料库、任务记录和日志。涉及 Host、会话恢复或工作台时，按 [发布验收](RELEASING.md) 做针对性实测。

提交说明包含动机、复现步骤、改动范围、验证环境、结果及未验证项。有协作仓库时可提交合并请求；否则在本地提交后用 `git format-patch -1 --stdout > ../slot-agents.patch` 导出最近一次提交，检查作者邮箱和补丁内容后再通过双方约定的方式分享。
