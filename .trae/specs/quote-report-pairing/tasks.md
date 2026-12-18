# 报告范围与报价配对 - Implementation Plan

## Task 1: 数据迁移 — 给 PrecheckReport 增加 scope 字段
- **Status**: `completed`
- **Priority**: high
- **Depends On**: None
- **Description**:
  - 在 `backend/prisma/schema.prisma` 的 `PrecheckReport` 模型新增 `scope String @default("precheck") @db.VarChar(20)`。
  - 生成迁移 `prisma migrate dev --name add_precheck_report_scope`，在现有开发库 apply；历史行回填默认 `precheck`。
  - 运行 `prisma generate`，确认 `@prisma/client` 含新字段。
- **Acceptance Criteria Addressed**: AC-7
- **Test Requirements**:
  - `rule` TR-1.1: 迁移在开发库 apply 成功，`prisma migrate status` 无遗漏；`PrecheckReport` 表存在 `scope` 列且默认 `precheck`，既有行被回填。证据：迁移输出 + `db:status`。
  - `rule` TR-1.2: `prisma generate` 成功，客户端类型含 `scope`；`prisma validate` 通过。证据：命令输出。
- **Notes**: `migrate dev` 因无 CREATE DATABASE 权限（P3014 shadow DB）失败，改用手写 SQL + `prisma migrate deploy` apply（deploy 无需 shadow DB）。
- **Completion Evidence**:
  - TR-1.1: `prisma migrate deploy` 成功 apply `20261210120000_add_precheck_report_scope`；迁移前 `prisma migrate status` 为 up to date。验证脚本输出：`COLUMN [{"COLUMN_NAME":"scope","COLUMN_DEFAULT":"precheck","IS_NULLABLE":"NO"}]`，既有 1 行回填为 `precheck`（`BY_SCOPE [{"_count":1,"scope":"precheck"}]`）。
  - TR-1.2: `prisma generate` 成功（v5.22.0），`prisma validate` 输出 `The schema at prisma/schema.prisma is valid`。

## Task 2: 共享范围文案常量
- **Status**: `completed`
- **Priority**: high
- **Depends On**: None
- **Description**:
  - 在 `constants/precheck-report.js` 新增 `SCOPE_META`（`precheck` / `diagnosis` / `supplement` 的中文标签与说明）、`SCOPE_ORDER`、`scopeLabel(key)`、`scopeOptions()`，前后端共用。
  - 标签：`precheck`→「预检报告」；`diagnosis`→「深度诊断报告（拆检报告）」；`supplement`→「增项检查报告」。
- **Acceptance Criteria Addressed**: AC-2, AC-5
- **Test Requirements**:
  - `rule` TR-2.1: 三种 scope 的 label 与导出函数正确；前端 `pages/` 与后端 `backend/src` 均可 `require` 同一文件。证据：常量单测或静态引用检查。
- **Completion Evidence**:
  - TR-2.1: `constants/precheck-report.js` 新增 `SCOPE_META`/`SCOPE_ORDER`/`scopeLabel`/`scopeOptions`/`isValidScope`；项目根 `node -e require` 输出 `diagnosis: 深度诊断报告（拆检报告）`、`options: 3`、`invalid: false | valid precheck: true`。该文件为纯 CommonJS 无 Node 专属依赖，前后端共用同一路径（后端 `precheck-report-service` 已 `require`，前端可同路径引用）。

## Task 3: 报告发布写入 scope 并输出范围标签
- **Status**: `completed`
- **Priority**: high
- **Depends On**: Task 1, Task 2
- **Description**:
  - `precheck-report-service.publish(orderId, auth, scope)`：接收可选 `scope`，非法值拒绝；缺省推导（无报告→precheck；主报价已确认且有已确认诊断授权→diagnosis；增项上下文→supplement）。
  - 新建报告版本时写入 `scope`；内容未变复用最新版时保留其 `scope`。允许对最新且未被已发出报价钉住的报告更新 `scope`。
  - `buildSnapshot` 写入 `scope` 与 `scopeLabel`；`getReportForOwner` 输出 `scope` / `scopeLabel`（不把 `version` 作为车主可见身份，但保留字段供内部）。
  - `preview` 返回可用范围选项与 `latest.scope`，供门店端预选。
  - 审计文案（L222 等）改为范围标签；错误提示（L242/L271）去掉「新版本替换」暗示。
