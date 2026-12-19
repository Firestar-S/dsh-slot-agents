# 发布 Slot Agents

## 准备候选包

在干净的源码副本中操作。同步 `package.json`、`package-lock.json`、`src/runtime/module-runtime.js`、README 安装示例和 `CHANGELOG.md`，将待发布标记换成实际发布日期，提交候选代码。确认版本及 `v版本号` 标签未被占用。首次公开仓库前另查 Git 历史中的凭据和个人数据。仓库地址确定后，在 `package.json` 填入 `repository`、`homepage` 和 `bugs`。

以下命令使用同一 Bash 会话，任一步失败都应停止：

```bash
npm ci
npm run build
git diff --exit-code HEAD -- dist/client.js
npm run verify
version=$(node -p "require('./package.json').version")
out=$(mktemp -d)
npm pack --pack-destination "$out"
pkg="$out/dsh-slot-agents-$version.tgz"
tar -tzf "$pkg"
sha256sum "$pkg"
```

核对 Host 入口、前端产物、补丁、图标、语言文件和示例齐全；逐项检查 `library/`，排除私人模块、任务记录、密钥和日志。工作树有意外变更时不要发布。

## 验收

选用未使用过的 profile 名和空工作区，备份已有测试数据。不要用链接源码代替压缩包。

```bash
dsh plugin --profile slot-agents-qa add "$pkg"
```

用该 profile 启动 DSH Web，按 [README](README.md) 试用，记录系统、Node、DSH、包版本及结果。真实模型会产生费用，仅用无敏感信息的小任务。

- 插件可启用，工作台可打开，空资料库能新建团队。
- 同一模块的两个实例不串上下文；分别验证拒绝和批准，检查审阅记录与交付结果。
- 完成并归档任务，重启后重新打开会话并继续一轮，确认历史可读、无恢复错误。
- 禁用插件后普通会话仍可用。有旧版时，在数据副本上另测升级与恢复。

## 发布和回退

只分发验收过的同一份压缩包。可直接交付并附校验值；如需公开 npm 发布，先确认账号、包名权限、双因素认证和公开范围。以下为稳定版示例，预发布改用 `--tag beta`。

```bash
export npm_config_registry=https://registry.npmjs.org/
npm whoami
npm publish "$pkg" --access public --dry-run
# 人工确认后才执行：
npm publish "$pkg" --access public --tag latest
npm view "dsh-slot-agents@$version" version dist.integrity
```

给对应提交打 `v版本号` 标签，记录提交、校验值和验收结果。再用新 profile 按精确 npm 版本复测。若有公开仓库，可附上压缩包和变更说明。

发生回归时先禁用问题版本，停止写入并备份 profile 和工作区。在独立 profile 安装已验证的旧包，使用升级前的数据副本验收，勿让旧版直接写入新版数据。无可用旧版时保持禁用。若 npm 上已有可用旧版，可将 `latest` 指回它，并标记问题版本（不会自动降级已安装用户）：

```bash
npm dist-tag add "dsh-slot-agents@${GOOD_VERSION:?请设置已验证版本}" latest
npm deprecate "dsh-slot-agents@${BAD_VERSION:?请设置问题版本}" '此版本存在回归，请查看发布说明'
```

公布受影响范围和恢复步骤，修复后递增版本重新验收，不覆盖旧标签。
