# 报告范围与报价配对 - Independent Review

- [x] CP-R1: 无报告不能生成报价车主链接
  - **Type**: `rule`
  - **Covers**: AC-1, FR-5, FR-8
  - **Evidence**: R3 独立确认：后端 `REPORT_REQUIRED_FOR_QUOTE` 400；报价编辑、工单详情（主/增项）、工作台三入口均有「去发布报告」弹窗与跳转；HTTP 400/diagnosis 200 与页面回归通过；模拟器截图 `08-no-report-guided-to-report.png`。

- [x] CP-R2: 报告范围正确持久化与默认推导，非法范围被拒
  - **Type**: `rule`
  - **Covers**: AC-2, FR-1, FR-2, FR-3, FR-4
  - **Evidence**: R3 确认 deriveScope 分支正确；publish 显式 scope 持久化、非法 scope 顶层 `INVALID_REPORT_SCOPE`、内容未变复用、未钉住可改、已钉住 409 均有事务级测试；preview 已有报告继承 latest.scope，并有 service + 页面回归。

- [x] CP-R3: 报价链接附带并钉住匹配范围报告，越权 reportId 拒绝
  - **Type**: `rule`
  - **Covers**: AC-3, FR-6
  - **Evidence**: 共用 `utils/quote-report.js`：已钉报告优先，主报价 diagnosis→precheck，增项 supplement→主报价已钉范围；HTTP 测试覆盖默认 diagnosis、显式切换、越权 400，`pinReportToQuote` 实际 update 有断言；R2/R3 独立通过。

- [x] CP-R4: 车主查看报价拿到配对报告与范围标签；空值回退不取最新；输出不暴露 version 身份
  - **Type**: `rule`
  - **Covers**: AC-4, FR-7, NFR-2
  - **Evidence**: `fallbackReportIdForQuote` 仅取 `publishedAt <= quote.issuedAt` 的最近报告；`getReportForOwner` 删除快照 `version`、保留 `schemaVersion` 并输出 scopeLabel；单测与模拟器车主报价页（`version===undefined`）确认。

- [x] CP-R5: 全端报告标识去版本化（无 v1/v2 / 新版本 / 已发布 V{n} / 报价对应 V{n} 报告措辞）
  - **Type**: `rule`
  - **Covers**: AC-5, FR-9, FR-10
  - **Evidence**: R3 扫描 `pages/`、`components/`、`utils/`、`services/`、`backend/src` 无用户可见报告版本替换措辞；关键文件静态回归通过。报价自身版本、诊断告知版本、内部 `version/schemaVersion`、代码注释与 API 路径按范围排除。

- [x] CP-U1: 范围语义不误导——报告并列有效、与对应报价配对清晰、全程无替换暗示
  - **Type**: `rubric`
  - **Covers**: AC-6
  - **Scale**: 1-5
  - **Anchors**: 1 = 仍用 v1/v2 或暗示旧报告被替换，多份报告关系不清；3 = 有范围标签但默认取最新仍暗含替换，或文案残留「版本」；5 = 每份报告有明确范围身份、同时有效，报价与对应范围报告配对清晰，全程无替换暗示
  - **Pass Threshold**: >= 4
  - **Evidence**: **R3 评分 5/5**。三个报价发送面板均显示「将附带检查报告 + 范围 + 发布时间」并可切换；车主报价页显示「本报价依据：scopeLabel」；报告页顶部 latest、picker、主体徽标一致，切换即时同步。截图 05/06/09/10；无替换暗示。

- [x] CP-R6: 迁移 apply 成功且全量测试无回归
  - **Type**: `rule`
  - **Covers**: AC-7, NFR-1
  - **Evidence**: 迁移为 `ALTER TABLE ... ADD COLUMN scope VARCHAR(20) NOT NULL DEFAULT 'precheck'`；`prisma migrate status`：27 migrations，Database schema is up to date；R3 实际运行全量 `npm.cmd test`：**300/300 pass，0 fail，0 skipped**。

## Review History