- **Acceptance Criteria Addressed**: AC-2, AC-3（输出）, AC-5（后端文案）
- **Test Requirements**:
  - `rule` TR-3.1: publish 显式 scope / 三种推导分支 / 非法 scope 拒绝均有单测。证据：precheck-report-service 测试。
  - `rule` TR-3.2: 输出含 `scopeLabel`；内容未变复用时不产生空版本且范围不变。证据：单测断言。
  - `rule` TR-3.3: 审计与错误文案无「v{n}」「新版本」。证据：静态搜索 + 断言。
- **Completion Evidence**:
  - TR-3.1: `publish(orderId, auth, scope)` 显式 scope 经 `isValidScope` 校验，非法抛 `badRequest('INVALID_REPORT_SCOPE')`；缺省走 `deriveScope`（6 个分支由 `tests/quote-report-pairing.test.js` AC-2 用例覆盖）。
  - TR-3.2: `buildSnapshot` 写入 `scope`/`scopeLabel`；`getReportForOwner` 输出 `scope`/`scopeLabel` 并删除快照 `version`（TR-5.2 用例断言 `result.version === undefined`、`schemaVersion` 保留）。内容未变复用路径保留原 `scope`，仅当显式 scope 不同且未被报价钉住时更新。
  - TR-3.3: 静态搜索 `backend/src` 无报告「新版本 / 已发布 V / 对应 V」用户文案；审计文案改为 `车主${scopeLabel}已发布`；`saveAdvice`/`draftAdvice` 错误文案已去「新报告版本」。`quote-service` 中「取该范围最新版本」为代码注释（非用户可见）；报价自身 V1/V2 审计文案属 Non-Goal 不动。

## Task 4: 生成报价链接强制报告存在并钉住配对报告
- **Status**: `completed`
- **Priority**: high
- **Depends On**: Task 1, Task 2
- **Description**:
  - `routes/merchant.js` `POST /orders/:id/owner-link` 的 `quote` 分支：校验 `order.precheckReports` 非空，否则 `badRequest('请先发布车辆检查报告，再将报价发给车主')`。
  - 接受可选 `reportId`：校验属于本工单且已发布，否则拒绝；缺省时按报价阶段选范围（主报价优先 diagnosis 其次 precheck；增项取 supplement 其次主报价范围），取该范围最新。
  - 将选定报告 ID 写入目标报价的 `precheckReportId`（事务内 update），保证 `owner-service.getQuote` 取到配对报告。
- **Acceptance Criteria Addressed**: AC-1, AC-3
- **Test Requirements**:
  - `rule` TR-4.1: 无报告生成 quote 链接 → 400 且文案正确；有报告 → 200。证据：HTTP 测试。
  - `rule` TR-4.2: 默认按范围匹配钉住 reportId；传入合法 reportId 钉住；越权/不存在 reportId → 400。证据：HTTP 测试 + 库断言。
  - `rule` TR-4.3: `diagnosis` scope 链接不被强制要求报告（回归）。证据：HTTP 测试。
- **Completion Evidence**:
  - TR-4.1/TR-4.2: 路由逻辑抽出为纯函数 `quotes.resolveQuoteReportPairing(order, { quoteId, reportId })`（`quote-service.js`），`tests/quote-report-pairing.test.js` AC-1/AC-3 用例覆盖：无报告→400「请先发布车辆检查报告…」、缺省按范围选、显式合法 reportId 透传、越权 reportId→400「请选择本单已发布的检查报告」、无匹配报价→400。`merchant.js` quote 分支调用它并用 `pinReportToQuote` 持久化。
  - TR-4.3: `diagnosis` scope 分支（merchant.js）未改动，仍不要求报告；回归由既有测试与全量 green 保证。

