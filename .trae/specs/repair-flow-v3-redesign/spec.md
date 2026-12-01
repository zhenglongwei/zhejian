# 维修主线 v3 全端重做（方案 C）

> 状态：进行中（2026-12-01 启动）
> 依据：`.trae/prototypes/repair-flow-v3.html`、`styles/tokens.wxss`、`docs/changes/20261201-设计令牌切换维修主线v3视觉.md`

## 目标

用 v3 流程与视觉重做整个小程序前端；后端在既有 `repair-order` 领域上扩展，不重写报价版本、施工、返工等已验证逻辑。

- 流程真源：`.trae/prototypes/repair-flow-v3.html`（10 节点 + 6b 复原分支，门店端/车主端双视角）
- 视觉真源：`styles/tokens.wxss`（已切 v3）；禁止在页面写裸色值
- 业务口径：JT/T 816—2021 的环车交接、竣工检验与合格证、四分项结算、质保告知、旧件交付、回访；每个节点产出可验证证据

## 架构决策

1. **新起流程页面，旧 `repair-prototype` 不再加功能。** 新目录 `packageMerchant/pages/repair-flow/`，旧页面保留至新流程验收后退役。
2. **节点由状态机推出，不再固定四节点。** `flow-machine.js` 输入工单视图，输出当前节点、可走路径（含诊断授权条件分支、6b 复原分支）、各节点证据清单。
3. **后端渐进扩展。** 复用 `services/merchant-repair.js` 与 `backend/src/services/repair-order.service.js`；新增字段/节点走 Prisma 迁移。后端改动一律本地 → git push → 服务器部署。
4. **按垂直切片交付。** 每片含页面 + 接口 + 变更单 + 实测，不做"先铺满页面再接数据"。
5. **车主端独立页面**，不再由店员代点"已获授权"；车主确认、剔除、签字均留痕。

## 页面拆分（商家端）

| 节点 | 页面/区块 | 后端缺口 |
| --- | --- | --- |
| 1 接车·环车检查 | 车辆信息、环车照片、随车物品、里程油量、进厂交接单双方确认 | intake 扩交接单结构与确认记录 |
| 2 问诊 | 故障描述、初步判断、简单/复杂分流 | 问诊与初判字段 |
| 3 诊断授权（条件） | 三种触发场景、诊断费与抵扣规则、授权记录 | authorization 报价与拆检解锁闸门 |
| 4 拆检 | 检测项、故障件照、实测值 | 复用 issue/照片，补实测值 |
| 5 报价单 | 整单确认默认、逐项剔除、委托书、配件属性、费用四分项 | 报价行配件属性、整单确认聚合、委托书 |
| 6 可行性判断·6b 复原 | 三问结论、未施工清单、复原记录、风险告知书 | 可行性结论、复原记录、风险告知 |
| 7 派工施工 | 派工单、留证 6 类标准、增项、返修 | 派工字段、留证分类；增项复用 addon |
| 8 竣工检验 | 检验项、路试、出厂合格证 | 检验与合格证模型 |
| 9 结算清单 | 材料/工时/加工/诊断四分项、门店直收声明、发票 | 结算模型，金额按已完工 |
| 10 交车·回访 | 验收签字、质保期、旧件交付、未施工清单签收、3 日回访 | 验收、质保、旧件、回访 |

车主端镜像：确认/剔除/签字/进度/报告，只读自己的工单。

## 批次

见 `tasks.md`。每批验收通过再进下一批；旧流程入口在新主线验收后切换。

## 不做

- `admin-web` 视觉重做（另按 web 规范）
- H5 公开内容站令牌（`h5/shared/tokens.css` 独立）
- 历史工单数据迁移（新流程只接新开工单；旧单仍走旧页面只读）
- 平台代收代付（结算只记录，门店直收）

## 风险

- 后端缺口集中在 6/8/9/10 节点，是工作量大头；未逐表核对 Prisma schema，接口拆分以 schema 为准。
- token 已全局切换，旧页面在过渡期会出现新旧视觉混杂，属预期。
- 是否已有真实门店工单在跑未确认；若有，切换需灰度。

## P3 报价单（决策已定）

### 决定的取舍

