# 商家维修流程切换至维修主线（repair-prototype）

> 状态：生效
> 生效：2026-11-25

## 变更

- 旧口径：商家相册作业进入 `packageMerchant/pages/album/flow/index`（服务相册节点流程，ServiceFlow 数据），节点驱动接车/检测/报价/施工/交车。
- 新口径：全部商家入口统一进入 `packageMerchant/pages/repair-prototype/overview`（维修主线，RepairOrder/Issue/Quote/Work 数据）；后续页面为 issue / quote / work / owner-progress / delivery。

## 影响

- 前端删除：`packageMerchant/pages/album/flow/`（index、doc-node、photo-node，含 index.test.js）与无引用的 `utils/service-flow-display.js`。
- 备份：原目录完整副本保存于 `backup/album-flow-v1/`，不入小程序编译（不在 app.json）。
- `app.json`：移除 `pages/album/flow/index`、`pages/album/flow/doc-node/index` 注册。
- 入口切换：
  - `utils/merchant-album-nav.js` 的 `MERCHANT_ALBUM_FLOW_PAGE` 指向新原型（工作台相册卡、相册列表等经此统一入口）。
  - `packageMerchant/pages/assistant/index.js`、`album/case-draft/index.js`、`tools/wechat-archive/index.js`、`desensitize/workbench/index.js`、`components/merchant-create-sheet/index.js` 的直跳路径改为新原型。
  - `packageMerchant/pages/workbench/index.js` 维修主线入口无 featured 相册时跳相册列表，避免空页。
  - `packageMerchant/pages/repair-prototype/overview.js` 缺 albumId 时提示「缺少相册信息」。
- 后端：`backend/src/services/notification.service.js` 的商家通知 `jumpPath`/`wechatPage` 改为新原型路径。
- 数据：**不做老数据迁移**。老相册首次进入新页面由后端 `ensureOrder` 自动创建空维修单，旧 ServiceFlow 节点历史不再在小程序展示。
- 后续补齐（另行开单）：AI 影像检查、灯光/随车物品/轮胎等完整入店留证、服务保障文案、公开案例/托管联动。

## 取代

- 旧 `album/flow` 页面的作业口径整体废止，以本单为准；`docs` 中描述该页操作流程的章节仅作历史参考，不得作为现行口径。
- 车主端流程与既有接口不变。

## 验证

- `node --check` 全部改动 JS；`app.json` JSON 解析通过。
- 全仓检索 `album/flow`、`doc-node` 无正式代码引用（仅备份与历史资料）。
- 微信开发者工具：工作台点相册卡进入新维修主线；通知进店跳转落新页面；无 featured 相册时入口跳相册列表。