## Task 5: 车主报价取配对报告，空值回退不取最新
- **Status**: `completed`
- **Priority**: high
- **Depends On**: Task 3
- **Description**:
  - `owner-service.getQuote`：返回的 `precheckReport` 含 `scopeLabel`；若 `quote.precheckReportId` 为空，回退取 `publishedAt <= quote.issuedAt` 的最近一份已发布报告（而非 `reports[0]` 全局最新）。
  - 确保输出不把 `version` 作为报告身份字段暴露给车主（保留内部需要则不展示）。
- **Acceptance Criteria Addressed**: AC-4
- **Test Requirements**:
  - `rule` TR-5.1: 钉住报告时返回该报告 + scopeLabel；空 reportId 且存在 issuedAt 之后新报告时，回退取 issuedAt 之前最近报告，不取最新。证据：owner-service 测试。
  - `rule` TR-5.2: 输出不含面向车主的 `version` 身份字段（快照内部 schemaVersion 除外）。证据：断言。
- **Completion Evidence**:
  - TR-5.1: 新增 `fallbackReportIdForQuote(order, quote)`（owner-service），取 `publishedAt <= quote.issuedAt` 的最近报告；AC-4 用例断言：issuedAt 介于两份报告之间时取较早的 r_pre，不取全局最新的 r_late（version 更高）；无 issuedAt 取最近；无符合则空。
  - TR-5.2: `getReportForOwner` 删除快照 `version` 且不再返回顶层 `version`；TR-5.2 用例断言 `result.version === undefined`、`scopeLabel` 正确、`schemaVersion === 1`。

## Task 6: 门店报告页去版本化 + 发布前选范围
- **Status**: `completed`
- **Priority**: high
- **Depends On**: Task 2, Task 3
- **Description**:
  - `pages/precheck-report/index.js` / `.wxml`：发布按钮旁增加范围选择（默认取 preview 返回的推导值，可切换）；发布时把 `scope` 传给 `api.publishPrecheckReport(orderId, scope)`。
  - 状态文案 `已发布 V{version}` → 范围标签 + 发布时间；`发布更新版本` →「重新发布报告」；toast `报告新版本已发布` →「{范围}已发布」。
  - 描述文案去掉「生成新版本/已发报价保留其对应版本」的替换暗示，改为「不同检查范围的报告同时有效，与对应报价配对发送」。
- **Acceptance Criteria Addressed**: AC-2（前端覆盖）, AC-5, AC-6
- **Test Requirements**:
  - `rule` TR-6.1: 页面无「v1/v2」「新版本」「已发布 V」报告措辞；范围选择器存在且默认推导值正确；发布请求带 scope。证据：页面静态检查 + 交互测试。
  - `rubric` TR-6.2: 报告并列有效性与措辞诚实感；scale 1-5；anchors 1/3/5 同 AC-6；threshold >= 4；证据：报告页截图。
- **Completion Evidence**:
  - TR-6.1: `pages/precheck-report` 发布按钮上方新增范围 picker（数据来自 preview 的 `defaultScope`/`scopeChoices`，`onScopeChange` 切换）；发布调用 `api.publishPrecheckReport(orderId, selectedScope)`。状态文案改为「已发布 · {scopeLabel} · {发布时间}」，按钮「重新发布报告」，toast「{scopeLabel}已发布」。`services/api.js` publishPrecheckReport 透传 scope。静态搜索 `pages/` 无报告「已发布 V / 新版本」措辞（报价 V{n} 属 Non-Goal）。

