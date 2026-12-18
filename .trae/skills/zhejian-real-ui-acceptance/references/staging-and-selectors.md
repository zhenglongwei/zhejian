# 预发验收与定位速查

## 环境

- SSH 别名：`zhejian`。
- 预发发布目录：`/var/www/zhejian-m0-staging/releases/20261216013000`。
- PM2：`zhejian-api-m0-staging`，端口 3102。
- 环境变量：`/var/www/zhejian-m0-staging/shared/.env`。
- 测试店：`s_db4a7275-5b76-4868-97f1-1994e431ace0`，名称 `自动化测试专属店-2026-12-12`。
- 公开 API 前缀：`https://staging.zhejian.simplewin.cn/m0-api/api/v1`。
- 远程脚本通过标准输入执行，先去除 Windows 回车：

```powershell
$script = $script -replace "`r", ""
$script | ssh zhejian "tr -d '\r' | bash -s"
```

## 发布字段或迁移

在发布目录的 `backend` 中依次执行：

1. 加载共享环境变量并运行 `npx prisma migrate deploy --schema prisma/schema.prisma`。
2. 运行 `npx prisma generate --schema prisma/schema.prisma`。
3. 运行 `pm2 restart zhejian-api-m0-staging --update-env`。
4. 检查 PM2 在线状态，并请求公开案例接口确认 HTTP 200。

不能跳过重新生成 Prisma Client，否则新字段可能出现 `Unknown argument`。不要把发布目录或密钥复制到项目测试报告。

## 证据目录

默认位于：

```text
%TEMP%\zhejian-e2e-evidence\<TEST_RUN_ID>\
```

通常包含：

- `journey-context.json`：测试工单、报价、案例和阶段；同时保存失败时的页面快照。
- `run-state.json`：点击、输入、断言和异常记录。
- `*.png`：关键页面与失败截图。

读取上下文是为了断点续跑；继续前仍要核对真实服务端状态。不要把车主链接、token 或个人信息写入公开报告。

## 常见定位问题

- 内层 `wx:for` 默认复用 `index`，会覆盖外层报价项目下标。给内层声明独立的 `wx:for-index`，并确认 `data-index` 属于正确层级。
- 文本匹配可能点到包含整块卡片的父容器。优先使用 ID 或稳定的 `data-value`，并限定到当前卡片。
- 未举升时，制动片/盘等底盘项目不能记正常或异常；先按真实操作打开“车辆已举升”。
- 路试里程大于 0 时必须同时勾选“已实际路试”；未路试则里程填 0 并如实写原因。
- 竣工项、清洁项、路试项重复点击会切换状态；断点重跑前先读勾选值。
- 交车分组使用 `activeGroup`，隐藏分组内的元素不能点击；先展开目标分组。
- 交车报告只要求必要段落确认，可选段落不要为了脚本顺利而任意补写或公开。
- `miniprogram-automator` 的元素对象不一定有 `$eval`；文本可通过 `element.text()` 或 `RealFlow.inspect()` 获取。

## 非幂等边界

- 报价：已确认不可覆盖；待确认报价重新编辑会作废旧版本。
- 结算：重试前确认 `settlement.status`，不能再次收款。
- 交车：重试前确认 `deliveredAt`、交付报告和案例草稿是否已生成。
- 案例：交车事务回滚时不能留下部分案例；成功后复用现有 `caseId`，不要重复交车生成第二个案例。
- 公开案例：验收草稿保持草稿，不执行检测、确认公开、发布或撤回，除非另有明确任务。