### Review R1
- **Result**: `fail`
- **Evidence**: 独立只读评审（新上下文）逐文件核对 AC/FR，并运行新增 6 项与两个受影响页面测试文件 22 项（全过）；静态扫描禁止措辞通过。发现 5 项 actionable（F-01～F-05）与 1 项 advisory（F-06）。另由真实模拟器复现 F-01：工单详情无报告直发仅 toast「请先发布车辆检查报告，再将报价发给车主」，无引导弹窗/跳转。
- **Checkpoint Results**: CP-R1 `fail`（F-01）；CP-R2 `fail`（F-02/F-03/F-04）；CP-R3 `pass`（但 F-05 要求补实际钉住/HTTP 证据）；CP-R4 `pass`；CP-R5 `pass`（F-06 为 advisory）；CP-U1 `fail` 3/5（F-01/F-03/F-06，未达 >=4）；CP-R6 `pass`（迁移 SQL 安全；全量 284 绿）。
- **Findings**:
  - **F-01** `actionable` / medium：工单详情 `pages/order/detail/index.js#openOwnerLink` 与工作台 `pages/workbench/index.js#openOwnerQuoteLink` 两个报价直发入口，无报告时只 toast、无「去发布报告」引导；有报告时分享面板不展示/切换将附带报告，也不传 `reportId`。违反 FR-8 / AC-1「前端发送区无报告时拦截并引导」与 AC-6 配对清晰。
  - **F-02** `actionable` / medium：`deriveScope` 把「存在任意 main 报价」直接判为 `diagnosis`，早于「已确认诊断/拆检授权」判断，违反 FR-2「主报价 + 已确认诊断授权 → diagnosis」。
  - **F-03** `actionable` / medium：报告页总是把 `defaultScope` 作为选中值并在发布时显式提交；当最新报告范围与推导值不同且已被已发报价钉住时，未主动切换范围的「重新发布」会被误判为改范围而 409。违反 FR-4/NFR-3。
  - **F-04** `actionable` / low：非法 scope 的 `INVALID_REPORT_SCOPE` 被 `badRequest(message, data)` 放进 `data`，顶层 code 仍是 `BAD_REQUEST`；与 tasks 约定的错误码契约不符。
  - **F-05** `actionable` / low：新增测试未实际调用 `publish`/`pinReportToQuote`，未覆盖显式 scope 持久化、非法 scope、内容未变复用/钉住保护、owner-link HTTP 400/200；直发入口引导与切换也无页面回归。
  - **F-06** `advisory` / low：`pages/precheck-report/index.wxml` 结束态仍有「报告仅可查看和分享已发布版本」的泛化「版本」措辞，建议清理。

### Review R1 修复映射
- F-01 → Issue I-1
- F-02 + F-03 + F-04 → Issue I-2
- F-05 → Issue I-3（与 I-1/I-2 同步补回归）
- F-06 → Issue I-4

### Review R2
- **Result**: `fail`
- **Evidence**: 全新只读独立评审实际运行定向 42/42、全量 298/298、migrate status up to date、真实库只读探针与静态扫描；查看 03～08 截图。
- **Checkpoint Results**: CP-R1～CP-R6 全部 `pass`；CP-U1 `pass` 4/5（未达 5 分仅因 F-07 预览徽标不一致）。
- **Findings**:
  - **F-07** `actionable` / low：报告页预览主体范围取自 `deriveScope` 的快照，不随 `latest.scope`/picker 同步；`o_001` 出现顶部 diagnosis、主体 precheck。`preview` 与 `onScopeChange` 均需修正。→ Issue I-5。
  - **F-08** `advisory` / low：缺少真正加载 `pages/precheck-report/index.js` 的范围继承/切换回归。→ 随 I-5 补测试。
  - **F-09** `advisory` / trivial：`.owner-link-report*` 在 `app.wxss` 与 `pages/quote/edit/index.wxss` 重复。→ 随 I-5 清理。
- **R2 明确通过项**: 三个发送入口的引导/配对/切换、deriveScope 修正、重发继承、顶层错误码、钉住与 HTTP 证据、车主回退与去 version、文案扫描、迁移与全量回归均获独立确认；未发现新的未定义变量、WXML 绑定错误、循环依赖或 quoteId 解析错误。

### Review R2 修复映射
- F-07 + F-08 + F-09 → Issue I-5

### Review R3
- **Result**: `pass`
- **Evidence**: 全新只读独立评审核对 spec/R1/R2 与 I-1～I-5；实际运行定向 **36/36**（pairing 12 + owner-link HTTP 4 + quote-entry 页面 20）与全量 **300/300**；`prisma migrate status` 27 migrations up to date；查看 03、05～10 截图并完成静态扫描。
- **Checkpoint Results**: CP-R1 `pass`；CP-R2 `pass`；CP-R3 `pass`；CP-R4 `pass`；CP-R5 `pass`；CP-R6 `pass`；CP-U1 `pass` **5/5**。
- **Findings**: None。F-07/F-08/F-09 全部闭环，无新增 actionable/advisory，无 F-10。
- **Recommended Issues**: None。
- **Gaps**: 微信原生转发与真机未自动验证，属 spec 明确 Non-Goal；链接生成、车主深链打开与展示已在开发者工具实测。未在 staging/production 执行迁移。