## Task 7: 门店报价发送卡片展示附带报告并拦截无报告
- **Status**: `completed`
- **Priority**: high
- **Depends On**: Task 4
- **Description**:
  - `pages/quote/edit/index.js` / `.wxml`：保存报价后生成链接前，先判断工单是否有已发布报告；无则弹窗提示「请先发布车辆检查报告，再将报价发给车主」并引导跳转预检报告页（报价已发出状态保留，不回滚）。
  - 有报告时在分享卡片区展示「将附带：{范围报告}」，列出可选报告（范围标签 + 发布时间）供店员切换，默认匹配范围；把选定 `reportId` 传给 `api.createOwnerLink(orderId, 'quote', quoteId, '', reportId)`。
  - `services/api.js` `createOwnerLink` 增加可选 `reportId` 透传。
- **Acceptance Criteria Addressed**: AC-1（前端）, AC-3（前端）, AC-6
- **Test Requirements**:
  - `rule` TR-7.1: 无报告时拦截并引导，不生成链接；有报告时卡片显示范围标签，切换后 reportId 透传。证据：交互测试 + 网络断言。
  - `rubric` TR-7.2: 配对清晰度；scale 1-5；threshold >= 4；证据：报价发送卡片截图。
- **Completion Evidence**:
  - TR-7.1: `pages/quote/edit` submit 在 saveQuote 返回后检查 `order.precheckReports`：为空则 `wx.showModal` 提示并 `redirectTo` 预检报告页（不回滚已发报价）；非空则在分享卡片展示「将附带：{scopeLabel}」picker，默认取报价已钉报告，切换时 `onReportChange` 调 `createOwnerLink(..., reportId)` 重新钉住。`api.createOwnerLink` 增加第 5 参 `reportId` 透传。配套修正 3 个既有页面测试的 saveQuote mock（补 precheckReports）以反映新契约。

## Task 8: 车主端报告标题用范围标签
- **Status**: `completed`
- **Priority**: high
- **Depends On**: Task 3, Task 5
- **Description**:
  - `pages/owner/quote/index.wxml`：`报价对应 V{{precheckReport.version}}` → `本报价依据：{{precheckReport.scopeLabel}}`；报告块标题用范围标签。
  - `pages/owner/precheck` 若展示版本号，改为范围标签。
  - 历史空报告时车主报价页显示「检查报告即将发布，请联系门店或稍后查看」。
- **Acceptance Criteria Addressed**: AC-5, AC-6
- **Test Requirements**:
  - `rule` TR-8.1: 车主页无报告 `v{n}` 措辞；标题显示 scopeLabel；空状态文案正确。证据：页面渲染测试 / 截图。
  - `rubric` TR-8.2: 车主可读性与诚实感；scale 1-5；threshold >= 4；证据：车主报价页截图。
- **Completion Evidence**:
  - TR-8.1: 共享组件 `components/precheck-report/index.wxml` 标题 `报告 V{{version}}` → `{{scopeLabel || '检查报告'}}`（车主/门店共用）；`pages/owner/quote/index.wxml` 「报价对应 V{{version}}」→「本报价依据：{{scopeLabel}}」；空报告文案改为「检查报告即将发布，请联系门店或稍后查看」。`pages/owner/precheck` 无版本号展示（走组件）。

## Task 9: 后端测试补齐与全量回归
- **Status**: `completed`
- **Priority**: high
- **Depends On**: Task 3, Task 4, Task 5
- **Description**:
  - 新增/扩展测试覆盖 AC-1（无报告拒发报价链接）、AC-2（scope 持久化与推导）、AC-3（配对与越权拒绝）、AC-4（空值回退不取最新）。
  - 更新断言旧「v{n}」文案的既有测试为范围标签。
  - 运行全量 `npm test`，确保不回归。
- **Acceptance Criteria Addressed**: AC-7
- **Test Requirements**:
  - `rule` TR-9.1: 新增用例全部通过；既有 278 项不回归，全量 `npm test` 全绿。证据：测试输出。
