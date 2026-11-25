# 维修检测清单 v1（按车主诉求出检查项）

> 状态：生效
> 生效：2026-11-25

## 变更

- 旧口径：接车保存后进入检测阶段，只有「+ 记录检测发现」入口，检查什么完全靠店员经验；车主诉求只是展示文本，不参与检测。
- 新口径：新增检测清单 v1。接车诉求 → 关键词归类（多类命中全部合并）→ 出对应类别检查项清单；关键词未命中且 AI 可用时由模型**在既有类别里选**，仍无结果回落通用全车检查。检查项由知识库固定提供，模型不允许自造检查项。每项记录「正常 / 建议关注 / 需处理」+ 备注 + 照片（≤3），异常项可一键转「检测发现」。

## 影响

- 常量：新增 `constants/repair-inspection.js`（10 类诉求 + 通用模板 + 判定/来源枚举，前后端共用）。
- 后端：新增 `backend/src/utils/repair-inspection-rules.js`（纯函数归类/合并/AI 输出校验）、`backend/src/services/repair-inspection.service.js`（编排关键词 → AI 兜底 → 回落）；`backend/src/routes/merchant-repair.js` 注册路由。
- 接口：`GET /merchant/service-albums/:albumId/repair/inspection?ownerRequest=` → `{categoryKeys, categories, matchedBy, matchedKeywords, sourceText, items:[{key,label,hint,categoryKey,result,note,photos}], generatedAt}`。生成不落库。
- 存储：清单与逐项判定保存在 `repair_orders.initialState_json.inspection`，经现有 `PUT /repair/order` 的 `initialState` 整体写入，无新增迁移。
- 前端：`services/merchant-repair.js` 新增 `fetchRepairInspection`；`packageMerchant/pages/repair-prototype/overview.*` 新增检测清单卡（生成、逐项判定、备注、照片、保存、重新生成、转检测发现）；`issue.js` 支持 `mode=create` 时从 query 预填问题名称与检查情况。
- AI 门禁：AI 兜底复用维修主线 AI 能力判定（总闸 + 套餐 + 模型 key），不满足条件直接回落通用模板，不报错。
- 不改变：接车字段、问题/报价/施工/交车既有流程与状态机；不自动创建问题，异常项仍需店员确认「转检测发现」。

## 取代

无。本文是检测清单 v1 的唯一口径；此前对话中的清单设计草案作废。

## 验证

- `node scripts/test-repair-inspection.cjs` —— 11/11 通过（单类命中、多类合并去重、未命中回落、AI 白名单与截断、清单结构、知识库 key 唯一）。
- `node scripts/check-docs.js`。
- 微信开发者工具：接车填写「刹车有异响，开快了还抖」保存 → 生成清单应同时含刹车/异响/抖动检查项；逐项判定并保存后刷新不丢；异常项「转检测发现」预填问题名称。