1. **整单一张报价单**：`RepairQuote.issueId = null`，一张单聚合多检测项；行用 `sourceIssueId` 关联检测项。`buildQuoteLineData` 在报价无 `issueId` 时把 `line.issueId` 回退为 `sourceIssueId`，保证 `confirmQuote` 生成施工项仍带问题归属。
2. **车主远程确认**：延续 P2 先例。新增车主页确认/剔除/勾选《维修委托书》，`confirmedBy = owner`；门店端只发报价与查看结果。
3. **加工费为报价单级**：与原型一致，`RepairQuote.processingFee` 单值；材料/工时仍按行 `partFee/laborFee` 聚合。四分项 = 项目小计（材料+工时）+ 加工费 − 诊断费抵扣。
4. **配件属性**：`RepairQuoteLine.partType` 存中文标签，取值复用 `constants/part-type.js`，P3 暴露原厂件/副厂件/修复件三档；`partBrand` 保留为品牌文本。
5. **委托书为取证字段**：`RepairQuote.entrustConfirmed/entrustConfirmedAt`；车主渠道确认时后端强制为 true。

### 后端

- `backend/prisma/schema.prisma` + 迁移 `backend/prisma/migrations/20261202110000_repair_quote_p3/migration.sql`
  - `RepairQuote`：`processingFee Int @default(0) @map("processing_fee")`、`entrustConfirmed Boolean @default(false) @map("entrust_confirmed")`、`entrustConfirmedAt DateTime? @map("entrust_confirmed_at")`
  - `RepairQuoteLine`：`partType String @default("") @map("part_type")`
- `constants/repair-order.js`
  - `REPAIR_QUOTE_PART_TYPE`（原厂件/副厂件/修复件）、`REPAIR_QUOTE_PART_TYPE_OPTIONS`、`REPAIR_ENTRUST_COPY`、`QUOTE_LINE_DECISION_LABEL`
- `backend/src/services/repair-order.service.js`
  - `buildQuoteLineData`：写 `partType`；`issueId || sourceIssueId || null`
  - `createQuote`：持久化 `processingFee`（0–1e8 非负整数）
  - `updateQuoteDraft`：允许改 `processingFee`
  - `confirmQuote`：`channel === 'owner'` 且未 `entrustConfirmed` 时 400；首次确认写入委托书字段
  - `getRepairView`：quote 增加 `processingFee/processingFeeText/entrustConfirmed/entrustConfirmedAt`；line 增加 `partType`
  - 新增 `getOwnerQuote(albumId, userId)`：断言车主，取最新 `formal` 且 `issued|confirmed` 报价，返回报价、检测项实测与照片、诊断费抵扣信息、委托书文案
  - 新增 `confirmOwnerQuote(albumId, input, opts)`：断言车主与 `entrustConfirmed`，调用 `confirmQuote(channel=owner)`
- `backend/src/routes/user-service-albums.js`
  - `GET /service-albums/:albumId/repair-quote` → `getOwnerQuote`
  - `POST /service-albums/:albumId/repair-quote/confirm` → `confirmOwnerQuote`
- `backend/src/services/repair-quote.service.test.js`：补加工费计入金额、出厂级行归属、委托书必填、诊断费抵扣用例

### 商家端

- 新增 `packageMerchant/pages/repair-flow/quote/`（js/wxml/wxss/json），注册到 `app.json` merchant 分包
  - 待报价列表 = 检测项中未被当前报价行覆盖者；无报价时按检测项预填草稿
  - 草稿行：名称、来源检测项、配件属性、品牌、材料费、工时费、免费；报价单级加工费
  - 实时合计：项目小计 / 加工费 / 诊断费抵扣 / 整单
  - 操作：保存草稿、发车主确认、作废草稿、重新报价（新版本 `baseVersionId + originLineId`）
- `packageMerchant/pages/repair-flow/index.wxml/js`：报价节点加摘要卡与「进入报价」入口；`flow-machine.js` 的 `evidenceStatesOf` 增补报价四项证据判定

### 车主端

- 新增 `pages/album/quote-confirm/`（js/wxml/wxss/json），注册到 `app.json` 主包
  - 默认整单同意、逐项「不做」剔除；勾选《维修委托书》后才可提交
  - 展示检测项、实测值、故障件照片；实时重算整单
- `pages/album/detail/index.js/wxml`：相册详情新增「报价待确认」卡片，跳转车主确认页

### 文档

- 新增 `docs/changes/20261202-报价单整单确认与四分项.md`：整单报价、加工费、配件属性、委托书必填、车主远程确认

### 验证

- `cd backend && node --test src/services/repair-quote.service.test.js`
- `cd backend && npx prisma validate`
- 预发实测：建临时工单 → 拆检 → 创建整单草稿（含两检测项、加工费、配件属性）→ 发出 → 车主页默认同意/剔除一项 → 未勾选委托书被拒 → 勾选确认 → 施工项按来源生成、诊断费抵扣、报价/委托书落库 → 旧接口保护；清理临时相册与媒体

### 不做

- 结算页四分项列示与发票（P7）
- 逐行加工费（当前只做报价单级）
- 门店代确认入口