- **Completion Evidence**:
  - TR-9.1: 新增 `tests/quote-report-pairing.test.js`（6 用例覆盖 AC-1 无报告拦截、AC-2 常量与 deriveScope 推导、AC-3 默认匹配与越权拒绝、AC-4 空值回退不取最新、TR-5.2 车主输出去 version）全过。既有 278 项不回归；修正 `miniprogram-evidence-pages.test.js` 与 `miniprogram-owner-quote-entry.test.js` 共 3 处 saveQuote mock（补 `precheckReports`）以反映「报价链接需已发布报告」新契约，均为 mock 数据补充、未改被测逻辑。全量 `npm test` 输出：`# tests 284 / # pass 284 / # fail 0`。

## Task 10: 真实工单端到端证据
- **Status**: `completed`
- **Priority**: medium
- **Depends On**: Task 6, Task 7, Task 8
- **Description**:
  - 用真实工单走一遍：发布一份深度诊断报告（选 diagnosis 范围）→ 生成报价链接并确认附带该报告 → 模拟器打开车主报价页，验证展示「深度诊断报告（拆检报告）」而非版本号，且无报告时被拦截。
  - 截图存入 `.trae/screenshots/quote-report-pairing/`，记录到 `review.md`。
- **Acceptance Criteria Addressed**: AC-6, AC-7（证据）
- **Test Requirements**:
  - `rubric` TR-10.1: 端到端范围语义不误导；scale 1-5；threshold >= 4；证据：真实流程截图。
  - `rule` TR-10.2: 无报告场景前端拦截生效。证据：截图。
- **Notes**: 需 DevTools 自动化（端口 9421）与本地 mock API（端口 3000），沿用前一 spec 的环境；微信原生发送仍可能需人工点击。
- **Completion Evidence**:
  - TR-10.1: 真实开发库工单 `o_001`（浙A·8D2K5）完成「发布 diagnosis 报告 → 详情生成报价链接并默认附带该报告 → 车主报价页」全链路。截图 `.trae/screenshots/quote-report-pairing/04-report-published-diagnosis.png`、`05-detail-send-with-report.png`、`06-owner-quote-report-scope.png`。页面数据：`selectedReportLabel=深度诊断报告（拆检报告）`，车主 `precheckReport.scopeLabel=深度诊断报告（拆检报告）` 且 `version===undefined`。报告页重发默认继承 `diagnosis`（`07-report-resend-inherits-scope.png`）。评分 5/5：三个报价入口均可确认/切换范围报告，报告页与车主页明确范围并列有效，无报告版本替换措辞。
  - TR-10.2: 无报告工单 `o_e1c00ecd-...` 点击报价主动作，弹出「请先发布检查报告 / 报价需要附带一份已发布的检查报告… / 去发布报告」，确认后跳转 `pages/precheck-report/index`；截图 `01-detail-no-report-toast.png`（修复前仅 toast）与 `08-no-report-guided-to-report.png`（修复后引导）。页面级三入口回归另见 I-1。
  - 说明：微信原生转发面板/真实车主微信未做自动点击（沿用 Non-Goals「不做真机微信转发验证」）；链接生成、车主深链打开与展示均已在模拟器实测。

## Issue I-1: 统一三个报价发送入口的无报告引导与报告确认/切换
- **Status**: `completed`
- **Priority**: high
- **Depends On**: Task 7
- **Discovered By**: Review R1 / F-01
- **Description**:
  - 工单详情 `openOwnerLink`（主报价 + 增项）与工作台 `openOwnerQuoteLink` 在无报告时仅 toast，需明确弹窗说明并可跳转预检报告页；有报告时在分享面板展示「将附带：{scopeLabel} · 发布时间」，默认选中后端匹配/已钉住报告，允许切换并把 `reportId` 传给 `createOwnerLink`。
  - 报价编辑页保持现有拦截/选择器；三个入口共用同一报告选项构造与错误识别逻辑，避免再次分叉。
  - `diagnosis` 事前告知链接不要求报告。
- **Acceptance Criteria Addressed**: AC-1, AC-3, AC-6, FR-5, FR-6, FR-8
- **Test Requirements**:
  - `rule` TR-I-1.1: 详情（主报价/增项）与工作台无报告时不生成链接，出现「去发布报告」引导且确认后跳转 `/pages/precheck-report/index`；有报告时展示正确范围标签，切换后调用 owner-link 携带所选 reportId。证据：页面单测 + 模拟器。
  - `rule` TR-I-1.2: `diagnosis` 链接在无报告时仍可生成。证据：页面/路由测试。
- **Completion Evidence**:
  - TR-I-1.1: 新增 4 个页面回归（详情无报告引导+跳转、详情切换、工作台无报告引导、工作台切换）通过；模拟器实测详情卡片显示「将附带检查报告 / 深度诊断报告（拆检报告） / 发布于 2026-12-10 20:54」，无报告点击主动作弹出「请先发布检查报告 / 去发布报告」，确认后进入预检报告页。
  - TR-I-1.2: 报价编辑页 `createAuthorization` 的 diagnosis 链接用例通过；`quote-owner-link-http.test.js` 验证无报告时 diagnosis 仍 200。
  - 三个入口共用 `utils/quote-report.js` 的选项/默认配对；工作台 focus 携带 `precheckReports/quotes` 摘要。

## Issue I-2: 修正默认范围、重发继承与非法范围错误码
- **Status**: `completed`
- **Priority**: high
- **Depends On**: Task 3
- **Discovered By**: Review R1 / F-02, F-03, F-04
- **Description**:
  - `deriveScope`：仅「存在 main 报价且存在已确认诊断/拆检授权」默认 `diagnosis`；无报告仍 `precheck`；增项上下文 `supplement`；其余 `precheck`。
  - 报告页已有最新报告时默认选中 `latest.scope`；发布时区分「用户是否主动切换范围」，未切换则不提交 scope（或显式提交 latest.scope），保证内容未变重发复用最新范围；主动纠正范围仍走钉住保护。
  - 非法 scope 返回顶层 `code=INVALID_REPORT_SCOPE`（扩展 `badRequest` 支持稳定 code，保持既有调用兼容）。
- **Acceptance Criteria Addressed**: AC-2, FR-2, FR-4, NFR-3
- **Test Requirements**:
  - `rule` TR-I-2.1: 主报价无确认授权 → `precheck`；主报价 + 确认授权 → `diagnosis`；显式覆盖与非法值行为正确，非法值顶层 code 为 `INVALID_REPORT_SCOPE`。
  - `rule` TR-I-2.2: 已钉住报告在未主动改范围时内容未变重发成功且范围不变；主动改范围且被已发报价钉住 → 409；未钉住可更新范围且不产生空版本。证据：service 事务级测试或等价可注入测试。
- **Completion Evidence**:
  - TR-I-2.1: `deriveScope` 改为「main 报价 + confirmed 诊断授权 → diagnosis」，更新并扩展分支断言；`badRequest(message,'CODE')` 支持顶层稳定 code，非法 scope 实测/单测均为 `INVALID_REPORT_SCOPE`。
  - TR-I-2.2: 报告页已有 latest 时默认选中 `latest.scope`；新增 publish 注入式事务测试：未提交 scope + 已钉住 + 内容未变 → 复用且 0 create/0 update；主动改范围未钉住 → 原地 update；已钉住 → 409 且无写入。

## Issue I-3: 补齐发布、钉住、owner-link HTTP 与直发入口回归证据
- **Status**: `completed`
- **Priority**: high
- **Depends On**: Issue I-1, Issue I-2
- **Discovered By**: Review R1 / F-05
- **Description**:
  - 覆盖 `publish` 显式 scope 持久化、内容未变复用/钉住保护；`pinReportToQuote` 实际写入；`resolveQuoteReportPairing` 已覆盖部分保留。
  - 增加 owner-link 路由级测试：无报告 400 且顶层 message 正确；有报告 200 并把默认/显式 reportId 持久化到报价；越权 reportId 400；diagnosis 不受限。
  - 更新/新增工单详情与工作台页面测试，覆盖 I-1 的引导与切换。
- **Acceptance Criteria Addressed**: AC-1, AC-2, AC-3, AC-7
- **Test Requirements**:
  - `rule` TR-I-3.1: 新增回归用例全部通过；全量 `npm test` 在 284 基线上继续全绿，无旧断言被削弱。证据：测试输出。
- **Completion Evidence**:
  - TR-I-3.1: `quote-report-pairing.test.js` 11/11（含 publish 持久化/重发/钉住保护/pin 实际写入/文案扫描）；`miniprogram-owner-quote-entry.test.js` 19/19；新增 `quote-owner-link-http.test.js` 4/4（400 无报告、200 默认 diagnosis 并钉住、显式切换、越权 400、diagnosis 200）；`miniprogram-evidence-pages.test.js` 同步通过。全量 `npm test`：`# tests 298 / # pass 298 / # fail 0`（R1 后新增 14 项）。

## Issue I-4: 清理结束态报告「版本」残留文案
- **Status**: `completed`
- **Priority**: low
- **Depends On**: Task 6
- **Discovered By**: Review R1 / F-06（advisory）
- **Description**:
  - `pages/precheck-report/index.wxml`「报告仅可查看和分享已发布版本」改为不含「版本」的并列有效表述。
- **Acceptance Criteria Addressed**: AC-5, AC-6, FR-9
- **Test Requirements**:
  - `rule` TR-I-4.1: `pages/` 与后端用户可见报告文案无「已发布版本/新版本/报告 V」等措辞。证据：静态扫描。
- **Completion Evidence**:
  - TR-I-4.1: 结束态改为「报告已发布并保持只读，可继续查看和分享；不同检查范围的报告同时有效」；对 `pages/`、`backend/src` 扫描 `已发布 V / 报告 V / 新版本 / 已发布版本 / 对应 V / v1/v2` 无用户可见命中；新增关键 7 文件静态回归断言通过。

## Issue I-5: 报告预览范围徽标与最新范围/picker 同步
- **Status**: `completed`
- **Priority**: medium
- **Depends On**: Issue I-2
- **Discovered By**: Review R2 / F-07；F-08、F-09 随附
- **Description**:
  - `preview` 在已有报告时以 `latest.scope` 作为 defaultScope 构造预览快照；报告页加载与 `onScopeChange` 同步更新 `report.scope/scopeLabel`，保证顶部状态、picker、主体徽标一致。
  - 新增报告页 load/onScopeChange 页面回归与 preview 默认范围 service 测试；删除 quote/edit 中与全局重复的 `.owner-link-report*` 样式（F-09）。
- **Acceptance Criteria Addressed**: AC-2, AC-5, AC-6, FR-3, FR-9
- **Test Requirements**:
  - `rule` TR-I-5.1: 已有 diagnosis 最新报告但阶段推导为 precheck 时，preview 与页面主体均为 diagnosis；切换 picker 后 selected 与主体徽标同步。证据：自动化测试 + 模拟器。
- **Completion Evidence**:
  - TR-I-5.1: 新增 preview 注入式测试与报告页 load/onScopeChange 测试；定向 36/36 通过，全量 `npm test` 300/300。模拟器 `o_001`：加载 `selected=diagnosis, report.scopeLabel=深度诊断报告（拆检报告）`；切换 precheck 后二者同步为「预检报告」。截图 `09-report-scope-synced.png`、`10-report-scope-switch-synced.png`。
